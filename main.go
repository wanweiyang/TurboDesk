package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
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
	"path/filepath"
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
			// Never let upstreams serve active documents on the loopback origin.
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
	probes  map[string]probeTarget
	cleanup func()
}

func makeTable(items []provider, tr http.RoundTripper, invalid bool) *routingTable {
	return makeTableWith(items, tr, invalid, nil, nil)
}

type desktopServices struct {
	router  smartRouter
	usage   *usageStore
	control string
}

func makeTableWith(items []provider, tr http.RoundTripper, invalid bool, secrets map[string]string, builder proxyTransportBuilder, services ...*desktopServices) *routingTable {
	var desktop *desktopServices
	if len(services) > 0 {
		desktop = services[0]
	}
	mux := http.NewServeMux()
	targets := map[string]probeTarget{}
	entries := []publicProvider{}
	var closers []func()
	for _, p := range items {
		entries = append(entries, publicProvider{p.ID, p.Name, p.OpenAI != "", p.Anthropic != "", p.Enabled, p.Keepalive})
		if !p.Enabled {
			continue
		}
		pair := providerTransports{
			warm: tr,
			fresh: func() http.RoundTripper {
				return providerTransport()
			},
		}
		if p.Proxy != nil {
			if builder == nil {
				builder = defaultProxyTransportBuilder
			}
			built, err := builder(p.Proxy, secrets[p.ID])
			if err != nil || built.warm == nil || built.fresh == nil {
				log.Printf("%s outbound proxy setup failed", p.ID)
				continue
			}
			pair = built
			if closer, ok := pair.warm.(interface{ CloseIdleConnections() }); ok {
				closers = append(closers, closer.CloseIdleConnections)
			}
		}
		outbound := pair.warm
		if desktop != nil {
			outbound = desktop.usage.wrap(p.ID, outbound)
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
			mux.Handle(prefix+"/", route(p.ID, prefix, u, outbound))
			targets[p.ID] = probeTarget{host: u.Host, keepalive: p.Keepalive, transport: pair.warm, fresh: pair.fresh}
		}
	}
	if desktop != nil && desktop.control != "" {
		desktop.router.register(mux, items, desktop.control)
		mux.HandleFunc("GET /internal/usage", func(w http.ResponseWriter, r *http.Request) {
			if !routeEqual(desktop.control, r.Header.Get("X-Turbo-Control")) {
				http.Error(w, "forbidden", 403)
				return
			}
			desktop.usage.ServeHTTP(w, r)
		})
	}
	mux.HandleFunc("GET /providers", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if invalid {
			w.Header().Set("X-Turbo-Config", "invalid")
		}
		_ = json.NewEncoder(w).Encode(entries)
	})
	mux.HandleFunc("GET /metrics", metrics)
	mux.HandleFunc("POST /probe", func(w http.ResponseWriter, r *http.Request) {
		selected, status := probeSelection(r.URL.RawQuery, targets)
		if status != 0 {
			http.Error(w, http.StatusText(status), status)
			return
		}
		if !measure(r.Context(), selected, true) {
			http.Error(w, "busy", 429)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintln(w, `{"service":"ai-turbo-proxy","ok":true,"desktop_version":"1.3.0"}`)
	})
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		// Browsers can omit Origin on GETs, including top-level navigations.
		browser := r.Header.Values("Origin") != nil || r.Header.Values("Sec-Fetch-Site") != nil
		if r.Host != addr || browser || r.URL.IsAbs() || strings.Contains(r.URL.Path, "..") || r.URL.RawPath != "" {
			http.Error(w, "invalid local request", 403)
			return
		}
		mux.ServeHTTP(w, r)
	})
	return &routingTable{handler, targets, func() {
		for _, closeIdle := range closers {
			closeIdle()
		}
	}}
}

func main() {
	var owner io.Reader
	switch {
	case len(os.Args) == 2 && os.Args[1] == "--discover":
		if err := discoverModels(os.Stdin, os.Stdout); err != nil {
			log.Fatal("model discovery failed")
		}
		return
	case len(os.Args) == 2 && os.Args[1] == "--compare":
		if err := compareRoutes(os.Stdin, os.Stdout); err != nil {
			log.Fatal(err)
		}
		return
	case len(os.Args) == 2 && os.Args[1] == "--settings":
		if err := settings(os.Stdin, os.Stdout); err != nil {
			log.Fatal(err)
		}
		return
	case len(os.Args) == 2 && os.Args[1] == "--sidecar":
		owner = os.Stdin
	case len(os.Args) == 1 || len(os.Args) == 2 && os.Args[1] == "--background":
		// Standalone gateways are not owned by a desktop process.
	default:
		log.Fatal("Usage: TurboDesk [--background|--sidecar|--settings|--compare|--discover]")
	}
	path, err := configFile()
	if err != nil {
		log.Fatal(err)
	}
	listener, err := net.Listen("tcp4", addr)
	if err != nil {
		log.Fatal(err)
	}
	defer listener.Close()
	tr := providerTransport()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if owner != nil {
		go watchOwner(owner, stop)
	}
	defer tr.CloseIdleConnections()
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		log.Fatal("unable to initialize local session")
	}
	dir := filepath.Dir(path)
	control := hex.EncodeToString(nonce[:])
	if err := writePrivate(filepath.Join(dir, ".desktop-control"), []byte(control)); err != nil {
		log.Fatal("cannot write local control file")
	}
	reg := &registry{path: path, transport: tr, desktop: &desktopServices{control: control, usage: newUsageStore(dir)}}
	go maintain(ctx, reg)
	if err := serve(ctx, listener, reg); err != nil {
		log.Fatal(err)
	}
}

// EOF also covers an unexpected exit of the desktop host. Stop keepalive
// probes immediately while allowing in-flight client requests to drain.
func watchOwner(owner io.Reader, stop context.CancelFunc) {
	_, _ = io.Copy(io.Discard, owner)
	stop()
}

func serve(ctx context.Context, listener net.Listener, app http.Handler) error {
	server := http.Server{Addr: addr, Handler: app, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := server.Shutdown(drain); err != nil {
			server.Close()
		}
		<-done
		return nil
	}
}
