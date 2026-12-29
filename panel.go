package main

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

//go:embed dashboard.html
var dashboardHTML string

type panelMetric struct {
	Requests uint64  `json:"requests"`
	Samples  uint64  `json:"samples"`
	TTFT     float64 `json:"ttft_ms"`
	Tokens   uint64  `json:"tokens"`
	Rate     float64 `json:"tokens_per_second"`
}

var panelState = struct {
	sync.Mutex
	data map[string]panelMetric
}{data: map[string]panelMetric{}}

func observe(name string, start time.Time, res *http.Response) {
	panelState.Lock()
	m := panelState.data[name]
	m.Requests++
	panelState.data[name] = m
	panelState.Unlock()
	if res.StatusCode == 200 && strings.HasPrefix(strings.ToLower(res.Header.Get("Content-Type")), "text/event-stream") && res.Header.Get("Content-Encoding") == "" {
		res.Body = &panelBody{ReadCloser: res.Body, name: name, start: start}
	}
}

type panelBody struct {
	io.ReadCloser
	name         string
	start, first time.Time
	line         []byte
	skip, done   bool
	tokens       uint64
}

func (b *panelBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	for data := p[:n]; len(data) > 0; {
		part, rest, ok := bytes.Cut(data, []byte{'\n'})
		data = rest
		if len(b.line)+len(part) > 65536 {
			b.skip = true
		}
		if !b.skip {
			b.line = append(b.line, part...)
		}
		if ok {
			if !b.skip {
				b.event()
			}
			b.line = b.line[:0]
			b.skip = false
		}
	}
	if err == io.EOF && !b.done {
		b.done = true
		if !b.skip && len(b.line) > 0 {
			b.event()
		}
		if !b.first.IsZero() {
			panelState.Lock()
			defer panelState.Unlock()
			m := panelState.data[b.name]
			m.Samples++
			m.TTFT = float64(b.first.Sub(b.start)) / 1e6
			m.Tokens = b.tokens
			m.Rate = 0
			if elapsed := time.Since(b.first).Seconds(); elapsed > 0 && b.tokens > 1 {
				m.Rate = float64(b.tokens-1) / elapsed
			}
			panelState.data[b.name] = m
		}
	}
	return n, err
}

type usage struct {
	Completion uint64 `json:"completion_tokens"`
	Output     uint64 `json:"output_tokens"`
}

func (b *panelBody) event() {
	payload, ok := bytes.CutPrefix(b.line, []byte("data:"))
	if !ok {
		return
	}
	var e struct {
		Type     string
		Choices  []struct{ Delta struct{ Content string } }
		Delta    json.RawMessage
		Usage    usage
		Response struct{ Usage usage }
	}
	if json.Unmarshal(payload, &e) != nil {
		return
	}
	for _, u := range []usage{e.Usage, e.Response.Usage} {
		if t := max(u.Output, u.Completion); t > 0 {
			b.tokens = t
		}
	}
	if !b.first.IsZero() {
		return
	}
	text := ""
	switch e.Type {
	case "response.output_text.delta":
		json.Unmarshal(e.Delta, &text)
	case "content_block_delta":
		var d struct{ Text string }
		json.Unmarshal(e.Delta, &d)
		text = d.Text
	default:
		for _, c := range e.Choices {
			if c.Delta.Content != "" {
				text = c.Delta.Content
				break
			}
		}
	}
	if text != "" {
		b.first = time.Now()
	}
}
func registerPanel(mux *http.ServeMux) {
	mux.HandleFunc("GET /session.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		io.WriteString(w, sessionScript)
	})
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
		panelState.Lock()
		out := map[string]panelMetric{}
		for k, v := range panelState.data {
			out[k] = v
		}
		panelState.Unlock()
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"routes": out, "probes": probeSnapshot()})
	})
	mux.HandleFunc("GET /dashboard", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		io.WriteString(w, dashboardHTML)
	})
}
