package main

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

const routeLease = 90 * time.Second

var (
	routeToken = regexp.MustCompile(`^[0-9a-f]{64}$`)
	routeAlias = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$`)
	routeKey   = regexp.MustCompile(`^[!-~]+$`)
)

type routeCandidate struct {
	Provider string `json:"provider"`
	Wire     string `json:"wire"`
	Model    string `json:"model"`
	Base     string `json:"base"`
	Key      string `json:"key"`
}

type routeChange struct {
	Enabled    *bool            `json:"enabled"`
	Renew      string           `json:"renew"`
	Alias      string           `json:"alias"`
	Token      string           `json:"token"`
	Fallback   bool             `json:"fallback"`
	Candidates []routeCandidate `json:"candidates"`
}

// Configurations are immutable. Expiry and cooldowns belong to one activation,
// not to a particular HTTP handler or provider table.
type smartRouter struct {
	mu      sync.Mutex
	plan    *routeChange
	expires time.Time
	timer   *time.Timer
	cool    map[int]time.Time
}

func (r *smartRouter) clearLocked() {
	if r.timer != nil {
		r.timer.Stop()
	}
	r.plan, r.timer, r.cool = nil, nil, nil
}

func (r *smartRouter) currentLocked() *routeChange {
	if r.plan != nil && !time.Now().Before(r.expires) {
		r.clearLocked()
	}
	return r.plan
}

func (r *smartRouter) renewLocked() {
	r.expires = time.Now().Add(routeLease)
	if r.timer != nil {
		r.timer.Stop()
	}
	r.timer = time.AfterFunc(routeLease, func() { r.mu.Lock(); defer r.mu.Unlock(); r.currentLocked() })
}

func routeEqual(a, b string) bool {
	return a != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func (plan *routeChange) compatible(items []provider) bool {
	// Bind each unlocked credential to its original endpoint, even across reloads.
	for _, c := range plan.Candidates {
		found := false
		for _, p := range items {
			if p.Enabled && p.ID == c.Provider && c.Base != "" && ((c.Wire == "openai" && c.Base == p.OpenAI) || (c.Wire == "anthropic" && c.Base == p.Anthropic)) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func (plan *routeChange) valid(items []provider) bool {
	if !routeToken.MatchString(plan.Token) || !routeAlias.MatchString(plan.Alias) || len(plan.Candidates) == 0 || len(plan.Candidates) > 32 {
		return false
	}
	seen := map[[3]string]bool{}
	for _, c := range plan.Candidates {
		id := [3]string{c.Provider, c.Wire, c.Model}
		if seen[id] || !slug.MatchString(c.Provider) || c.Provider == "auto" || len(c.Key) > 4096 || !routeKey.MatchString(c.Key) || len(c.Model) > 256 || !routeKey.MatchString(c.Model) {
			return false
		}
		seen[id] = true
	}
	return plan.compatible(items)
}

func routerError(w http.ResponseWriter, status int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"message": http.StatusText(status)}})
}

func (r *smartRouter) register(mux *http.ServeMux, items []provider, control string) {
	if control == "" {
		return
	}
	r.mu.Lock()
	if r.plan != nil && !r.plan.compatible(items) {
		r.clearLocked()
	}
	r.mu.Unlock()
	local := func(q *http.Request) bool {
		return q.Header.Values("Origin") == nil && q.Header.Values("Sec-Fetch-Site") == nil
	}
	mux.HandleFunc("/internal/router", func(w http.ResponseWriter, q *http.Request) {
		if !local(q) || !routeEqual(control, q.Header.Get("X-Turbo-Control")) {
			routerError(w, 403)
			return
		}
		var change routeChange
		switch q.Method {
		case "POST":
			d := json.NewDecoder(http.MaxBytesReader(w, q.Body, 256<<10))
			d.DisallowUnknownFields()
			if d.Decode(&change) != nil || d.Decode(new(any)) != io.EOF || (change.Enabled == nil) == (change.Renew == "") || (change.Enabled != nil && *change.Enabled && !change.valid(items)) {
				routerError(w, 400)
				return
			}
		case "GET":
		default:
			routerError(w, 405)
			return
		}
		r.mu.Lock()
		current := r.currentLocked()
		if change.Renew != "" {
			if current == nil || !routeEqual(current.Token, change.Renew) || !current.compatible(items) {
				r.mu.Unlock()
				routerError(w, 409)
				return
			}
			r.renewLocked()
		} else if change.Enabled != nil {
			r.clearLocked()
			if *change.Enabled {
				r.plan = &change
				r.cool = map[int]time.Time{}
				r.renewLocked()
			}
		}
		enabled := r.plan != nil
		r.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"enabled": enabled})
	})
	handle := func(w http.ResponseWriter, q *http.Request) {
		if !local(q) {
			routerError(w, 403)
			return
		}
		r.mu.Lock()
		plan := r.currentLocked()
		r.mu.Unlock()
		if plan == nil || !plan.compatible(items) {
			routerError(w, 503)
			return
		}
		bearer, ok := strings.CutPrefix(q.Header.Get("Authorization"), "Bearer ")
		if !(ok && routeEqual(plan.Token, bearer)) && !routeEqual(plan.Token, q.Header.Get("X-Api-Key")) {
			routerError(w, 401)
			return
		}
		if q.Method == "GET" || q.Method == "HEAD" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"object": "list", "data": []any{map[string]any{"id": plan.Alias, "object": "model", "owned_by": "local", "created": 0}}})
			return
		}
		r.dispatch(mux, w, q, plan)
	}
	for _, pattern := range []string{"GET /auto/v1/models", "POST /auto/v1/chat/completions", "POST /auto/v1/responses", "POST /auto/anthropic/v1/messages", "POST /auto/anthropic/v1/messages/count_tokens"} {
		mux.HandleFunc(pattern, handle)
	}
}

func (r *smartRouter) dispatch(mux *http.ServeMux, w http.ResponseWriter, q *http.Request, plan *routeChange) {
	const limit = 32 << 20
	data, err := io.ReadAll(io.LimitReader(q.Body, limit+1))
	if len(data) > limit {
		routerError(w, 413)
		return
	}
	var body map[string]json.RawMessage
	var alias string
	if err != nil || json.Unmarshal(data, &body) != nil || json.Unmarshal(body["model"], &alias) != nil || alias != plan.Alias {
		routerError(w, 400)
		return
	}
	suffix := strings.TrimPrefix(q.URL.Path, "/auto")
	wire := "openai"
	if strings.HasPrefix(suffix, "/anthropic/") {
		wire = "anthropic"
	}
	var eligible []int
	compatible := false
	r.mu.Lock()
	for i, c := range plan.Candidates {
		if wire != c.Wire {
			continue
		}
		compatible = true
		if !time.Now().Before(r.cool[i]) {
			eligible = append(eligible, i)
		}
		if !plan.Fallback {
			break
		}
	}
	r.mu.Unlock()
	if !compatible {
		routerError(w, 400)
		return
	}
	for n, i := range eligible {
		if q.Context().Err() != nil {
			return
		}
		r.mu.Lock()
		active := r.currentLocked() == plan
		r.mu.Unlock()
		if !active {
			routerError(w, 503)
			return
		}
		c := plan.Candidates[i]
		body["model"], _ = json.Marshal(c.Model)
		payload, _ := json.Marshal(body)
		req := q.Clone(q.Context())
		req.URL = &url.URL{Path: "/" + c.Provider + suffix}
		req.RequestURI = req.URL.Path
		req.TransferEncoding, req.Trailer, req.GetBody = nil, nil, nil
		req.ContentLength = int64(len(payload))
		req.Body = io.NopCloser(bytes.NewReader(payload))
		req.Header = make(http.Header)
		req.Header.Set("Content-Type", "application/json")
		if wire == "anthropic" {
			req.Header.Set("X-Api-Key", c.Key)
			version := q.Header.Get("Anthropic-Version")
			if version == "" {
				version = "2023-06-01"
			}
			req.Header.Set("Anthropic-Version", version)
			if beta := q.Header.Get("Anthropic-Beta"); beta != "" {
				req.Header.Set("Anthropic-Beta", beta)
			}
		} else {
			req.Header.Set("Authorization", "Bearer "+c.Key)
		}
		out := &routeResponse{ResponseWriter: w, header: make(http.Header), canRetry: n+1 < len(eligible)}
		mux.ServeHTTP(out, req)
		if out.status == 429 {
			r.mu.Lock()
			if r.plan == plan {
				r.cool[i] = time.Now().Add(30 * time.Second)
			}
			r.mu.Unlock()
		}
		if !out.retry {
			return
		}
	}
	routerError(w, 429)
}

// Keep headers isolated until the first final status. Successful bodies and
// flushes go straight to the client; never replay a partial or failed stream.
type routeResponse struct {
	http.ResponseWriter
	header          http.Header
	status          int
	canRetry, retry bool
}

func (o *routeResponse) Header() http.Header { return o.header }
func (o *routeResponse) WriteHeader(status int) {
	if o.status != 0 || status < 200 {
		return
	}
	o.status = status
	if status == 429 && o.canRetry {
		o.retry = true
		return
	}
	for k, v := range o.header {
		o.ResponseWriter.Header()[k] = v
	}
	o.ResponseWriter.WriteHeader(status)
}
func (o *routeResponse) Write(p []byte) (int, error) {
	o.WriteHeader(200)
	if o.retry {
		return len(p), nil
	}
	return o.ResponseWriter.Write(p)
}
func (o *routeResponse) Flush() {
	o.WriteHeader(200)
	if !o.retry {
		_ = http.NewResponseController(o.ResponseWriter).Flush()
	}
}
