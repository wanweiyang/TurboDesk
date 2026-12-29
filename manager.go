package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// A launch ticket is consumed once. It is removed from browser history before
// the first fetch. Only this tab receives the manager capability, not the URL.
const sessionScript = `(() => {
 const slot='turbodesk.manager';
 let token='';
 try { token=sessionStorage.getItem(slot)||'' } catch {}
 window.desktopHeaders=()=>({'X-Turbo-Desktop':'1','X-Turbo-Session':token});
 if(!location.hash.startsWith('#launch=')) return;
 const ticket=location.hash.slice(8);
 history.replaceState(null,'',location.pathname);
 window.desktopReady=(async()=>{
   const response=await fetch('/desktop/session',{method:'POST',mode:'same-origin',credentials:'omit',redirect:'error',cache:'no-store',headers:{'X-Turbo-Desktop':'1','X-Turbo-Session':ticket}});
   if(!response.ok) return;
   token=await response.text();
   try {sessionStorage.setItem(slot,token)} catch {}
 })().catch(()=>{});
})();`

type desktopManager struct {
	reg             *registry
	stop            func()
	secret, session string
	mu              sync.Mutex
	pending         string
	expiry          time.Time
}

func token(size int) string {
	b := make([]byte, size)
	if _, err := rand.Read(b); err != nil {
		panic("secure random unavailable")
	}
	return hex.EncodeToString(b)
}
func newManager(reg *registry, stop func()) (*desktopManager, error) {
	m := &desktopManager{reg: reg, stop: stop, secret: token(32), session: token(32)}
	if err := writePrivate(controlFile(reg.path), []byte(m.secret)); err != nil {
		return nil, err
	}
	return m, nil
}
func controlFile(path string) string { return filepath.Join(filepath.Dir(path), ".desktop-control") }
func writePrivate(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".turbodesk-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
func (m *desktopManager) ticket() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pending = token(32)
	m.expiry = time.Now().Add(time.Minute)
	return m.pending
}
func match(expected, actual string) bool {
	return expected != "" && subtle.ConstantTimeCompare([]byte(expected), []byte(actual)) == 1
}
func (m *desktopManager) consume(value string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !match(m.pending, value) || time.Now().After(m.expiry) {
		return false
	}
	m.pending = ""
	return true
}
func jsonError(w http.ResponseWriter, code int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}
func (m *desktopManager) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/desktop" && !strings.HasPrefix(r.URL.Path, "/desktop/") {
		m.reg.ServeHTTP(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	origin := r.Header.Get("Origin")
	if r.Host != addr || r.URL.IsAbs() || r.URL.RawPath != "" || r.URL.RawQuery != "" || origin != "" && origin != "http://"+addr {
		jsonError(w, 403, "仅限本机应用")
		return
	}
	if r.URL.Path == "/desktop/open" || r.URL.Path == "/desktop/stop" {
		if r.Method != "POST" || origin != "" || !match(m.secret, r.Header.Get("X-Turbo-Control")) {
			jsonError(w, 403, "仅限本机应用")
			return
		}
		if r.URL.Path == "/desktop/open" {
			io.WriteString(w, m.ticket())
			return
		}
		w.WriteHeader(204)
		m.stop()
		return
	}
	if r.Header.Get("X-Turbo-Desktop") != "1" || r.Method == "POST" && origin != "http://"+addr {
		jsonError(w, 403, "请重新启动 TurboDesk")
		return
	}
	credential := r.Header.Get("X-Turbo-Session")
	if r.URL.Path == "/desktop/session" && r.Method == "POST" && m.consume(credential) {
		io.WriteString(w, m.session)
		return
	}
	if r.URL.Path != "/desktop" || !match(m.session, credential) {
		jsonError(w, 403, "请重新启动 TurboDesk")
		return
	}
	if r.Method != "GET" && r.Method != "POST" {
		jsonError(w, 405, "不支持的操作")
		return
	}
	m.manage(w, r)
}

type editProvider struct {
	Action    string `json:"action"`
	Version   string `json:"version"`
	ID        string `json:"id"`
	Name      string `json:"name"`
	OpenAI    string `json:"openai"`
	Anthropic string `json:"anthropic"`
	Enabled   *bool  `json:"enabled"`
	Keepalive *bool  `json:"keepalive"`
}

func normalizedURL(raw string, anthropic bool) string {
	base := strings.TrimSuffix(strings.TrimSpace(raw), "/")
	if anthropic {
		return strings.TrimSuffix(strings.TrimSuffix(base, "/v1/messages"), "/v1")
	}
	return strings.TrimSuffix(base, "/chat/completions")
}
func (op editProvider) apply(items []provider) ([]provider, error) {
	var item provider
	index := -1
	if op.Action == "add" {
		if len(items) >= 32 || op.ID != "" {
			return nil, invalidConfig
		}
		item = provider{ID: "api-" + token(10), OpenAI: normalizedURL(op.OpenAI, false), Anthropic: normalizedURL(op.Anthropic, true), Enabled: true, Keepalive: true}
	} else {
		for i, p := range items {
			if p.ID == op.ID {
				index = i
				item = p
				break
			}
		}
		if index < 0 {
			return nil, invalidConfig
		}
		if op.Action == "delete" {
			return append(items[:index], items[index+1:]...), nil
		}
		if op.Action != "update" || op.OpenAI != "" && op.OpenAI != item.OpenAI || op.Anthropic != "" && op.Anthropic != item.Anthropic {
			return nil, invalidConfig
		}
	}
	if op.Name != "" {
		item.Name = strings.TrimSpace(op.Name)
	}
	if op.Enabled != nil {
		item.Enabled = *op.Enabled
	}
	if op.Keepalive != nil {
		item.Keepalive = *op.Keepalive
	}
	if index < 0 {
		return append(items, item), nil
	}
	items[index] = item
	return items, nil
}
func versionOf(data []byte) string { d := sha256.Sum256(data); return hex.EncodeToString(d[:]) }
func (m *desktopManager) manage(w http.ResponseWriter, r *http.Request) {
	var op editProvider
	if r.Method == "POST" {
		d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
		d.DisallowUnknownFields()
		if strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]) != "application/json" || d.Decode(&op) != nil || d.Decode(new(any)) != io.EOF {
			jsonError(w, 400, "请求格式无效")
			return
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	path := m.reg.path
	info, err := os.Lstat(path)
	data := []byte("[]")
	if err == nil && info.Mode().IsRegular() && info.Size() <= 256*1024 {
		data, err = os.ReadFile(path)
	} else if errors.Is(err, os.ErrNotExist) {
		err = nil
	} else {
		err = invalidConfig
	}
	items, parseErr := parseProviders(data)
	if err != nil || parseErr != nil {
		jsonError(w, 500, "服务商配置不可读取，请检查 providers.json")
		return
	}
	if r.Method == "POST" {
		if op.Version != versionOf(data) {
			jsonError(w, 409, "配置已变化，请刷新页面")
			return
		}
		if items, err = op.apply(items); err == nil {
			data, err = json.MarshalIndent(items, "", "  ")
			if err == nil {
				items, err = parseProviders(data)
			}
		}
		if err != nil {
			jsonError(w, 400, "请检查名称和 HTTPS 地址。只允许同一公网域名，不含端口、凭据、参数或片段，最多 32 个节点。")
			return
		}
		if err = writePrivate(path, data); err != nil {
			jsonError(w, 500, "配置写入失败")
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"version": versionOf(data), "providers": items})
}
