package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

type routerMock func(*http.Request) (*http.Response, error)

func (m routerMock) RoundTrip(q *http.Request) (*http.Response, error) { return m(q) }

func TestSmartRouter(t *testing.T) {
	items := []provider{{ID: "one", Enabled: true, OpenAI: "https://one.example/v1"}, {ID: "two", Enabled: true, OpenAI: "https://two.example/v1", Anthropic: "https://two.example/anthropic"}}
	token := strings.Repeat("b", 64)
	enabled := true
	change := routeChange{Enabled: &enabled, Token: token, Alias: "smart", Candidates: []routeCandidate{
		{"two", "anthropic", "a", items[1].Anthropic, "key-a"},
		{"one", "openai", "b", items[0].OpenAI, "key-b"},
		{"two", "openai", "c", items[1].OpenAI, "key-c"},
	}}
	var router smartRouter
	defer func() { router.mu.Lock(); router.clearLocked(); router.mu.Unlock() }()
	mux := http.NewServeMux()
	var calls []string
	status := 429
	transport := routerMock(func(q *http.Request) (*http.Response, error) {
		var data map[string]json.RawMessage
		if json.NewDecoder(q.Body).Decode(&data) != nil || string(data["precision"]) != "12345678901234567890" {
			t.Fatal("body corrupted")
		}
		model := string(data["model"])
		calls = append(calls, model)
		if q.URL.RawQuery != "" || q.GetBody != nil || q.Header.Get("Cookie") != "" || q.Header.Get("X-Turbo-Control") != "" || q.Header.Get("Idempotency-Key") != "" || q.Header.Get("X-Secret") != "" {
			t.Fatal("client metadata leaked")
		}
		code := 200
		switch model {
		case `"a"`:
			if q.Header.Get("X-Api-Key") != "key-a" || q.Header.Get("Authorization") != "" || q.Header.Get("Anthropic-Version") != "2023-06-01" || !strings.HasPrefix(q.URL.Path, "/anthropic/v1/messages") {
				t.Fatal("bad messages route")
			}
		case `"b"`, `"c"`:
			if q.Header.Get("Authorization") != "Bearer key-"+model[1:2] || q.Header.Get("X-Api-Key") != "" || !strings.HasPrefix(q.URL.Path, "/v1/") {
				t.Fatal("bad openai route")
			}
			if model == `"b"` {
				code = status
			}
		default:
			t.Fatal("unexpected model")
		}
		header := http.Header{"Content-Type": {"text/event-stream"}}
		body := "data: ok\n\n"
		if code != 200 {
			header.Set("X-Failed", "yes")
			body = "failed"
		}
		return &http.Response{StatusCode: code, Header: header, Body: io.NopCloser(strings.NewReader(body)), ContentLength: -1}, nil
	})
	for _, c := range change.Candidates {
		u, _ := url.Parse(c.Base)
		prefix := "/" + c.Provider + "/v1"
		if c.Wire == "anthropic" {
			prefix = "/two/anthropic/v1"
			u.Path += "/v1"
		}
		mux.Handle(prefix+"/", route(c.Provider, prefix, u, transport))
	}
	request := func(method, path, body, auth, origin string, want int) *httptest.ResponseRecorder {
		t.Helper()
		q := httptest.NewRequest(method, path, strings.NewReader(body))
		w := httptest.NewRecorder()
		if origin != "" {
			q.Header.Set("Origin", origin)
		}
		q.Header.Set("X-Turbo-Control", auth)
		q.Header.Set("Authorization", "Bearer "+auth)
		q.Header.Set("X-Api-Key", auth)
		for _, name := range []string{"X-Secret", "Idempotency-Key", "Cookie"} {
			q.Header.Set(name, "private")
		}
		mux.ServeHTTP(w, q)
		if w.Code != want || strings.Contains(w.Body.String(), token) || strings.Contains(w.Body.String(), "key-") {
			t.Fatalf("%s: got %d, want %d or credential exposed", path, w.Code, want)
		}
		return w
	}
	const admin = "/internal/router"
	const models = "/auto/v1/models"
	const chat = "/auto/v1/chat/completions?key=private"
	const payload = `{"model":"smart","precision":12345678901234567890}`
	router.register(mux, items, "")
	request("GET", admin, "", "control", "", 404)
	router.register(mux, items, "control")
	request("GET", admin, "", token, "", 403)
	request("GET", admin, "", "control", "null", 403)
	request("GET", models, "", token, "", 503)
	configure := func(x any, want int) {
		t.Helper()
		b, _ := json.Marshal(x)
		request("POST", admin, string(b), "control", "", want)
	}
	change.Candidates[0].Base = items[0].OpenAI
	configure(change, 400)
	change.Candidates[0].Base = items[1].Anthropic
	configure(change, 200)
	request("GET", models, "", "wrong", "", 401)
	request("GET", models, "", token, "https://evil.example", 403)
	if !strings.Contains(request("GET", models, "", token, "", 200).Body.String(), `"id":"smart"`) {
		t.Fatal("missing alias")
	}
	request("POST", chat, `{"model":"b"}`, token, "", 400)
	request("POST", chat, payload, token, "", 429)
	request("POST", chat, payload, token, "", 429)
	if len(calls) != 1 {
		t.Fatal("fallback not opted in or cooldown ignored")
	}
	change.Fallback = true
	configure(change, 200)
	w := request("POST", chat, payload, token, "", 200)
	if w.Header().Get("X-Failed") != "" || !w.Flushed || w.Body.String() != "data: ok\n\n" || w.Header().Get("X-Turbo-Upstream") != "two" {
		t.Fatal("fallback stream corrupted")
	}
	request("POST", "/auto/v1/responses", payload, token, "", 200)
	for _, suffix := range []string{"", "/count_tokens"} {
		request("POST", "/auto/anthropic/v1/messages"+suffix, payload, token, "", 200)
	}
	if strings.Join(calls, ",") != `"b","b","c","c","a","a"` {
		t.Fatal("wrong priority")
	}
	status = 502
	configure(change, 200)
	request("POST", chat, payload, token, "", 502)
	if len(calls) != 7 {
		t.Fatal("ambiguous failure retried")
	}
	configure(map[string]string{"renew": "invalid"}, 409)
	configure(map[string]string{"renew": token}, 200)
	router.mu.Lock()
	router.expires = time.Now().Add(-time.Second)
	router.mu.Unlock()
	configure(map[string]string{"renew": token}, 409)
	request("GET", models, "", token, "", 503)
	configure(change, 200)
	items[1].Anthropic = "https://changed.example"
	router.register(http.NewServeMux(), items, "control")
	request("GET", models, "", token, "", 503)
}

func TestRouterNeverReplaysPartialOutput(t *testing.T) {
	w := httptest.NewRecorder()
	out := routeResponse{ResponseWriter: w, header: make(http.Header), canRetry: true}
	_, _ = out.Write([]byte("first"))
	out.Flush()
	out.WriteHeader(429)
	if out.retry || !w.Flushed || w.Code != 200 {
		t.Fatal("late status replayed")
	}
}
