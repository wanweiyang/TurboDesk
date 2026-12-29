package main

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

const discoveryDraft = `{"openai":" https://API.example/path/v1/chat/completions/ ","wire":"openai","key":"fake-token"}`

func discoveryResponse(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}

func TestDiscoveryList(t *testing.T) {
	for _, tc := range []struct{ wire, input, path, after string }{
		{"openai", discoveryDraft, "/path/v1/models", "after"},
		{"anthropic", `{"openai":"https://api.example/v1","anthropic":"https://api.example/claude/v1/messages/","wire":"anthropic","key":"fake-token","proxy":{"mode":" SOCKS5 ","host":"LOCALHOST","port":7890,"username":"tester"},"proxyPassword":"fake-pass"}`, "/claude/v1/models", "after_id"},
	} {
		t.Run(tc.wire, func(t *testing.T) {
			calls := 0
			var out bytes.Buffer
			err := discoverWith(strings.NewReader(tc.input), &out, func(p *proxySetting, password string) (http.RoundTripper, error) {
				if tc.wire == "openai" && (p != nil || password != "") || tc.wire == "anthropic" && (p == nil || p.Mode != "socks5" || p.Host != "localhost" || password != "fake-pass") {
					t.Fatal("wrong proxy settings")
				}
				return mock(func(req *http.Request) (*http.Response, error) {
					calls++
					deadline, ok := req.Context().Deadline()
					if !ok || time.Until(deadline) > 18*time.Second || req.Method != "GET" || req.Body != nil || req.URL.Scheme != "https" || req.URL.Host != "api.example" || req.URL.Path != tc.path || req.Header.Get("Proxy-Authorization") != "" {
						t.Fatal("unexpected request")
					}
					auth, key := req.Header.Get("Authorization"), req.Header.Get("X-Api-Key")
					if tc.wire == "openai" && (auth != "Bearer fake-token" || key != "") || tc.wire == "anthropic" && (key != "fake-token" || auth != "" || req.Header.Get("Anthropic-Version") != "2023-06-01") {
						t.Fatal("wrong protocol headers")
					}
					if calls == 1 && req.URL.RawQuery == "" {
						return discoveryResponse(200, `{"data":[{"id":"z"},"a"],"has_more":true,"last_id":"a/b&x=1"}`), nil
					}
					if calls != 2 || req.URL.RawQuery != tc.after+"=a%2Fb%26x%3D1" {
						t.Fatal("unexpected pagination")
					}
					return discoveryResponse(200, `{"models":[{"name":"m"},"z"]}`), nil
				}), nil
			})
			if err != nil || calls != 2 || out.String() != "{\"ids\":[\"a\",\"m\",\"z\"]}\n" {
				t.Fatalf("unexpected result: %s (%v)", out.String(), err)
			}
		})
	}
}

func TestDiscoveryInvalidDraft(t *testing.T) {
	for _, input := range []string{
		discoveryDraft + `{}`, discoveryDraft + strings.Repeat(" ", discoveryInputLimit),
		strings.Replace(discoveryDraft, "https:", "http:", 1), strings.Replace(discoveryDraft, "API.example", "127.0.0.1", 1),
		strings.Replace(discoveryDraft, "API.example", "user@api.example", 1), strings.Replace(discoveryDraft, "path", "..", 1),
		strings.Replace(discoveryDraft, "path", "path?x=1", 1), strings.Replace(discoveryDraft, "fake-token", `fake-token\r\nX: y`, 1),
		strings.Replace(discoveryDraft, "fake-token", "", 1), strings.Replace(discoveryDraft, `"wire":"openai"`, `"wire":"anthropic"`, 1),
		strings.Replace(discoveryDraft, `"wire":"openai"`, `"wire":"other"`, 1),
		`{"anthropic":"https://other.example",` + discoveryDraft[1:], `{"suffix":"/foo",` + discoveryDraft[1:],
		`{"proxy":{"mode":"http","host":"localhost","port":0},` + discoveryDraft[1:],
		`{"proxyPassword":"fake-pass",` + discoveryDraft[1:],
	} {
		var out bytes.Buffer
		err := discoverWith(strings.NewReader(input), &out, func(*proxySetting, string) (http.RoundTripper, error) {
			t.Fatal("invalid draft reached transport")
			return nil, nil
		})
		checkDiscoveryError(t, out, err)
	}
}

func checkDiscoveryError(t *testing.T, out bytes.Buffer, err error) {
	t.Helper()
	var result map[string]string
	if err != nil || json.Unmarshal(out.Bytes(), &result) != nil || len(result) != 1 || result["error"] == "" || strings.Contains(out.String(), "fake-") {
		t.Fatal("expected a sanitized JSON error")
	}
}

func TestDiscoveryResponseLimits(t *testing.T) {
	for _, tc := range []struct {
		name  string
		calls int
		body  string
	}{
		{"transport", 1, ""}, {"redirect", 1, "fake-response"}, {"unauthorized", 1, "fake-response"},
		{"malformed", 1, `{"message":"fake-response"}`}, {"echo", 1, `["prefix-fake-token"]`}, {"invalid", 1, `["bad\nid"]`},
		{"oversize", 1, `[]` + strings.Repeat(" ", discoveryBodyLimit)},
		{"loop", 2, `{"data":[],"has_more":true,"last_id":"same"}`},
		{"pages", discoveryPages, `{"data":[],"has_more":true,"last_id":"c%d"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			calls := 0
			err := discoverWith(strings.NewReader(discoveryDraft), &out, func(*proxySetting, string) (http.RoundTripper, error) {
				return mock(func(r *http.Request) (*http.Response, error) {
					calls++
					switch tc.name {
					case "transport":
						return nil, errors.New("fake-token fake-response")
					case "redirect":
						res := discoveryResponse(302, tc.body)
						res.Header.Set("Location", "https://other.example/fake-token")
						return res, nil
					case "unauthorized":
						return discoveryResponse(401, tc.body), nil
					case "pages":
						return discoveryResponse(200, fmt.Sprintf(tc.body, calls)), nil
					}
					return discoveryResponse(200, tc.body), nil
				}), nil
			})
			checkDiscoveryError(t, out, err)
			if calls != tc.calls {
				t.Fatalf("got %d requests, want %d", calls, tc.calls)
			}
		})
	}
}

func TestDiscoveryTransport(t *testing.T) {
	for _, p := range []*proxySetting{nil, {Mode: "http", Host: "localhost", Port: 7890}, {Mode: "socks5", Host: "localhost", Port: 7890}} {
		rt, err := discoveryTransport(p, "")
		tr, ok := rt.(*http.Transport)
		if err != nil || !ok || tr.DialContext == nil || (tr.Proxy != nil) != (p != nil && p.Mode == "http") || tr.TLSClientConfig == nil || tr.TLSClientConfig.InsecureSkipVerify || tr.TLSClientConfig.MinVersion < tls.VersionTLS12 {
			t.Fatal("unexpected transport")
		}
	}
	var out bytes.Buffer
	err := discoverModels(strings.NewReader(`{}`), &out)
	checkDiscoveryError(t, out, err)
}
