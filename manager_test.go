package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func isolatedConfig(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	for _, key := range []string{"HOME", "XDG_CONFIG_HOME", "AppData"} {
		t.Setenv(key, home)
	}
	path, err := configFile()
	if err != nil || !strings.HasPrefix(path, home+string(filepath.Separator)) || !strings.HasSuffix(path, filepath.Join("TurboDesk", "providers.json")) {
		t.Fatal("settings must use the isolated user config directory", err)
	}
	return path
}

func TestSettingsCLI(t *testing.T) {
	if os.Getenv("TURBODESK_SETTINGS_TEST") == "1" {
		os.Args = []string{os.Args[0], "--settings"}
		main()
		os.Exit(0)
	}
	isolatedConfig(t)
	cmd := exec.Command(os.Args[0], "-test.run=^TestSettingsCLI$")
	cmd.Env = append(os.Environ(), "TURBODESK_SETTINGS_TEST=1")
	cmd.Stdin = strings.NewReader("null\n")
	out, err := cmd.Output()
	if err != nil || string(out) != `{"version":"`+versionOf([]byte("[]"))+`","providers":[]}`+"\n" {
		t.Fatalf("--settings returned %q: %v", out, err)
	}
}

func TestSettingsAndGateway(t *testing.T) {
	var target string
	tr := mock(func(r *http.Request) (*http.Response, error) {
		target = r.URL.String()
		if r.Header.Get("X-Turbo-Session") != "" || r.Header.Get("X-Turbo-Control") != "" || r.Header.Get("X-Turbo-Desktop") != "" {
			t.Fatal("legacy session leaked upstream")
		}
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("ok"))}, nil
	})
	reg := &registry{path: isolatedConfig(t), builtin: tr, custom: tr}
	request := func(path, origin string, want int) {
		t.Helper()
		r := httptest.NewRequest("POST", path, strings.NewReader("{}"))
		r.Host = addr
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		r.Header.Set("X-Turbo-Desktop", "1")
		r.Header.Set("X-Turbo-Session", "legacy")
		r.Header.Set("X-Turbo-Control", "legacy")
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer placeholder")
		w := httptest.NewRecorder()
		reg.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s: got %d want %d", path, w.Code, want)
		}
	}
	call := func(body string, wantError bool) snapshot {
		t.Helper()
		var out bytes.Buffer
		if err := settings(strings.NewReader(body), &out); err != nil {
			t.Fatal(err)
		}
		if wantError {
			var result map[string]string
			if json.Unmarshal(out.Bytes(), &result) != nil || len(result) != 1 || result["error"] == "" || strings.Contains(result["error"], "placeholder") {
				t.Fatalf("expected one safe JSON error, got %s", out.String())
			}
			return snapshot{}
		}
		var result snapshot
		if json.Unmarshal(out.Bytes(), &result) != nil || result.Version == "" || result.Providers == nil {
			t.Fatalf("invalid snapshot %s", out.String())
		}
		return result
	}
	change := func(v, fields string, wantError bool) snapshot {
		t.Helper()
		return call(`{"version":"`+v+`",`+fields+`}`, wantError)
	}
	start := call("null", false)
	for _, bad := range []string{"", "null null", "{}", "true", "null" + strings.Repeat(" ", 16384)} {
		call(bad, true)
	}
	change(start.Version, `"action":"add","name":"bad","openai":"http://localhost"`, true)
	change(start.Version, `"action":"add","name":"bad","openai":"https://one.example","apiKey":"placeholder"`, true)
	if _, err := os.Stat(reg.path); !os.IsNotExist(err) {
		t.Fatal("read or rejected edit created a config file")
	}
	added := change(start.Version, `"action":"add","name":"Test","openai":"https://one.example/v1/chat/completions","anthropic":"https://one.example/ai/v1/messages"`, false)
	if len(added.Providers) != 1 || call("null", false).Version != added.Version {
		t.Fatal("provider not persisted")
	}
	id := added.Providers[0].ID
	change(start.Version, `"action":"delete","id":"`+id+`"`, true)
	change(added.Version, `"action":"update","id":"`+id+`","openai":"https://other.example"`, true)
	for path, upstream := range map[string]string{"/v1/chat/completions": "https://one.example/v1/chat/completions", "/anthropic/v1/messages": "https://one.example/ai/v1/messages"} {
		request("/"+id+path, "https://example.org", 403)
		request("/"+id+path, "http://"+addr, 403)
		request("/"+id+path, "", 200)
		if target != upstream {
			t.Fatal("unexpected endpoint", target)
		}
	}
	off := change(added.Version, `"action":"update","id":"`+id+`","enabled":false`, false)
	if localGet(reg, "/"+id+"/v1/models").Code != 404 {
		t.Fatal("disabled route available")
	}
	cleared := change(off.Version, `"action":"delete","id":"`+id+`"`, false)
	if len(cleared.Providers) != 0 {
		t.Fatal("provider not removed")
	}
	testConfig(t, reg, "invalid")
	call("null", true)
	change(cleared.Version, `"action":"add","name":"Test","openai":"https://one.example"`, true)
}
