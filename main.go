package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

const addr = "127.0.0.1:8787"

func route(name, prefix string, target *url.URL, transport http.RoundTripper) http.Handler {
	observedTransport := observingTransport{name: name, next: transport}
	rp := &httputil.ReverseProxy{
		Transport: observedTransport, FlushInterval: -1, ErrorLog: log.New(io.Discard, "", 0),
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out.URL.Path = strings.TrimPrefix(p.In.URL.Path, prefix)
			p.Out.URL.RawPath = ""
			p.SetURL(target)
			p.Out.Header.Del("Cookie")
			p.Out.Header.Del("Accept-Encoding")
			p.Out.Header.Del("Referer")
			p.Out.Header.Del("Origin")
			p.Out.Header.Del("X-Turbo-Session")
			p.Out.Header.Del("X-Turbo-Desktop")
			p.Out.Header.Del("X-Turbo-Control")
			// Don't let client-supplied idempotency hints opt POST into transport retries.
			if p.Out.Method == http.MethodPost {
				p.Out.GetBody = nil
			}
		},
		ModifyResponse: func(res *http.Response) error {
			// API responses share the dashboard origin. Never allow active
			// documents from upstreams to run in that origin.
			res.Header.Set("Content-Security-Policy", "default-src 'none'; sandbox")
			res.Header.Set("X-Content-Type-Options", "nosniff")
			res.Header.Del("Clear-Site-Data")
			res.Header.Del("Service-Worker-Allowed")
			res.Header.Del("Set-Cookie")
			res.Header.Del("Alt-Svc")
			for k := range res.Header {
				if strings.HasPrefix(strings.ToLower(k), "access-control-") {
					res.Header.Del(k)
				}
			}
			if res.StatusCode >= 300 && res.StatusCode < 400 {
				res.Header.Del("Location")
			}
			res.Header.Set("X-Turbo-Upstream", name)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { http.Error(w, "upstream unavailable", 502) },
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" && r.Method != "POST" && r.Method != "HEAD" {
			http.Error(w, "method not allowed", 405)
			return
		}
		if r.URL.RawPath != "" || r.Header.Get("Upgrade") != "" {
			http.Error(w, "unsupported request", 400)
			return
		}
		if r.Header.Get("Authorization") == "" && r.Header.Get("X-Api-Key") == "" {
			http.Error(w, "supply provider API key", 401)
			return
		}
		var reused atomic.Bool
		start := time.Now()
		trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) { reused.Store(info.Reused) }, GotFirstResponseByte: func() {
			log.Printf("%s reused=%t first_byte=%s", name, reused.Load(), time.Since(start).Round(time.Millisecond))
		}}
		rp.ServeHTTP(w, r.WithContext(httptrace.WithClientTrace(r.Context(), trace)))
	})
}

type observingTransport struct {
	name string
	next http.RoundTripper
}

func (t observingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	start := time.Now()
	res, err := t.next.RoundTrip(req)
	if err == nil {
		observe(t.name, start, res)
	}
	return res, err
}

type routingTable struct {
	http.Handler
	probes map[string]probeTarget
}

func gateway(hosts map[string]string, tr http.RoundTripper) http.Handler {
	return makeTable(hosts, nil, tr, tr, false)
}

func makeTable(hosts map[string]string, items []provider, tr, custom http.RoundTripper, invalid bool) *routingTable {
	mux := http.NewServeMux()
	targets := map[string]probeTarget{}
	entries := []publicProvider{}
	for _, name := range []string{"crs", "ohmytoken"} {
		host := hosts[name]
		if host == "" {
			continue
		}
		title := "CRS"
		if name == "ohmytoken" {
			title = "OhMyToken"
		}
		entries = append(entries, publicProvider{name, title, true, true, true, true})
		targets[name] = probeTarget{host: host, keepalive: true, transport: tr}
		base := &url.URL{Scheme: "https", Host: host}
		for _, prefix := range []string{"/" + name, "/" + name + "/anthropic"} {
			mux.Handle(prefix+"/", route(name, prefix, base, tr))
		}
	}
	for _, p := range items {
		entries = append(entries, publicProvider{p.ID, p.Name, p.OpenAI != "", p.Anthropic != "", p.Enabled, p.Keepalive})
		if !p.Enabled {
			continue
		}
		for suffix, raw := range map[string]string{"/v1": p.OpenAI, "/anthropic/v1": p.Anthropic} {
			if raw == "" {
				continue
			}
			u, _ := url.Parse(raw) // validated before publishing this table
			if suffix == "/anthropic/v1" && !strings.HasSuffix(u.Path, "/v1") {
				u.Path += "/v1"
			}
			prefix := "/" + p.ID + suffix
			mux.Handle(prefix+"/", route(p.ID, prefix, u, custom))
			targets[p.ID] = probeTarget{host: u.Host, keepalive: p.Keepalive, transport: custom, custom: true}
		}
	}
	mux.HandleFunc("GET /providers", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if invalid {
			w.Header().Set("X-Turbo-Config", "invalid")
		}
		_ = json.NewEncoder(w).Encode(entries)
	})
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/dashboard", 302) })
	mux.HandleFunc("POST /probe", func(w http.ResponseWriter, r *http.Request) {
		if !measure(r.Context(), targets, true) {
			http.Error(w, "busy", 429)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintln(w, `{"service":"ai-turbo-proxy","ok":true}`)
	})
	registerPanel(mux)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		allowed := origin == "" || (origin == "http://"+addr && (r.URL.Path == "/probe" || r.URL.Path == "/providers" || browserRequest(r, targets)))
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		if r.Host != addr || !allowed || r.URL.IsAbs() || strings.Contains(r.URL.Path, "..") || r.URL.RawPath != "" {
			http.Error(w, "invalid local request", 403)
			return
		}
		mux.ServeHTTP(w, r)
	})
	return &routingTable{handler, targets}
}

func browserRequest(r *http.Request, hosts map[string]probeTarget) bool {
	name, path, ok := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
	if !ok || hosts[name].host == "" {
		return false
	}
	if r.Method == http.MethodPost && strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]) == "application/json" {
		return path == "v1/chat/completions" || path == "anthropic/v1/messages"
	}
	return r.Method == http.MethodGet && (path == "v1/models" || path == "anthropic/v1/models")
}

var routes = map[string]string{"crs": "crs.0w0ai.com", "ohmytoken": "api.ohmytoken.com"}

func main() {
	portable := runtime.GOOS == "windows" || runtime.GOOS == "linux"
	mode := ""
	if len(os.Args) > 1 {
		mode = os.Args[1]
	}
	if mode != "" && mode != "--background" && mode != "--stop" {
		log.Fatal("Usage: TurboDesk [--background|--stop]")
	}
	if portable && mode == "--stop" {
		if err := control("stop"); err != nil {
			reportError(err)
		}
		return
	}
	listener, err := net.Listen("tcp4", addr)
	if err != nil {
		if portable && mode == "" {
			if e := control("open"); e != nil {
				reportError(e)
			}
			return
		}
		log.Fatal(err)
	}
	defer listener.Close()
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	tr.ForceAttemptHTTP2 = true
	tr.MaxIdleConnsPerHost = 16
	tr.MaxIdleConns = 32
	tr.IdleConnTimeout = 90 * time.Second
	tr.TLSHandshakeTimeout = 10 * time.Second
	tr.ResponseHeaderTimeout = 5 * time.Minute
	tr.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, ClientSessionCache: tls.NewLRUClientSessionCache(32)}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	defer tr.CloseIdleConnections()
	custom := customTransport(tr)
	defer custom.CloseIdleConnections()
	reg := &registry{path: configFile(), builtin: tr, custom: custom}
	var app http.Handler = reg
	var manager *desktopManager
	if portable {
		manager, err = newManager(reg, stop)
		if err != nil {
			reportError(err)
			return
		}
		app = manager
	}
	server := http.Server{Addr: addr, Handler: app, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	if portable && mode == "" {
		if err := openDesk(manager.ticket()); err != nil {
			reportError(err)
		}
	}
	go maintain(ctx, reg)
	select {
	case err := <-done:
		log.Fatal(err)
	case <-ctx.Done():
		stop()
		drain, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := server.Shutdown(drain); err != nil {
			server.Close()
		}
		<-done
	}
}
