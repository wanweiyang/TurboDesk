package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"
)

type usageMock func(*http.Request) (*http.Response, error)

func (f usageMock) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func usageReply(status int, media, body string) usageMock {
	return func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {media}}, Body: io.NopCloser(iotest.OneByteReader(strings.NewReader(body)))}, nil
	}
}

func usageCall(t *testing.T, s *usageStore, path, media, body string) {
	t.Helper()
	req := httptest.NewRequest("POST", "https://example.invalid/base/v1/"+path+"?key=private-query", strings.NewReader(`{"messages":[{"content":"private-prompt"}]}`))
	req.Header.Set("Authorization", "Bearer private-key")
	res, err := s.wrap("alpha", usageReply(200, media, body)).RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(res.Body)
	if err != nil || string(got) != body {
		t.Fatal("changed response", err)
	}
	if err := res.Body.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestUsageProtocols(t *testing.T) {
	for _, tc := range []struct {
		protocol, path, json, sse string
		counts                    usageCounts
	}{
		{"chat", "chat/completions", `{"model":"a/b:1","choices":[{"message":{"content":"private-answer"}}],"usage":{"prompt_tokens":15,"completion_tokens":9,"prompt_tokens_details":{"cached_tokens":7}}}`,
			`data: {"model":"a/b:1","usage":null}

data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":9,"prompt_cache_hit_tokens":7}}

data: [DONE]`, usageCounts{Requests: 2, Reported: 2, Input: 30, Output: 18, Cached: 14}},
		{"responses", "responses", `{"model":"a/b:1","usage":{"input_tokens":5,"output_tokens":3,"input_tokens_details":{"cached_tokens":2}}}`,
			`event: response.completed
data: {"type":"response.completed","response":{"model":"a/b:1","usage":{"input_tokens":5,"output_tokens":3,"input_tokens_details":{"cached_tokens":2}}}}`, usageCounts{Requests: 2, Reported: 2, Input: 10, Output: 6, Cached: 4}},
		{"messages", "messages", `{"model":"a/b:1","usage":{"input_tokens":2,"output_tokens":10,"cache_read_input_tokens":12,"cache_creation_input_tokens":5}}`,
			`data: {"type":"message_start","message":{"model":"a/b:1","usage":{"input_tokens":2,"output_tokens":1,"cache_read_input_tokens":12,"cache_creation_input_tokens":5}}}

data: {"type":"message_delta","usage":{"output_tokens":10}}

data: {"type":"message_delta","usage":{"output_tokens":10}}

`, usageCounts{Requests: 2, Reported: 2, Input: 38, Output: 20, Cached: 24, CacheWrite: 10}},
	} {
		t.Run(tc.protocol, func(t *testing.T) {
			dir := t.TempDir()
			s := newUsageStore(dir)
			date := time.Now().Format(time.DateOnly)
			usageCall(t, s, tc.path, "application/json", tc.json)
			usageCall(t, s, tc.path, "text/event-stream; charset=utf-8", strings.ReplaceAll(tc.sse, "\n", "\r\n"))
			want := usageRow{usageKey{date, "alpha", "a/b:1", tc.protocol}, tc.counts}
			if !s.durable || len(s.rows) != 1 || s.rows[0] != want {
				t.Fatalf("got %+v, want %+v", s.rows, want)
			}
			data, err := os.ReadFile(filepath.Join(dir, "usage.json"))
			if err != nil || strings.Contains(string(data), "private-") {
				t.Fatal("invalid or unsafe statistics", err)
			}
			reloaded := newUsageStore(dir)
			w := httptest.NewRecorder()
			reloaded.ServeHTTP(w, httptest.NewRequest("GET", "/internal/usage", nil))
			var report struct {
				Today   usageCounts
				Rows    []usageRow
				Durable bool
			}
			if json.Unmarshal(w.Body.Bytes(), &report) != nil || !report.Durable || report.Today != tc.counts || len(report.Rows) != 1 || report.Rows[0] != want {
				t.Fatalf("bad report %+v", report)
			}
		})
	}
}

func TestUsageFailuresAndMissing(t *testing.T) {
	s := newUsageStore(t.TempDir())
	req := httptest.NewRequest("POST", "/v1/responses", nil)
	_, _ = s.wrap("alpha", usageMock(func(*http.Request) (*http.Response, error) { return nil, errors.New("private-transport") })).RoundTrip(req)
	res, _ := s.wrap("alpha", usageReply(429, "application/json", `{"error":"private-body"}`)).RoundTrip(req)
	res.Body.Close()
	res, _ = s.wrap("alpha", usageReply(200, "text/event-stream", `data: {}`)).RoundTrip(req)
	res.Body.Close() // cancelled
	usageCall(t, s, "responses", "text/event-stream", `data: {"type":"response.failed","response":{"status":"failed","error":{"message":"private-error"}}}`)
	usageCall(t, s, "responses", "application/json", `{"model":"sk-secret"}`)
	usageCall(t, s, "models", "application/json", `{}`)
	usageCall(t, s, "messages/count_tokens", "application/json", `{}`)
	if len(s.rows) != 1 || s.rows[0].Model != "unknown" || s.rows[0].usageCounts != (usageCounts{Requests: 5, Failures: 4}) {
		t.Fatalf("bad counts %+v", s.rows)
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, req)
	if w.Code != 405 {
		t.Fatal(w.Code)
	}
}

func TestUsageBoundedAndConcurrent(t *testing.T) {
	s := newUsageStore(t.TempDir())
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			usageCall(t, s, "messages", "application/json", `{"model":"claude","usage":{"input_tokens":2}}`)
			s.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
		}()
	}
	wg.Wait()
	if len(s.rows) != 1 || s.rows[0].Input != 24 {
		t.Fatal(s.rows)
	}
	s = newUsageStore("")
	for i := 0; i <= usageLimit; i++ {
		s.record(usageRow{usageKey: usageKey{Model: fmt.Sprint(i)}})
	}
	if len(s.rows) != usageLimit || s.rows[0].Model != "1" || s.rows[usageLimit-1].Model != fmt.Sprint(usageLimit) {
		t.Fatal("retention limit")
	}
	body := "data: " + strings.Repeat("x", usagePayloadLimit) + "\n\ndata: {\"usage\":\ndata: {\"output_tokens\":4}}\n"
	b := usageBody{ReadCloser: io.NopCloser(strings.NewReader(body)), stream: true, store: newUsageStore("")}
	if n, err := io.Copy(io.Discard, &b); err != nil || n != int64(len(body)) || b.row.Output != 4 {
		t.Fatal("large SSE event not skipped safely")
	}
}

func TestUsageCorruptHistory(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "usage.json")
	if err := os.WriteFile(path, []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	s := newUsageStore(dir)
	usageCall(t, s, "responses", "application/json", `{}`)
	data, err := os.ReadFile(path)
	if err != nil || s.durable || len(s.rows) != 1 || string(data) != "bad" {
		t.Fatal("unreadable history overwritten")
	}
}
