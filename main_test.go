package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type mock func(*http.Request) (*http.Response, error)

func (m mock) RoundTrip(r *http.Request) (*http.Response, error) { return m(r) }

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

func TestDashboardModelQueries(t *testing.T) {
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
				{"GET", "http://" + addr, 200}, {"GET", "https://other.example", 403}, {"POST", "http://" + addr, 403},
			} {
				r := httptest.NewRequest(tc.method, path, nil)
				r.Host, r.Header = addr, headers.Clone()
				r.Header.Set("Origin", tc.origin)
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
