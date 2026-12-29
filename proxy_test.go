package main

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func TestProxySettingsAndSecrets(t *testing.T) {
	path := isolatedConfig(t)
	call := func(input string) (snapshot, string) {
		t.Helper()
		var out bytes.Buffer
		if err := settings(strings.NewReader(input), &out); err != nil {
			t.Fatal(err)
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(out.Bytes(), &raw); err != nil {
			t.Fatal(err)
		}
		if value, ok := raw["error"]; ok {
			var message string
			if json.Unmarshal(value, &message) != nil {
				t.Fatal("invalid error response")
			}
			return snapshot{}, message
		}
		var result snapshot
		if err := json.Unmarshal(out.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result, ""
	}
	change := func(version string, fields map[string]any) (snapshot, string) {
		t.Helper()
		fields["version"] = version
		data, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		return call(string(data))
	}
	start, message := call("null")
	if message != "" || len(start.Providers) != 0 {
		t.Fatalf("unexpected initial snapshot: %s %v", message, start.Providers)
	}
	added, message := change(start.Version, map[string]any{
		"action": "add", "name": "Proxied", "openai": "https://api.example/v1",
		"proxy":         map[string]any{"mode": "socks5", "host": "127.0.0.1", "port": 1080, "username": "alice"},
		"proxyPassword": "proxy-secret",
	})
	if message != "" || len(added.Providers) != 1 {
		t.Fatalf("add failed: %s", message)
	}
	p := added.Providers[0]
	if p.Proxy == nil || p.Proxy.Mode != "socks5" || p.Proxy.Host != "127.0.0.1" || p.Proxy.Port != 1080 || p.Proxy.Username != "alice" || !p.ProxyHasPassword {
		t.Fatalf("unexpected proxy metadata: %+v", p)
	}
	configData, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(configData), "proxy-secret") || strings.Contains(string(configData), "proxyHasPassword") || strings.Contains(string(configData), `"password"`) {
		t.Fatalf("proxy secret leaked into providers.json: %s", configData)
	}
	secrets, err := loadProxySecrets(path)
	if err != nil || secrets[p.ID] != "proxy-secret" {
		t.Fatalf("secret not stored separately: %v %v", secrets, err)
	}
	info, err := os.Stat(proxySecretsFile(path))
	if err != nil || !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm() != 0600) {
		t.Fatalf("proxy secret permissions: %v %v", info, err)
	}
	if _, message = change(added.Version, map[string]any{"action": "update", "id": p.ID, "name": "Bad", "proxy": map[string]any{"mode": "http", "host": "127.0.0.1", "port": 8080}, "proxyPassword": "without-user"}); message == "" {
		t.Fatal("password without username accepted")
	}
	if _, message = change(added.Version, map[string]any{"action": "update", "id": p.ID, "name": "Bad", "proxy": map[string]any{"mode": "http", "host": "user:pass@127.0.0.1", "port": 8080}}); message == "" {
		t.Fatal("invalid proxy host accepted")
	}
	updated, message := change(added.Version, map[string]any{"action": "update", "id": p.ID, "name": "Proxied 2"})
	if message != "" || !updated.Providers[0].ProxyHasPassword || updated.Providers[0].Name != "Proxied 2" {
		t.Fatalf("metadata update lost proxy secret: %s %+v", message, updated.Providers)
	}
	cleared, message := change(updated.Version, map[string]any{"action": "update", "id": p.ID, "proxyPassword": ""})
	if message != "" || cleared.Providers[0].ProxyHasPassword {
		t.Fatalf("password clear failed: %s %+v", message, cleared.Providers)
	}
	if secrets, _ = loadProxySecrets(path); len(secrets) != 0 {
		t.Fatalf("cleared password remains: %v", secrets)
	}
	again, message := change(cleared.Version, map[string]any{"action": "update", "id": p.ID, "proxyPassword": "again-secret"})
	if message != "" || !again.Providers[0].ProxyHasPassword {
		t.Fatalf("password reset failed: %s", message)
	}
	direct, message := change(again.Version, map[string]any{"action": "update", "id": p.ID, "proxy": map[string]any{"mode": "direct"}})
	if message != "" || direct.Providers[0].Proxy != nil || direct.Providers[0].ProxyHasPassword {
		t.Fatalf("direct mode did not clear proxy: %s %+v", message, direct.Providers)
	}
	again2, message := change(direct.Version, map[string]any{"action": "update", "id": p.ID, "proxy": map[string]any{"mode": "http", "host": "localhost", "port": 7890, "username": "bob"}, "proxyPassword": "http-secret"})
	if message != "" {
		t.Fatal(message)
	}
	deleted, message := change(again2.Version, map[string]any{"action": "delete", "id": p.ID})
	if message != "" || len(deleted.Providers) != 0 {
		t.Fatalf("delete failed: %s", message)
	}
	if secrets, _ = loadProxySecrets(path); len(secrets) != 0 {
		t.Fatalf("secret remains after provider delete: %v", secrets)
	}
	if _, message = change(deleted.Version, map[string]any{"action": "add", "name": "Bad", "openai": "https://api.example/v1", "proxy": map[string]any{"mode": "socks5", "host": "bad host", "port": 1080}}); message == "" {
		t.Fatal("invalid proxy host accepted")
	}
}

func startHTTPProxy(t *testing.T, target, expectedAuth string) (*httptest.Server, <-chan string) {
	t.Helper()
	auth := make(chan string, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			http.Error(w, "CONNECT required", http.StatusBadRequest)
			return
		}
		auth <- r.Header.Get("Proxy-Authorization")
		if expectedAuth != "" && r.Header.Get("Proxy-Authorization") != expectedAuth {
			w.Header().Set("Proxy-Authenticate", `Basic realm="test"`)
			http.Error(w, "proxy auth", http.StatusProxyAuthRequired)
			return
		}
		upstream, err := net.Dial("tcp", target)
		if err != nil {
			http.Error(w, "upstream unavailable", http.StatusBadGateway)
			return
		}
		client, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			upstream.Close()
			return
		}
		defer client.Close()
		defer upstream.Close()
		_, _ = io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go func() {
			_, _ = io.Copy(client, upstream)
			_ = client.Close()
		}()
		_, _ = io.Copy(upstream, rw)
	}))
	t.Cleanup(server.Close)
	return server, auth
}

func TestHTTPOutboundProxy(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "via-http-proxy")
	}))
	defer upstream.Close()
	valid := "Basic " + base64.StdEncoding.EncodeToString([]byte("alice:secret"))
	proxy, auth := startHTTPProxy(t, upstream.Listener.Addr().String(), valid)
	host, portText, _ := net.SplitHostPort(proxy.Listener.Addr().String())
	port, _ := strconv.Atoi(portText)
	p, err := buildProxyTransports(&proxySetting{Mode: "http", Host: host, Port: port, Username: "alice"}, "secret", &tls.Config{InsecureSkipVerify: true})
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: p.warm}
	defer p.warm.(*http.Transport).CloseIdleConnections()
	response, err := client.Get("https://upstream.test/hello")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if string(body) != "via-http-proxy" || response.StatusCode != 200 {
		t.Fatalf("unexpected response: %s %q", response.Status, body)
	}
	if got := <-auth; got != valid {
		t.Fatalf("proxy auth header: %q", got)
	}
}

func startSOCKS5(t *testing.T, expectedUser, expectedPassword, dialTarget string) (string, <-chan [2]string, <-chan string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	auth := make(chan [2]string, 8)
	targets := make(chan string, 8)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				read := func(n int) ([]byte, error) {
					b := make([]byte, n)
					_, err := io.ReadFull(c, b)
					return b, err
				}
				head, err := read(2)
				if err != nil || head[0] != 5 {
					return
				}
				methods, err := read(int(head[1]))
				if err != nil {
					return
				}
				hasUser := false
				for _, m := range methods {
					if m == 2 {
						hasUser = true
					}
				}
				method := byte(0)
				if expectedUser != "" {
					if !hasUser {
						_, _ = c.Write([]byte{5, 0xff})
						return
					}
					method = 2
					_, _ = c.Write([]byte{5, 2})
					a, err := read(2)
					if err != nil || a[0] != 1 {
						return
					}
					u, _ := read(int(a[1]))
					pl, _ := read(1)
					p, _ := read(int(pl[0]))
					auth <- [2]string{string(u), string(p)}
					if string(u) != expectedUser || string(p) != expectedPassword {
						_, _ = c.Write([]byte{1, 1})
						return
					}
					_, _ = c.Write([]byte{1, 0})
				} else {
					_, _ = c.Write([]byte{5, method})
				}
				req, err := read(4)
				if err != nil || req[0] != 5 || req[1] != 1 {
					return
				}
				var host string
				switch req[3] {
				case 1:
					b, _ := read(4)
					host = net.IP(b).String()
				case 4:
					b, _ := read(16)
					host = net.IP(b).String()
				case 3:
					n, _ := read(1)
					b, _ := read(int(n[0]))
					host = string(b)
				default:
					return
				}
				pb, err := read(2)
				if err != nil {
					return
				}
				target := net.JoinHostPort(host, strconv.Itoa(int(pb[0])<<8|int(pb[1])))
				targets <- target
				destination, err := net.Dial("tcp", dialTarget)
				if err != nil {
					_, _ = c.Write([]byte{5, 1, 0, 1, 0, 0, 0, 0, 0, 0})
					return
				}
				defer destination.Close()
				_, _ = c.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0})
				go func() {
					_, _ = io.Copy(c, destination)
					_ = c.Close()
				}()
				_, _ = io.Copy(destination, bufio.NewReader(c))
			}(conn)
		}
	}()
	return listener.Addr().String(), auth, targets
}

func TestSOCKS5OutboundProxy(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "via-socks5")
	}))
	defer upstream.Close()
	proxyAddr, auth, targets := startSOCKS5(t, "alice", "secret", upstream.Listener.Addr().String())
	host, portText, _ := net.SplitHostPort(proxyAddr)
	port, _ := strconv.Atoi(portText)
	p, err := buildProxyTransports(&proxySetting{Mode: "socks5", Host: host, Port: port, Username: "alice"}, "secret", &tls.Config{InsecureSkipVerify: true})
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: p.warm}
	defer p.warm.(*http.Transport).CloseIdleConnections()
	response, err := client.Get("https://upstream.test/hello")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if string(body) != "via-socks5" {
		t.Fatalf("unexpected body %q", body)
	}
	credential := <-auth
	if credential[0] != "alice" || credential[1] != "secret" {
		t.Fatalf("unexpected proxy credentials: %v", credential)
	}
	if got := <-targets; got != "upstream.test:443" {
		t.Fatalf("SOCKS5 should forward domain and port, got %q", got)
	}
	// Wrong credentials must fail instead of silently falling back to direct.
	wrong, err := buildProxyTransports(&proxySetting{Mode: "socks5", Host: host, Port: port, Username: "alice"}, "wrong", &tls.Config{InsecureSkipVerify: true})
	if err != nil {
		t.Fatal(err)
	}
	badClient := &http.Client{Transport: wrong.warm}
	if response, err = badClient.Get("https://upstream.test/hello"); err == nil {
		response.Body.Close()
		t.Fatal("wrong SOCKS5 credentials succeeded")
	}
	<-auth
}

func TestRegistryPerProviderOutbound(t *testing.T) {
	path := filepath.Join(t.TempDir(), "providers.json")
	directCalls, proxiedCalls := 0, 0
	direct := mock(func(r *http.Request) (*http.Response, error) {
		directCalls++
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("direct"))}, nil
	})
	var mu sync.Mutex
	var seen []string
	builder := func(p *proxySetting, password string) (providerTransports, error) {
		mu.Lock()
		seen = append(seen, fmt.Sprintf("%s:%s", p.Mode, password))
		mu.Unlock()
		return providerTransports{
			warm: mock(func(r *http.Request) (*http.Response, error) {
				proxiedCalls++
				return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("proxied"))}, nil
			}),
			fresh: func() http.RoundTripper {
				return mock(func(r *http.Request) (*http.Response, error) {
					return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("fresh"))}, nil
				})
			},
		}, nil
	}
	reg := &registry{path: path, transport: direct, proxyBuilder: builder}
	config := `[
		{"id":"direct-1","name":"Direct","openai":"https://direct.example/v1","enabled":true,"keepalive":true},
		{"id":"proxied-1","name":"Proxied","openai":"https://proxied.example/v1","enabled":true,"keepalive":true,"proxy":{"mode":"socks5","host":"127.0.0.1","port":1080}}
	]`
	testConfig(t, reg, config)
	if err := writeProxySecrets(path, map[string]string{"proxied-1": "first-secret"}); err != nil {
		t.Fatal(err)
	}
	if body := localGet(reg, "/direct-1/v1/models").Body.String(); body != "direct" || directCalls != 1 || proxiedCalls != 0 {
		t.Fatalf("direct route used wrong transport: %q direct=%d proxied=%d", body, directCalls, proxiedCalls)
	}
	if body := localGet(reg, "/proxied-1/v1/models").Body.String(); body != "proxied" || proxiedCalls != 1 {
		t.Fatalf("proxied route used wrong transport: %q direct=%d proxied=%d", body, directCalls, proxiedCalls)
	}
	mu.Lock()
	gotSeen := append([]string(nil), seen...)
	mu.Unlock()
	if len(gotSeen) != 1 || gotSeen[0] != "socks5:first-secret" {
		t.Fatalf("unexpected proxy builder calls: %v", gotSeen)
	}
	if err := writeProxySecrets(path, map[string]string{"proxied-1": "second-secret"}); err != nil {
		t.Fatal(err)
	}
	if body := localGet(reg, "/proxied-1/v1/models").Body.String(); body != "proxied" {
		t.Fatal("proxy route failed after secret update")
	}
	mu.Lock()
	if len(seen) != 2 || seen[1] != "socks5:second-secret" {
		t.Fatalf("secret change did not rebuild provider transport: %v", seen)
	}
	mu.Unlock()
}

func TestProxyBoundaries(t *testing.T) {
	for _, p := range []*proxySetting{
		{Mode: "unknown", Host: "127.0.0.1", Port: 80},
		{Mode: "http", Host: "", Port: 7890},
		{Mode: "http", Host: "http://127.0.0.1", Port: 7890},
		{Mode: "http", Host: "127.0.0.1:8080", Port: 7890},
		{Mode: "http", Host: "127.0.0.1", Port: 0},
		{Mode: "http", Host: "127.0.0.1", Port: 65536},
		{Mode: "socks5", Host: "127.0.0.1", Port: 1080, Username: strings.Repeat("x", 256)},
		{Mode: "direct", Host: "127.0.0.1", Port: 7890},
	} {
		if p.Mode == "direct" {
			if normalized, err := normalizeProxy(p); err != nil || normalized != nil {
				t.Errorf("direct mode should normalize to direct")
			}
			continue
		}
		if _, err := normalizeProxy(p); err == nil {
			t.Errorf("invalid proxy accepted: %+v", p)
		}
	}
	for _, host := range []string{"127.0.0.1", "localhost", "::1", "proxy.internal"} {
		if got, err := normalizeProxy(&proxySetting{Mode: "socks5", Host: host, Port: 1080}); err != nil || got == nil {
			t.Errorf("valid proxy rejected: %s %v", host, err)
		}
	}
	if validProxyPassword("line\nfeed") || validProxyPassword(strings.Repeat("x", 256)) {
		t.Error("invalid proxy password accepted")
	}
}

func TestRegistryInvalidProxySecretsFailClosed(t *testing.T) {
	path := filepath.Join(t.TempDir(), "providers.json")
	tr := mock(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("ok"))}, nil
	})
	reg := &registry{path: path, transport: tr}
	testConfig(t, reg, `[{"id":"direct-1","name":"Direct","openai":"https://direct.example/v1","enabled":true,"keepalive":true}]`)
	if localGet(reg, "/direct-1/v1/models").Code != 200 {
		t.Fatal("provider should work before secret file corruption")
	}
	if err := os.WriteFile(proxySecretsFile(path), []byte("{broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if localGet(reg, "/providers").Header().Get("X-Turbo-Config") != "invalid" || localGet(reg, "/direct-1/v1/models").Code != 404 {
		t.Fatal("invalid proxy secrets must disable providers")
	}
	if err := os.Remove(proxySecretsFile(path)); err != nil {
		t.Fatal(err)
	}
	if localGet(reg, "/direct-1/v1/models").Code != 200 {
		t.Fatal("provider should recover after secret file removal")
	}
}
