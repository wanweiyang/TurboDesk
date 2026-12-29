package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
	"unicode"
)

const (
	discoveryInputLimit = 16 << 10
	discoveryBodyLimit  = 4 << 20
	discoveryPages      = 20
	discoveryIDLimit    = 20000
)

type discoveryRequest struct {
	OpenAI        string        `json:"openai"`
	Anthropic     string        `json:"anthropic"`
	Wire          string        `json:"wire"`
	Key           string        `json:"key"`
	Proxy         *proxySetting `json:"proxy,omitempty"`
	ProxyPassword string        `json:"proxyPassword,omitempty"`
}

// --discover uses only the draft from stdin, never the registry or saved secrets.
func discoverModels(in io.Reader, out io.Writer) error {
	return discoverWith(in, out, discoveryTransport)
}

func discoveryTransport(proxy *proxySetting, password string) (http.RoundTripper, error) {
	if proxy == nil {
		return providerTransport(), nil
	}
	pair, err := defaultProxyTransportBuilder(proxy, password)
	return pair.warm, err
}

func discoverWith(in io.Reader, out io.Writer, transport func(*proxySetting, string) (http.RoundTripper, error)) error {
	enc := json.NewEncoder(out)
	fail := func(message string) error { return enc.Encode(map[string]string{"error": message}) }
	raw, err := io.ReadAll(io.LimitReader(in, discoveryInputLimit+1))
	var draft discoveryRequest
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err != nil || len(raw) > discoveryInputLimit || dec.Decode(&draft) != nil || dec.Decode(new(any)) != io.EOF {
		return fail("请求格式无效")
	}
	if draft.Key == "" || strings.IndexFunc(draft.Key, func(r rune) bool { return r < '!' || r > '~' }) >= 0 {
		return fail("请检查 API Key")
	}
	// Validate both endpoints together, just as saving a new provider would.
	data, err := json.Marshal([]provider{{
		ID: "draft", Name: "draft", Proxy: draft.Proxy,
		OpenAI:    normalizedURL(draft.OpenAI, false),
		Anthropic: normalizedURL(draft.Anthropic, true),
	}})
	items, parseErr := parseProviders(data)
	if err != nil || parseErr != nil {
		return fail("请检查服务商地址和代理设置")
	}
	p := items[0]
	var target string
	switch {
	case draft.Wire == "openai" && p.OpenAI != "":
		target = p.OpenAI + "/models"
	case draft.Wire == "anthropic" && p.Anthropic != "":
		target = strings.TrimSuffix(p.Anthropic, "/v1") + "/v1/models"
	default:
		return fail("请检查协议与服务商地址")
	}
	if !validProxyPassword(draft.ProxyPassword) || draft.ProxyPassword != "" && (p.Proxy == nil || p.Proxy.Username == "") {
		return fail("请检查代理凭据")
	}
	tr, err := transport(p.Proxy, draft.ProxyPassword)
	if err != nil || tr == nil {
		return fail("代理初始化失败")
	}
	client := &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	ids, err := draft.list(ctx, client, target)
	if err != nil {
		return fail(err.Error())
	}
	return enc.Encode(map[string][]string{"ids": ids})
}

// Only fixed messages and numeric status codes cross the IPC boundary. Never
// return a transport error, redirect location, response body or supplied cursor.
func (d discoveryRequest) page(ctx context.Context, client *http.Client, target, cursor string, remaining int) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, errors.New("服务商地址无效")
	}
	after := "after"
	req.Header.Set("Accept", "application/json")
	if d.Wire == "anthropic" {
		after = "after_id"
		req.Header.Set("Anthropic-Version", "2023-06-01")
		req.Header.Set("X-Api-Key", d.Key)
	} else {
		req.Header.Set("Authorization", "Bearer "+d.Key)
	}
	if cursor != "" {
		req.URL.RawQuery = url.Values{after: {cursor}}.Encode()
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, errors.New("连接服务商失败或超时")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, fmt.Errorf("获取模型目录失败 · HTTP %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, int64(remaining)+1))
	if err != nil {
		return nil, errors.New("响应中断或超时")
	}
	if len(body) > remaining {
		return nil, errors.New("模型目录过大")
	}
	return body, nil
}

type discoveryPage struct {
	Data    []json.RawMessage `json:"data"`
	Models  []json.RawMessage `json:"models"`
	HasMore bool              `json:"has_more"`
	LastID  string            `json:"last_id"`
}

func (d discoveryRequest) validValue(s string, limit int) bool {
	return len(s) <= limit && strings.TrimSpace(s) != "" && strings.IndexFunc(s, unicode.IsControl) < 0 &&
		!strings.Contains(s, d.Key) && (d.ProxyPassword == "" || !strings.Contains(s, d.ProxyPassword))
}

func (d discoveryRequest) list(ctx context.Context, client *http.Client, target string) ([]string, error) {
	ids := make([]string, 0)
	seen, cursors := map[string]bool{}, map[string]bool{}
	remaining, cursor := discoveryBodyLimit, ""
	for i := 0; i < discoveryPages; i++ {
		body, err := d.page(ctx, client, target, cursor, remaining)
		if err != nil {
			return nil, err
		}
		remaining -= len(body)
		var page discoveryPage
		body = bytes.TrimSpace(body)
		if len(body) > 0 && body[0] == '[' {
			err = json.Unmarshal(body, &page.Data)
		} else {
			err = json.Unmarshal(body, &page)
		}
		if page.Data == nil {
			page.Data = page.Models
		}
		if err != nil || page.Data == nil {
			return nil, errors.New("无标准目录，可手动输入模型 ID")
		}
		for _, raw := range page.Data {
			var item struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			}
			if raw[0] == '"' {
				err = json.Unmarshal(raw, &item.ID)
			} else {
				err = json.Unmarshal(raw, &item)
				if item.ID == "" {
					item.ID = item.Name
				}
			}
			if err != nil || !d.validValue(item.ID, 1024) {
				return nil, errors.New("模型 ID 异常")
			}
			if !seen[item.ID] {
				if len(ids) >= discoveryIDLimit {
					return nil, errors.New("模型数量过多")
				}
				seen[item.ID] = true
				ids = append(ids, item.ID)
			}
		}
		if !page.HasMore {
			sort.Strings(ids)
			return ids, nil
		}
		cursor = page.LastID
		if !d.validValue(cursor, 2048) || cursors[cursor] {
			return nil, errors.New("无效分页")
		}
		cursors[cursor] = true
	}
	return nil, errors.New("目录超过 20 页")
}
