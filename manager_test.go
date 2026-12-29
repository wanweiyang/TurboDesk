package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPortableManagement(t *testing.T) {
	var target string
	tr := mock(func(r *http.Request) (*http.Response, error) {
		target = r.URL.String()
		if r.Header.Get("X-Turbo-Session") != "" || r.Header.Get("X-Turbo-Control") != "" || r.Header.Get("X-Turbo-Desktop") != "" {
			t.Fatal("session leaked upstream")
		}
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("ok"))}, nil
	})
	reg := &registry{path: filepath.Join(t.TempDir(), "TurboDesk", "providers.json"), builtin: tr, custom: tr}
	stopped := false
	m, err := newManager(reg, func() { stopped = true })
	if err != nil {
		t.Fatal(err)
	}
	const self = "http://" + addr
	request := func(method, path, origin, session, body string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Host = addr
		r.Header.Set("Origin", origin)
		r.Header.Set("X-Turbo-Desktop", "1")
		r.Header.Set("X-Turbo-Session", session)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer placeholder")
		if session == m.secret {
			r.Header.Set("X-Turbo-Control", session)
		}
		w := httptest.NewRecorder()
		m.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s: got %d want %d", path, w.Code, want)
		}
		return w.Body.String()
	}
	request("GET", "/desktop", "", "", "", 403)
	expired := m.ticket()
	m.expiry = time.Now().Add(-time.Minute)
	request("POST", "/desktop/session", self, expired, "", 403)
	ticket := request("POST", "/desktop/open", "", m.secret, "", 200)
	request("POST", "/desktop/session", "https://example.org", ticket, "", 403)
	session := request("POST", "/desktop/session", self, ticket, "", 200)
	request("POST", "/desktop/session", self, ticket, "", 403)
	request("POST", "/desktop/stop", "", session, "", 403)
	request("POST", "/desktop", "", session, "{}", 403)
	type state struct {
		Version   string
		Providers []provider
	}
	read := func(body string) state {
		t.Helper()
		var s state
		if json.Unmarshal([]byte(body), &s) != nil || s.Version == "" || s.Providers == nil {
			t.Fatal("invalid snapshot")
		}
		return s
	}
	start := read(request("GET", "/desktop", "", session, "", 200))
	change := func(v, fields string, want int) string {
		t.Helper()
		return request("POST", "/desktop", self, session, `{"version":"`+v+`",`+fields+`}`, want)
	}
	change(start.Version, `"action":"add","name":"bad","openai":"http://localhost"`, 400)
	change(start.Version, `"action":"add","name":"bad","openai":"https://one.example","apiKey":"placeholder"`, 400)
	added := read(change(start.Version, `"action":"add","name":"Test","openai":"https://one.example/v1/chat/completions","anthropic":"https://one.example/ai/v1/messages"`, 200))
	if len(added.Providers) != 1 {
		t.Fatal("provider missing")
	}
	id := added.Providers[0].ID
	change(start.Version, `"action":"delete","id":"`+id+`"`, 409)
	change(added.Version, `"action":"update","id":"`+id+`","openai":"https://other.example"`, 400)
	for path, upstream := range map[string]string{"/v1/chat/completions": "https://one.example/v1/chat/completions", "/anthropic/v1/messages": "https://one.example/ai/v1/messages"} {
		request("POST", "/"+id+path, "https://example.org", session, "{}", 403)
		request("POST", "/"+id+path, self, session, "{}", 200)
		if target != upstream {
			t.Fatal("unexpected endpoint", target)
		}
	}
	off := read(change(added.Version, `"action":"update","id":"`+id+`","enabled":false`, 200))
	request("GET", "/"+id+"/v1/models", "", session, "", 404)
	cleared := read(change(off.Version, `"action":"delete","id":"`+id+`"`, 200))
	if len(cleared.Providers) != 0 {
		t.Fatal("provider not removed")
	}
	request("POST", "/desktop/stop", "", m.secret, "", 204)
	if !stopped {
		t.Fatal("stop not delivered")
	}
}
