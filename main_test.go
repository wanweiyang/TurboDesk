package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type mock func(*http.Request) (*http.Response, error)

func (m mock) RoundTrip(r *http.Request) (*http.Response, error) { return m(r) }

func gateway(hosts map[string]string, tr http.RoundTripper) http.Handler {
	var items []provider
	for name, host := range hosts {
		items = append(items, provider{ID: name, Name: name, Enabled: true, OpenAI: "https://" + host + "/v1", Anthropic: "https://" + host})
	}
	return makeTable(items, tr, false)
}

func TestClaudeCodeRoutes(t *testing.T) {
	const body = `{"stream":true,"messages":[{"role":"user","content":"hi"}]}`
	const stream = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
	hosts := map[string]string{"crs": "one.example", "ohmytoken": "two.example"}
	for name, host := range hosts {
		for _, path := range []string{"/v1/messages?beta=true", "/v1/messages/count_tokens"} {
			h := gateway(hosts, mock(func(r *http.Request) (*http.Response, error) {
				data, err := io.ReadAll(r.Body)
				if err != nil || string(data) != body || r.URL.RequestURI() != path || r.URL.Host != host || r.Header.Get("X-Api-Key") != "dummy" || r.Header.Get("Anthropic-Version") != "2023-06-01" || r.Header.Get("Anthropic-Beta") != "test" {
					t.Fatal("Anthropic request changed")
				}
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(strings.NewReader(stream))}, nil
			}))
			for _, base := range []string{"/" + name + "/anthropic", "/" + name} {
				r := httptest.NewRequest("POST", base+path, strings.NewReader(body))
				r.Host = addr
				r.Header.Set("X-Api-Key", "dummy")
				r.Header.Set("Anthropic-Version", "2023-06-01")
				r.Header.Set("Anthropic-Beta", "test")
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if w.Code != 200 || w.Body.String() != stream || !w.Flushed {
					t.Fatal("Anthropic stream not forwarded")
				}
			}
		}
	}
}

func TestClientModelQueries(t *testing.T) {
	hosts := map[string]string{"crs": "one.example", "ohmytoken": "two.example"}
	for name, host := range hosts {
		for _, protocol := range []string{"", "/anthropic"} {
			path := "/" + name + protocol + "/v1/models?after_id=a%2Fb"
			headers := http.Header{}
			if protocol == "" {
				headers.Set("Authorization", "Bearer test-"+name)
			} else {
				headers.Set("X-Api-Key", "test-"+name)
				headers.Set("Anthropic-Version", "2023-06-01")
			}
			const body = `{"data":[{"id":"example"}]}`
			calls := 0
			h := gateway(hosts, mock(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Method != "GET" || r.URL.String() != "https://"+host+"/v1/models?after_id=a%2Fb" {
					t.Fatal("incorrect model query route", path)
				}
				for _, key := range []string{"Authorization", "X-Api-Key", "Anthropic-Version", "Origin", "Cookie"} {
					if r.Header.Get(key) != headers.Get(key) {
						t.Fatal("incorrect upstream header", key)
					}
				}
				return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}, nil
			}))
			for _, tc := range []struct {
				method, origin string
				code           int
			}{
				{"GET", "", 200}, {"GET", "http://" + addr, 403}, {"GET", "https://other.example", 403}, {"POST", "http://" + addr, 403},
			} {
				r := httptest.NewRequest(tc.method, path, nil)
				r.Host, r.Header = addr, headers.Clone()
				if tc.origin != "" {
					r.Header.Set("Origin", tc.origin)
				}
				r.Header.Set("Cookie", "local=only")
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if w.Code != tc.code || (tc.code == 200 && w.Body.String() != body) {
					t.Fatal(path, w.Code)
				}
			}
			if calls != 1 {
				t.Fatal("unexpected upstream requests", calls)
			}
		}
	}
}

func TestAPIOnly(t *testing.T) {
	h := gateway(nil, nil)
	for _, path := range []string{"/", "/dashboard", "/session.js", "/desktop", "/desktop/session", "/desktop/open", "/desktop/stop"} {
		for _, method := range []string{"GET", "POST"} {
			r := httptest.NewRequest(method, path, nil)
			r.Host = addr
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != 404 || w.Header().Get("Location") != "" {
				t.Errorf("old UI route %s %s: %d", method, path, w.Code)
			}
		}
	}
	for _, path := range []string{"/healthz", "/metrics", "/providers", "/probe"} {
		method, want := "GET", 200
		if path == "/probe" {
			method, want = "POST", 204
		}
		for _, headers := range []http.Header{nil, {"Origin": {"http://" + addr}}, {"Origin": {"null"}}, {"Sec-Fetch-Site": {"none"}}} {
			r := httptest.NewRequest(method, path, nil)
			r.Host, r.Header = addr, headers
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if headers != nil {
				if w.Code != 403 {
					t.Errorf("browser access to %s: %d", path, w.Code)
				}
				continue
			}
			if w.Code != want || (want == 200 && !json.Valid(w.Body.Bytes())) {
				t.Fatalf("client access to %s: %d %s", path, w.Code, w.Body.String())
			}
			if path == "/healthz" {
				var health map[string]any
				if json.Unmarshal(w.Body.Bytes(), &health) != nil || health["service"] != "ai-turbo-proxy" || health["ok"] != true || health["desktop_version"] != "1.3.0" {
					t.Errorf("unexpected health response: %s", w.Body.String())
				}
			}
		}
	}
}

func TestProbeScope(t *testing.T) {
	targets := map[string]probeTarget{"first": {host: "a.example"}, "second": {host: "b.example"}}
	chosen, status := probeSelection("node=second", targets)
	if status != 0 || len(chosen) != 1 || chosen["second"].host != "b.example" {
		t.Fatal("wrong target selection")
	}
	all, status := probeSelection("", targets)
	if status != 0 || len(all) != 2 {
		t.Fatal("all-provider probe failed")
	}
	h := makeTable([]provider{{ID: "off", Name: "Disabled", Enabled: false, OpenAI: "https://off.example"}}, nil, false)
	for query, want := range map[string]int{"node=off": 404, "node=missing": 404, "node=": 400, "node=a&node=b": 400, "node=a&host=b": 400, "node=https://example.org": 400, "nod=a": 400} {
		r := httptest.NewRequest("POST", "/probe?"+query, nil)
		r.Host = addr
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Errorf("%s: got %d want %d", query, w.Code, want)
		}
	}
}

func TestSidecarEOF(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	in, owner := io.Pipe()
	defer owner.Close()
	defer in.Close()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go watchOwner(in, stop)
	done := make(chan error, 1)
	go func() { done <- serve(ctx, listener, gateway(nil, nil)) }()
	client := http.Client{Transport: &http.Transport{}, Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()
	req, err := http.NewRequest("GET", "http://"+listener.Addr().String()+"/healthz", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = addr
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal("sidecar not available")
	}
	owner.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("sidecar did not shut down on stdin EOF")
	}
}

func TestRoutes(t *testing.T) {
	calls := 0
	h := gateway(map[string]string{"crs": "one.example", "ohmytoken": "two.example"}, mock(func(r *http.Request) (*http.Response, error) {
		calls++
		body, _ := io.ReadAll(r.Body)
		if r.URL.String() != "https://two.example/v1/messages?beta=true" || r.Header.Get("X-Api-Key") != "dummy" || string(body) != "{}" {
			t.Fatal("wrong routing or body")
		}
		return &http.Response{StatusCode: 503, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("busy"))}, nil
	}))
	for _, tc := range []struct {
		path, key string
		code      int
	}{{"/crs/v1/models", "", 401}, {"/unknown/test", "dummy", 404}, {"/ohmytoken/v1/messages?beta=true", "dummy", 503}} {
		r := httptest.NewRequest("POST", tc.path, strings.NewReader("{}"))
		r.Host = addr
		r.Header.Set("X-Api-Key", tc.key)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Fatal(w.Code)
		}
	}
	if calls != 1 {
		t.Fatal(calls)
	}
}
