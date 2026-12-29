package main

import (
	"context"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"sync"
	"sync/atomic"
	"time"
)

type probeResult struct {
	WarmMS      float64   `json:"warm_ms"`
	ColdMS      float64   `json:"cold_ms"`
	ColdStatus  int       `json:"cold_status"`
	ColdChecked time.Time `json:"cold_checked"`
	Status      int       `json:"status"`
	Checked     time.Time `json:"checked"`
	Reused      bool      `json:"reused"`
	Protocol    string    `json:"protocol"`
	Error       string    `json:"error,omitempty"`
}

var probes = struct {
	sync.Mutex
	data map[string]probeResult
}{data: map[string]probeResult{}}
var probing sync.Mutex

func probeSnapshot() map[string]probeResult {
	probes.Lock()
	defer probes.Unlock()
	out := map[string]probeResult{}
	for k, v := range probes.data {
		out[k] = v
	}
	return out
}
func head(ctx context.Context, tr http.RoundTripper, host string) probeResult {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	var reused atomic.Bool
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{GotConn: func(c httptrace.GotConnInfo) { reused.Store(c.Reused) }})
	req, err := http.NewRequestWithContext(ctx, "HEAD", "https://"+host+"/", nil)
	start := time.Now()
	result := probeResult{Checked: start, Error: "连接失败或超时"}
	if err != nil {
		return result
	}
	res, err := tr.RoundTrip(req)
	if err != nil {
		return result
	}
	res.Body.Close()
	return probeResult{Checked: start, Status: res.StatusCode, Protocol: res.Proto, Reused: reused.Load(), WarmMS: float64(time.Since(start)) / 1e6}
}

type probeTarget struct {
	host      string
	keepalive bool
	transport http.RoundTripper
	fresh     func() http.RoundTripper
}

// Only an absent query means "all". Invalid selectors must not trigger a
// broader measurement or allow a caller to supply a destination.
func probeSelection(raw string, targets map[string]probeTarget) (map[string]probeTarget, int) {
	if raw == "" {
		return targets, 0
	}
	query, err := url.ParseQuery(raw)
	if err != nil || len(query) != 1 || len(query["node"]) != 1 || !slug.MatchString(query.Get("node")) {
		return nil, http.StatusBadRequest
	}
	id := query.Get("node")
	target, ok := targets[id]
	if !ok {
		return nil, http.StatusNotFound
	}
	return map[string]probeTarget{id: target}, 0
}

func measure(ctx context.Context, hosts map[string]probeTarget, compare bool) bool {
	if !probing.TryLock() {
		return false
	}
	defer probing.Unlock()
	var wg sync.WaitGroup
	for name, target := range hosts {
		if !compare && !target.keepalive {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			old := probeSnapshot()[name]
			warm := head(ctx, target.transport, target.host)
			warm.ColdMS, warm.ColdStatus, warm.ColdChecked = old.ColdMS, old.ColdStatus, old.ColdChecked
			if compare {
				cold := target.fresh
				var coldTransport http.RoundTripper
				if cold != nil {
					coldTransport = cold()
				} else {
					coldTransport = providerTransport()
				}
				if closer, ok := coldTransport.(interface{ CloseIdleConnections() }); ok {
					defer closer.CloseIdleConnections()
				}
				direct := head(ctx, coldTransport, target.host)
				warm.ColdMS, warm.ColdStatus, warm.ColdChecked = direct.WarmMS, direct.Status, direct.Checked
			}
			probes.Lock()
			probes.data[name] = warm
			probes.Unlock()
		}()
	}
	wg.Wait()
	return true
}
func maintain(ctx context.Context, reg *registry) {
	measure(ctx, reg.table().probes, false)
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			measure(ctx, reg.table().probes, false)
		}
	}
}
