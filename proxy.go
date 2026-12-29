package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// proxySetting describes an optional per-provider outbound proxy. Passwords
// intentionally do not live in this struct or in providers.json.
type proxySetting struct {
	Mode     string `json:"mode"`
	Host     string `json:"host,omitempty"`
	Port     int    `json:"port,omitempty"`
	Username string `json:"username,omitempty"`
}

type providerTransports struct {
	warm  http.RoundTripper
	fresh func() http.RoundTripper
}

type proxyTransportBuilder func(*proxySetting, string) (providerTransports, error)

var proxyDomain = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$`)

// normalizeProxy returns nil for direct mode and validated metadata otherwise.
// Proxy hosts may be loopback/private because local proxies such as Clash are
// common; the upstream API hostname is separately restricted by endpoint().
func normalizeProxy(p *proxySetting) (*proxySetting, error) {
	if p == nil {
		return nil, nil
	}
	mode := strings.ToLower(strings.TrimSpace(p.Mode))
	if mode == "" || mode == "direct" {
		return nil, nil
	}
	if mode != "http" && mode != "socks5" {
		return nil, invalidConfig
	}
	host := strings.Trim(strings.TrimSpace(p.Host), "[]")
	if host == "" || len(host) > 253 {
		return nil, invalidConfig
	}
	if ip := net.ParseIP(host); ip != nil {
		host = ip.String()
	} else {
		host = strings.ToLower(host)
		if !proxyDomain.MatchString(host) || strings.ContainsAny(host, ": \t\r\n/\\") {
			return nil, invalidConfig
		}
	}
	if p.Port < 1 || p.Port > 65535 {
		return nil, invalidConfig
	}
	username := p.Username
	if len(username) > 255 || strings.ContainsAny(username, "\r\n\x00") {
		return nil, invalidConfig
	}
	return &proxySetting{Mode: mode, Host: host, Port: p.Port, Username: username}, nil
}

func validProxyPassword(password string) bool {
	return len(password) <= 255 && !strings.ContainsAny(password, "\r\n\x00")
}

func tuneTransport(t *http.Transport, tlsConfig *tls.Config) *http.Transport {
	t.ForceAttemptHTTP2 = true
	t.MaxIdleConnsPerHost = 16
	t.MaxIdleConns = 32
	t.IdleConnTimeout = 90 * time.Second
	t.TLSHandshakeTimeout = 10 * time.Second
	t.ResponseHeaderTimeout = 5 * time.Minute
	if tlsConfig != nil {
		t.TLSClientConfig = tlsConfig.Clone()
	} else {
		t.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, ClientSessionCache: tls.NewLRUClientSessionCache(32)}
	}
	return t
}

// buildProxyTransports creates a warm transport and a factory for cold
// transports. Both use the same configured outbound route, so probes compare
// pool reuse on the route the provider actually uses.
func buildProxyTransports(p *proxySetting, password string, tlsConfig *tls.Config) (providerTransports, error) {
	if p == nil {
		return providerTransports{}, invalidConfig
	}
	normalized, err := normalizeProxy(p)
	if err != nil || normalized == nil {
		return providerTransports{}, invalidConfig
	}
	if !validProxyPassword(password) {
		return providerTransports{}, invalidConfig
	}
	makeTransport := func() *http.Transport {
		t := tuneTransport(http.DefaultTransport.(*http.Transport).Clone(), tlsConfig)
		t.Proxy = nil
		if normalized.Mode == "http" {
			proxyURL := &url.URL{Scheme: "http", Host: net.JoinHostPort(normalized.Host, strconv.Itoa(normalized.Port))}
			if normalized.Username != "" {
				proxyURL.User = url.UserPassword(normalized.Username, password)
			}
			t.Proxy = http.ProxyURL(proxyURL)
			t.DialContext = (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext
		} else {
			t.DialContext = socks5DialContext(normalized, password)
		}
		return t
	}
	warm := makeTransport()
	return providerTransports{warm: warm, fresh: func() http.RoundTripper { return makeTransport() }}, nil
}

func defaultProxyTransportBuilder(p *proxySetting, password string) (providerTransports, error) {
	return buildProxyTransports(p, password, nil)
}

func socks5DialContext(p *proxySetting, password string) func(context.Context, string, string) (net.Conn, error) {
	proxyAddr := net.JoinHostPort(p.Host, strconv.Itoa(p.Port))
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if network != "tcp" && network != "tcp4" && network != "tcp6" {
			return nil, errors.New("SOCKS5 仅支持 TCP")
		}
		d := net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
		conn, err := d.DialContext(ctx, "tcp", proxyAddr)
		if err != nil {
			return nil, errors.New("SOCKS5 代理连接失败")
		}
		ok := false
		defer func() {
			if !ok {
				conn.Close()
			}
		}()
		if deadline, found := ctx.Deadline(); found {
			conn.SetDeadline(deadline)
		} else {
			conn.SetDeadline(time.Now().Add(15 * time.Second))
		}
		defer conn.SetDeadline(time.Time{})
		if err := socks5Handshake(conn, p, password, addr); err != nil {
			return nil, err
		}
		ok = true
		return conn, nil
	}
}

func socks5Handshake(conn net.Conn, p *proxySetting, password, target string) error {
	methods := []byte{0x00}
	if p.Username != "" {
		methods = append(methods, 0x02)
	}
	greeting := append([]byte{0x05, byte(len(methods))}, methods...)
	if _, err := conn.Write(greeting); err != nil {
		return errors.New("SOCKS5 握手失败")
	}
	reply := make([]byte, 2)
	if _, err := io.ReadFull(conn, reply); err != nil {
		return errors.New("SOCKS5 握手失败")
	}
	if reply[0] != 0x05 {
		return errors.New("SOCKS5 代理响应无效")
	}
	switch reply[1] {
	case 0x00:
	case 0x02:
		if p.Username == "" || len(p.Username) > 255 || len(password) > 255 {
			return errors.New("SOCKS5 认证方式不被支持")
		}
		auth := []byte{0x01, byte(len(p.Username))}
		auth = append(auth, []byte(p.Username)...)
		auth = append(auth, byte(len(password)))
		auth = append(auth, []byte(password)...)
		if _, err := conn.Write(auth); err != nil {
			return errors.New("SOCKS5 认证失败")
		}
		status := make([]byte, 2)
		if _, err := io.ReadFull(conn, status); err != nil || status[0] != 0x01 || status[1] != 0x00 {
			return errors.New("SOCKS5 用户名或密码错误")
		}
	default:
		return errors.New("SOCKS5 认证方式不被支持")
	}

	host, portText, err := net.SplitHostPort(target)
	if err != nil {
		return errors.New("SOCKS5 目标地址无效")
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return errors.New("SOCKS5 目标端口无效")
	}
	request := []byte{0x05, 0x01, 0x00}
	if ip := net.ParseIP(host); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			request = append(request, 0x01)
			request = append(request, ip4...)
		} else {
			ip16 := ip.To16()
			if ip16 == nil {
				return errors.New("SOCKS5 目标地址无效")
			}
			request = append(request, 0x04)
			request = append(request, ip16...)
		}
	} else {
		if host == "" || len(host) > 255 {
			return errors.New("SOCKS5 目标地址无效")
		}
		request = append(request, 0x03, byte(len(host)))
		request = append(request, []byte(host)...)
	}
	request = append(request, byte(port>>8), byte(port))
	if _, err := conn.Write(request); err != nil {
		return errors.New("SOCKS5 连接请求失败")
	}
	header := make([]byte, 4)
	if _, err := io.ReadFull(conn, header); err != nil {
		return errors.New("SOCKS5 连接响应失败")
	}
	if header[0] != 0x05 || header[1] != 0x00 {
		return errors.New("SOCKS5 代理拒绝连接")
	}
	switch header[3] {
	case 0x01:
		_, err = io.CopyN(io.Discard, conn, 4+2)
	case 0x04:
		_, err = io.CopyN(io.Discard, conn, 16+2)
	case 0x03:
		length := make([]byte, 1)
		if _, err = io.ReadFull(conn, length); err == nil {
			_, err = io.CopyN(io.Discard, conn, int64(length[0])+2)
		}
	default:
		return errors.New("SOCKS5 连接响应无效")
	}
	if err != nil {
		return errors.New("SOCKS5 连接响应失败")
	}
	return nil
}

func proxySecretsFile(providersPath string) string {
	return filepath.Join(filepath.Dir(providersPath), "proxy-secrets.json")
}

func loadProxySecrets(providersPath string) (map[string]string, error) {
	secrets := map[string]string{}
	path := proxySecretsFile(providersPath)
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return secrets, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 64*1024 {
		return nil, invalidConfig
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var values map[string]string
	if decoder.Decode(&values) != nil || values == nil || decoder.Decode(new(any)) != io.EOF {
		return nil, invalidConfig
	}
	for id, password := range values {
		if !slug.MatchString(id) || !validProxyPassword(password) {
			return nil, invalidConfig
		}
	}
	return values, nil
}

func writeProxySecrets(providersPath string, secrets map[string]string) error {
	if secrets == nil {
		secrets = map[string]string{}
	}
	data, err := json.MarshalIndent(secrets, "", "  ")
	if err != nil {
		return err
	}
	return writePrivate(proxySecretsFile(providersPath), append(data, '\n'))
}
