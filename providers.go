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

// This file is a local control plane. Only the desktop editor writes it; no
// HTTP endpoint accepts a target URL, changes a route or returns a secret.
type provider struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	OpenAI    string `json:"openai"`
	Anthropic string `json:"anthropic"`
	Enabled   bool   `json:"enabled"`
	Keepalive bool   `json:"keepalive"`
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
	seen := map[string]bool{"crs": true, "ohmytoken": true, "dashboard": true, "healthz": true, "providers": true, "metrics": true, "probe": true, "auto": true, "constructor": true, "prototype": true}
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

func customTransport(tr *http.Transport) *http.Transport {
	t := tr.Clone()
	d := net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second, Control: checkPublicAddress}
	t.DialContext = d.DialContext
	return t
}

type registry struct {
	mu              sync.Mutex
	path            string
	builtin, custom http.RoundTripper
	info            os.FileInfo
	current         *routingTable
	invalid         bool
}

func configFile() string {
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatal("cannot resolve home directory")
	}
	return filepath.Join(home, "Library", "Application Support", "TurboDesk", "providers.json")
}

// Swift writes by atomic rename. A request holds its own immutable table until
// the stream ends. On invalid config fail closed for custom providers only.
func (r *registry) table() *routingTable {
	r.mu.Lock()
	defer r.mu.Unlock()
	info, err := os.Lstat(r.path)
	if r.current != nil {
		if os.IsNotExist(err) && r.info == nil && !r.invalid {
			return r.current
		}
		if err == nil && r.info != nil && os.SameFile(info, r.info) && info.Size() == r.info.Size() && info.ModTime().Equal(r.info.ModTime()) {
			return r.current
		}
	}
	var items []provider
	if err == nil {
		if !info.Mode().IsRegular() || info.Size() > 256*1024 {
			err = invalidConfig
		} else {
			var data []byte
			if data, err = os.ReadFile(r.path); err == nil {
				items, err = parseProviders(data)
			}
		}
	}
	bad := err != nil && !os.IsNotExist(err)
	if bad && !r.invalid {
		log.Print("custom providers disabled: check providers.json")
	}
	r.invalid = bad
	r.info = info
	r.current = makeTable(routes, items, r.builtin, r.custom, bad)
	return r.current
}

func (r *registry) ServeHTTP(w http.ResponseWriter, req *http.Request) { r.table().ServeHTTP(w, req) }
