package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestIntegratedRouterUsage(t *testing.T) {
	dir := t.TempDir()
	secret := strings.Repeat("b", 64)
	desktop := &desktopServices{control: "local-control", usage: newUsageStore(dir)}
	tr := mock(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("X-Turbo-Control") != "" || r.Header.Get("Authorization") != "Bearer dummy" {
			t.Fatal("wrong outbound credential")
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"model":"actual","usage":{"prompt_tokens":123,"completion_tokens":9}}`))}, nil
	})
	reg := &registry{path: filepath.Join(dir, "providers.json"), transport: tr, desktop: desktop}
	testConfig(t, reg, customConfig)
	do := func(method, path, body, control string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Host = addr
		r.Header.Set("X-Turbo-Control", control)
		r.Header.Set("Authorization", "Bearer "+secret)
		w := httptest.NewRecorder()
		reg.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s got %d want %d", path, w.Code, want)
		}
		return w.Body.String()
	}
	do("GET", "/internal/usage", "", "", 403)
	do("POST", "/internal/router", `{"enabled":true,"alias":"smart","token":"`+secret+`","candidates":[{"provider":"sample-1","base":"https://custom.example/compatible/v1","wire":"openai","model":"actual","key":"dummy"}]}`, desktop.control, 200)
	do("POST", "/auto/v1/chat/completions", `{"model":"smart"}`, "", 200)
	report := do("GET", "/internal/usage", "", desktop.control, 200)
	if !strings.Contains(report, `"output":9`) || !strings.Contains(report, `"input":123`) || strings.Contains(report, "dummy") {
		t.Fatal("wrong usage or leaked key")
	}
	testConfig(t, reg, `[]`)
	do("GET", "/auto/v1/models", "", "", 503)
}

func TestRestoreOnlyCreatesDisabledNodes(t *testing.T) {
	isolatedConfig(t)
	state, err := manage(strings.NewReader("null"))
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(editProvider{Action: "restore", Version: state.Version, Import: []provider{{ID: "crs", Name: "imported", OpenAI: "https://api.example/v1", Enabled: true}}})
	got, err := manage(bytes.NewReader(data))
	if err != nil || len(got.Providers) != 1 || got.Providers[0].Enabled || got.Providers[0].ID == "crs" {
		t.Fatal("restore failed", err)
	}
	if _, err = manage(bytes.NewReader(data)); err == nil {
		t.Fatal("stale import applied")
	}
}
