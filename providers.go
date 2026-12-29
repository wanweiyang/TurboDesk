package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

// Only the local settings command edits these entries. Route requests never
// select an arbitrary URL or supply a saved key.
type provider struct {
	ID               string        `json:"id"`
	Name             string        `json:"name"`
	OpenAI           string        `json:"openai"`
	Anthropic        string        `json:"anthropic"`
	Enabled          bool          `json:"enabled"`
	Keepalive        bool          `json:"keepalive"`
	Proxy            *proxySetting `json:"proxy,omitempty"`
	ProxyHasPassword bool          `json:"proxyHasPassword,omitempty"`
}

type publicProvider struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	OpenAI    bool   `json:"openai"`
	Anthropic bool   `json:"anthropic"`
	Enabled   bool   `json:"enabled"`
	Keepalive bool   `json:"keepalive"`
}

var (
	slug          = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)
	dnsName       = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]+)$`)
	safePath      = regexp.MustCompile(`^[a-zA-Z0-9._~/-]*$`)
	invalidConfig = errors.New("invalid provider configuration")
)

func endpoint(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || len(raw) > 2048 || u.Scheme != "https" || u.User != nil || strings.ContainsAny(raw, "?#%") || !safePath.MatchString(u.Path) || strings.Contains(u.Path, "//") {
		return nil, invalidConfig
	}
	u.Host = strings.ToLower(u.Host)
	if len(u.Host) > 253 || !dnsName.MatchString(u.Host) || strings.HasSuffix(u.Host, ".local") || strings.HasSuffix(u.Host, ".localhost") {
		return nil, invalidConfig
	}
	for _, part := range strings.Split(u.Path, "/") {
		if part == "." || part == ".." {
			return nil, invalidConfig
		}
	}
	u.Path = strings.TrimSuffix(u.Path, "/")
	return u, nil
}

func parseProviders(data []byte) ([]provider, error) {
	var items []provider
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(&items) != nil || items == nil || len(items) > 32 || dec.Decode(new(any)) != io.EOF {
		return nil, invalidConfig
	}
	seen := map[string]bool{"internal": true, "dashboard": true, "desktop": true, "healthz": true, "providers": true, "metrics": true, "probe": true, "auto": true, "constructor": true, "prototype": true}
	for i := range items {
		p := &items[i]
		if !slug.MatchString(p.ID) || seen[p.ID] || strings.TrimSpace(p.Name) == "" || utf8.RuneCountInString(p.Name) > 60 || strings.ContainsAny(p.Name, "\r\n\x00") {
			return nil, invalidConfig
		}
		seen[p.ID] = true
		var host string
		for _, base := range []*string{&p.OpenAI, &p.Anthropic} {
			if *base == "" {
				continue
			}
			u, err := endpoint(*base)
			if err != nil || host != "" && host != u.Host {
				return nil, invalidConfig
			}
			host = u.Host
			*base = u.String()
		}
		if host == "" {
			return nil, invalidConfig
		}
		normalizedProxy, err := normalizeProxy(p.Proxy)
		if err != nil {
			return nil, invalidConfig
		}
		p.Proxy = normalizedProxy
		p.ProxyHasPassword = false
	}
	return items, nil
}

// Validate the actual resolved address at dial time, not just the DNS name
// entered in the form. The TLS handshake still verifies the original host.
func checkPublicAddress(_, address string, _ syscall.RawConn) error {
	target, err := netip.ParseAddrPort(address)
	if err != nil {
		return invalidConfig
	}
	ip := target.Addr().Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
		return invalidConfig
	}
	for _, cidr := range []string{"100.64.0.0/10", "192.0.0.0/24", "198.18.0.0/15", "240.0.0.0/4", "64:ff9b::/96", "2002::/16"} {
		if netip.MustParsePrefix(cidr).Contains(ip) {
			return invalidConfig
		}
	}
	return nil
}

func providerTransport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = nil
	d := net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second, Control: checkPublicAddress}
	t.DialContext = d.DialContext
	return tuneTransport(t, nil)
}

type registry struct {
	mu           sync.Mutex
	desktop      *desktopServices
	path         string
	transport    http.RoundTripper
	proxyBuilder proxyTransportBuilder
	info         os.FileInfo
	secretInfo   os.FileInfo
	current      *routingTable
	invalid      bool
}

func configFile() (string, error) {
	home, err := os.UserConfigDir()
	if err != nil {
		return "", errors.New("无法定位用户配置目录")
	}
	return filepath.Join(home, "TurboDesk", "providers.json"), nil
}

func sameFileInfo(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

// Settings are replaced atomically. A request holds its immutable table until
// the stream ends. Invalid or missing configuration exposes no upstreams.
func (r *registry) table() *routingTable {
	r.mu.Lock()
	defer r.mu.Unlock()
	info, err := os.Lstat(r.path)
	if os.IsNotExist(err) {
		info, err = nil, nil
	}
	secretInfo, secretErr := os.Lstat(proxySecretsFile(r.path))
	if os.IsNotExist(secretErr) {
		secretInfo, secretErr = nil, nil
	}
	if r.current != nil && sameFileInfo(info, r.info) && sameFileInfo(secretInfo, r.secretInfo) && err == nil && secretErr == nil {
		return r.current
	}
	var items []provider
	bad := err != nil
	if err == nil && info != nil {
		if !info.Mode().IsRegular() || info.Size() > 256*1024 {
			bad = true
		} else {
			var data []byte
			if data, err = os.ReadFile(r.path); err == nil {
				items, err = parseProviders(data)
			}
			if err != nil {
				bad = true
			}
		}
	}
	secrets := map[string]string{}
	if secretErr != nil {
		bad = true
	} else if secretInfo != nil {
		if loaded, loadErr := loadProxySecrets(r.path); loadErr != nil {
			bad = true
		} else {
			secrets = loaded
		}
	}
	changed := !sameFileInfo(info, r.info) || !sameFileInfo(secretInfo, r.secretInfo)
	if bad && (changed || !r.invalid) {
		log.Print("providers disabled: check providers.json and proxy-secrets.json")
	}
	if bad {
		items = nil
	}
	builder := r.proxyBuilder
	if builder == nil {
		builder = defaultProxyTransportBuilder
	}
	next := makeTableWith(items, r.transport, bad, secrets, builder, r.desktop)
	if r.current != nil {
		r.current.cleanup()
	}
	r.invalid = bad
	r.info = info
	r.secretInfo = secretInfo
	r.current = next
	return r.current
}

func (r *registry) ServeHTTP(w http.ResponseWriter, req *http.Request) { r.table().ServeHTTP(w, req) }
