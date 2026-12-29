package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	usageLimit        = 2048    // daily provider/model/protocol buckets
	usagePayloadLimit = 2 << 20 // per JSON response or SSE event, not per stream
)

// Input includes cache reads and writes on all protocols. Reported distinguishes
// an explicit zero from a completion with no upstream token accounting.
type usageCounts struct {
	Requests   uint64 `json:"requests"`
	Failures   uint64 `json:"failures"`
	Reported   uint64 `json:"reported"`
	Input      uint64 `json:"input"`
	Output     uint64 `json:"output"`
	Cached     uint64 `json:"cached"`
	CacheWrite uint64 `json:"cache_write"`
}

func (c *usageCounts) add(other usageCounts) {
	c.Requests += other.Requests
	c.Failures += other.Failures
	c.Reported += other.Reported
	c.Input += other.Input
	c.Output += other.Output
	c.Cached += other.Cached
	c.CacheWrite += other.CacheWrite
}

type usageKey struct {
	Date     string `json:"date"`
	Provider string `json:"provider"`
	Model    string `json:"model"`
	Protocol string `json:"protocol"`
}

type usageRow struct {
	usageKey
	usageCounts
}

type usageStore struct {
	mu      sync.Mutex
	path    string
	rows    []usageRow
	durable bool
}

var usageModel = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/@+~-]{0,127}$`)

func validUsageModel(model string) bool {
	return usageModel.MatchString(model) && !strings.HasPrefix(strings.ToLower(model), "sk-")
}

func newUsageStore(dir string) *usageStore {
	s := &usageStore{rows: []usageRow{}}
	if dir == "" {
		return s
	}
	path := filepath.Join(dir, "usage.json")
	info, err := os.Lstat(path)
	if !os.IsNotExist(err) {
		// Preserve an unreadable/corrupt file rather than replacing the history.
		if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
			return s
		}
		data, err := os.ReadFile(path)
		var rows []usageRow
		if err != nil || json.Unmarshal(data, &rows) != nil || rows == nil || len(rows) > usageLimit {
			return s
		}
		for _, row := range rows {
			if _, err := time.Parse(time.DateOnly, row.Date); err != nil || !slug.MatchString(row.Provider) || !validUsageModel(row.Model) {
				return s
			}
			switch row.Protocol {
			case "chat", "responses", "messages":
			default:
				return s
			}
		}
		s.rows = rows
	}
	s.path, s.durable = path, true
	return s
}

func (s *usageStore) record(row usageRow) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx, oldest := -1, 0
	for i, prev := range s.rows {
		if prev.usageKey == row.usageKey {
			idx = i
			break
		}
		if prev.Date < s.rows[oldest].Date {
			oldest = i
		}
	}
	switch {
	case idx >= 0:
		s.rows[idx].add(row.usageCounts)
	case len(s.rows) == usageLimit:
		copy(s.rows[oldest:], s.rows[oldest+1:])
		s.rows[len(s.rows)-1] = row
	default:
		s.rows = append(s.rows, row)
	}
	if s.path != "" {
		data, err := json.Marshal(s.rows)
		s.durable = err == nil && writePrivate(s.path, data) == nil
	}
}

func (s *usageStore) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.mu.Lock()
	rows, durable := append([]usageRow{}, s.rows...), s.durable
	s.mu.Unlock()
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].Date > rows[j].Date })
	date := time.Now().Format(time.DateOnly)
	var today usageCounts
	for _, row := range rows {
		if row.Date == date {
			today.add(row.usageCounts)
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(struct {
		Rows    []usageRow  `json:"rows"`
		Today   usageCounts `json:"today"`
		Durable bool        `json:"durable"`
	}{rows, today, durable})
}

type usageTransport struct {
	store    *usageStore
	provider string
	next     http.RoundTripper
}

func (s *usageStore) wrap(name string, next http.RoundTripper) http.RoundTripper {
	if s == nil {
		return next
	}
	if !slug.MatchString(name) {
		name = "unknown"
	}
	return usageTransport{s, name, next}
}

func (t usageTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	path := strings.TrimRight(r.URL.Path, "/")
	var protocol string
	switch {
	case r.Method != http.MethodPost:
		return t.next.RoundTrip(r)
	case strings.HasSuffix(path, "/chat/completions"):
		protocol = "chat"
	case strings.HasSuffix(path, "/responses"):
		protocol = "responses"
	case strings.HasSuffix(path, "/messages"):
		protocol = "messages"
	default:
		return t.next.RoundTrip(r)
	}
	// Do not read or rewrite request bodies, headers or query parameters.
	row := usageRow{usageKey{time.Now().Format(time.DateOnly), t.provider, "unknown", protocol}, usageCounts{Requests: 1}}
	res, err := t.next.RoundTrip(r)
	if err != nil || res.StatusCode < 200 || res.StatusCode >= 300 {
		row.Failures = 1
		t.store.record(row)
	} else if res.Body == nil || res.Header.Get("Content-Encoding") != "" {
		t.store.record(row)
	} else {
		stream := strings.HasPrefix(strings.ToLower(res.Header.Get("Content-Type")), "text/event-stream")
		res.Body = &usageBody{ReadCloser: res.Body, store: t.store, row: row, stream: stream}
	}
	return res, err
}

type usageBody struct {
	io.ReadCloser
	store              *usageStore
	mu                 sync.Mutex
	row                usageRow
	stream, done, skip bool
	buf                []byte
	partial            []byte // multi-line SSE data fields
	skipEvent          bool
}

func (b *usageBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.done {
		for data := p[:n]; len(data) > 0; {
			part, end := data, false
			data = nil
			if b.stream {
				part, data, end = bytes.Cut(part, []byte{'\n'})
			}
			if len(part)+len(b.buf) > usagePayloadLimit {
				b.skip = true
			}
			if !b.skip {
				b.buf = append(b.buf, part...)
			}
			if end {
				b.consume()
			}
		}
		if err != nil {
			b.finish(err != io.EOF)
		}
	}
	return n, err
}

func (b *usageBody) Close() error {
	err := b.ReadCloser.Close()
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.done {
		b.finish(true)
	}
	return err
}

func (b *usageBody) finish(failed bool) {
	b.done = true
	b.consume()
	if len(b.partial) != 0 {
		b.decode(b.partial)
	}
	b.buf = nil
	b.partial = nil
	if failed {
		b.row.Failures = 1
	}
	if b.row.Protocol == "messages" {
		b.row.Input += b.row.Cached + b.row.CacheWrite
	}
	b.store.record(b.row)
}

// Decode only accounting fields. Streaming usage is cumulative, including the
// message_start/message_delta split in Anthropic and repeated final events.
type usageTokens struct {
	Prompt        *uint32 `json:"prompt_tokens"`
	Completion    *uint32 `json:"completion_tokens"`
	Input         *uint32 `json:"input_tokens"`
	Output        *uint32 `json:"output_tokens"`
	Read          uint32  `json:"cache_read_input_tokens"`
	Write         uint32  `json:"cache_creation_input_tokens"`
	Hit           uint32  `json:"prompt_cache_hit_tokens"`
	PromptDetails struct {
		Cached uint32 `json:"cached_tokens"`
	} `json:"prompt_tokens_details"`
	InputDetails struct {
		Cached uint32 `json:"cached_tokens"`
	} `json:"input_tokens_details"`
}

type usageEnvelope struct {
	Model  string      `json:"model"`
	Status string      `json:"status"`
	Usage  usageTokens `json:"usage"`
	Error  *struct{}   `json:"error"`
}

func (b *usageBody) consume() {
	payload, skip := b.buf, b.skip
	b.buf, b.skip = b.buf[:0], false
	if skip {
		b.partial, b.skipEvent = nil, true
		return
	}
	if b.stream {
		if len(bytes.TrimSpace(payload)) == 0 {
			if len(b.partial) != 0 {
				b.decode(b.partial)
			}
			b.partial, b.skipEvent = nil, false
			return
		}
		var ok bool
		payload, ok = bytes.CutPrefix(payload, []byte("data:"))
		if !ok || b.skipEvent {
			return
		}
		if len(b.partial) != 0 || !json.Valid(payload) {
			if len(b.partial)+len(payload)+1 > usagePayloadLimit {
				b.partial, b.skipEvent = nil, true
				return
			}
			b.partial = append(append(b.partial, '\n'), payload...)
			return
		}
	}
	b.decode(payload)
}

func (b *usageBody) decode(payload []byte) {
	var event struct {
		usageEnvelope
		Type     string         `json:"type"`
		Message  *usageEnvelope `json:"message"`
		Response *usageEnvelope `json:"response"`
	}
	if json.Unmarshal(payload, &event) != nil {
		return
	}
	if event.Type == "error" || event.Type == "response.failed" {
		b.row.Failures = 1
	}
	for _, e := range []*usageEnvelope{&event.usageEnvelope, event.Message, event.Response} {
		if e == nil {
			continue
		}
		if e.Status == "failed" || e.Error != nil {
			b.row.Failures = 1
		}
		if validUsageModel(e.Model) {
			b.row.Model = e.Model
		}
		u := e.Usage
		for _, v := range []*uint32{u.Prompt, u.Input} {
			if v != nil {
				b.row.Reported = 1
				b.row.Input = max(b.row.Input, uint64(*v))
			}
		}
		for _, v := range []*uint32{u.Completion, u.Output} {
			if v != nil {
				b.row.Reported = 1
				b.row.Output = max(b.row.Output, uint64(*v))
			}
		}
		b.row.Cached = max(b.row.Cached, uint64(max(u.Read, u.Hit, u.PromptDetails.Cached, u.InputDetails.Cached)))
		b.row.CacheWrite = max(b.row.CacheWrite, uint64(u.Write))
	}
}
