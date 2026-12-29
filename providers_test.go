package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testConfig(t *testing.T, reg *registry, data string) {
	t.Helper()
	tmp := reg.path + ".new"
	if err := os.WriteFile(tmp, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, reg.path); err != nil {
		t.Fatal(err)
	}
}

func localGet(h http.Handler, path string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, path, nil)
	r.Host = addr
	r.Header.Set("Authorization", "Bearer test-only")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

const customConfig = `[{"id":"sample-1","name":"Sample","openai":"https://custom.example/compatible/v1/","anthropic":"https://custom.example/messages-api","enabled":true,"keepalive":false}]`

func TestLiveProviderRegistry(t *testing.T) {
	var got []string
	tr := mock(func(r *http.Request) (*http.Response, error) {
		got = append(got, r.URL.String())
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("ok"))}, nil
	})
	reg := &registry{path: filepath.Join(t.TempDir(), "providers.json"), transport: tr}
	const local = "/sample-1/v1/models"
	if len(reg.table().probes) != 0 || strings.TrimSpace(localGet(reg, "/providers").Body.String()) != "[]" || localGet(reg, "/crs/v1/models").Code != 404 || localGet(reg, "/ohmytoken/anthropic/v1/models").Code != 404 {
		t.Fatal("empty config registered upstreams")
	}
	if localGet(reg, local).Code != 404 {
		t.Fatal("unregistered route exposed")
	}
	testConfig(t, reg, customConfig)
	view := localGet(reg, "/providers")
	var items []publicProvider
	if err := json.Unmarshal(view.Body.Bytes(), &items); err != nil || len(items) != 1 || items[0].ID != "sample-1" || !items[0].OpenAI || !items[0].Anthropic || strings.Contains(view.Body.String(), "custom.example") {
		t.Fatal("unexpected registry view")
	}
	for _, tc := range []struct{ path, url string }{
		{local, "https://custom.example/compatible/v1/models"},
		{"/sample-1/anthropic/v1/messages/count_tokens?beta=true", "https://custom.example/messages-api/v1/messages/count_tokens?beta=true"},
		{"/sample-1/v1/chat/completions", "https://custom.example/compatible/v1/chat/completions"},
	} {
		if w := localGet(reg, tc.path); w.Code != 200 || got[len(got)-1] != tc.url || w.Header().Get("X-Turbo-Upstream") != "sample-1" {
			t.Fatalf("route %s -> %v", tc.path, got)
		}
	}
	if localGet(reg, "/sample-1/admin").Code != 404 {
		t.Fatal("custom upstream root exposed")
	}
	if !measure(context.Background(), map[string]probeTarget{"sample-1": reg.table().probes["sample-1"]}, false) || len(got) != 3 {
		t.Fatal("keepalive ignored opt out")
	}
	testConfig(t, reg, `[{"id":"sample-1","name":"Test","enabled":true,"openai":"https://custom.example"}]`)
	if localGet(reg, "/sample-1/anthropic/v1/models").Code != 404 || localGet(reg, local).Code != 200 || got[len(got)-1] != "https://custom.example/models" {
		t.Fatal("single protocol route incorrect")
	}
	testConfig(t, reg, strings.Replace(customConfig, `"enabled":true`, `"enabled":false`, 1))
	if localGet(reg, local).Code != 404 {
		t.Fatal("disabled route still forwarded")
	}
	testConfig(t, reg, `[{"id":"crs"}]`)
	if localGet(reg, "/providers").Header().Get("X-Turbo-Config") != "invalid" || localGet(reg, local).Code != 404 || localGet(reg, "/crs/v1/models").Code != 404 {
		t.Fatal("broken config did not fail closed")
	}
	testConfig(t, reg, `[]`)
	if localGet(reg, "/providers").Header().Get("X-Turbo-Config") != "" || len(reg.table().probes) != 0 {
		t.Fatal("config did not recover")
	}
}

func TestRegistryChangeWhileServing(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	tr := mock(func(r *http.Request) (*http.Response, error) {
		close(entered)
		<-release
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("finished"))}, nil
	})
	reg := &registry{path: filepath.Join(t.TempDir(), "providers.json"), transport: tr}
	testConfig(t, reg, customConfig)
	result := make(chan string, 1)
	go func() { result <- localGet(reg, "/sample-1/v1/models").Body.String() }()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("no request")
	}
	testConfig(t, reg, `[]`)
	if localGet(reg, "/sample-1/v1/models").Code != 404 {
		t.Error("deleted route still forwarded")
	}
	close(release)
	if <-result != "finished" {
		t.Fatal("in-flight response interrupted")
	}
}

func TestProviderBoundaries(t *testing.T) {
	for _, raw := range []string{"http://host.example", "https://user:pass@host.example", "https://127.0.0.1", "https://[::1]", "https://lan.local", "https://site.example:8080", "https://host.example/%20", "https://host.example/../foo", "https://host.example//api", "https://host.example/?key=bad", "https://host.example/#x"} {
		if _, err := endpoint(raw); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
	for _, addr := range []string{"127.0.0.1:443", "[::1]:443", "[::ffff:192.168.1.1]:443", "169.254.169.254:443", "10.0.1.2:443", "[fd00::1]:443"} {
		if checkPublicAddress("tcp", addr, nil) == nil {
			t.Errorf("accepted %s", addr)
		}
	}
	for _, bad := range []string{"null", `[] {}`, strings.Replace(customConfig, "sample-1", "dashboard", 1), strings.Replace(customConfig, "custom.example", "another.example", 1), strings.Replace(customConfig, `"enabled"`, `"apiKey"`, 1)} {
		if _, err := parseProviders([]byte(bad)); err == nil {
			t.Error("accepted invalid config")
		}
	}
}
