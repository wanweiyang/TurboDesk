package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func writePrivate(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".turbodesk-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

type editProvider struct {
	Action    string `json:"action"`
	Version   string `json:"version"`
	ID        string `json:"id"`
	Name      string `json:"name"`
	OpenAI    string `json:"openai"`
	Anthropic string `json:"anthropic"`
	Enabled   *bool  `json:"enabled"`
	Keepalive *bool  `json:"keepalive"`
}

func normalizedURL(raw string, anthropic bool) string {
	base := strings.TrimSuffix(strings.TrimSpace(raw), "/")
	if anthropic {
		return strings.TrimSuffix(strings.TrimSuffix(base, "/v1/messages"), "/v1")
	}
	return strings.TrimSuffix(base, "/chat/completions")
}

func (op editProvider) apply(items []provider) ([]provider, error) {
	var item provider
	index := -1
	if op.Action == "add" {
		if len(items) >= 32 || op.ID != "" {
			return nil, invalidConfig
		}
		var id [10]byte
		if _, err := rand.Read(id[:]); err != nil {
			return nil, err
		}
		item = provider{ID: "api-" + hex.EncodeToString(id[:]), OpenAI: normalizedURL(op.OpenAI, false), Anthropic: normalizedURL(op.Anthropic, true), Enabled: true, Keepalive: true}
	} else {
		for i, p := range items {
			if p.ID == op.ID {
				index = i
				item = p
				break
			}
		}
		if index < 0 {
			return nil, invalidConfig
		}
		if op.Action == "delete" {
			return append(items[:index], items[index+1:]...), nil
		}
		if op.Action != "update" || op.OpenAI != "" && op.OpenAI != item.OpenAI || op.Anthropic != "" && op.Anthropic != item.Anthropic {
			return nil, invalidConfig
		}
	}
	if op.Name != "" {
		item.Name = strings.TrimSpace(op.Name)
	}
	if op.Enabled != nil {
		item.Enabled = *op.Enabled
	}
	if op.Keepalive != nil {
		item.Keepalive = *op.Keepalive
	}
	if index < 0 {
		return append(items, item), nil
	}
	items[index] = item
	return items, nil
}

func versionOf(data []byte) string { d := sha256.Sum256(data); return hex.EncodeToString(d[:]) }

type snapshot struct {
	Version   string     `json:"version"`
	Providers []provider `json:"providers"`
}

// --settings is a one-shot IPC command. The desktop host serializes calls,
// writes null to read or an edit object to mutate, then closes its input pipe.
func settings(in io.Reader, out io.Writer) error {
	state, err := manage(in)
	if err != nil {
		return json.NewEncoder(out).Encode(map[string]string{"error": err.Error()})
	}
	return json.NewEncoder(out).Encode(state)
}

func manage(in io.Reader) (*snapshot, error) {
	const limit = 16384
	raw, err := io.ReadAll(io.LimitReader(in, limit+1))
	var op *editProvider
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err != nil || len(raw) > limit || d.Decode(&op) != nil || d.Decode(new(any)) != io.EOF {
		return nil, errors.New("请求格式无效")
	}
	path, err := configFile()
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	data := []byte("[]")
	if err == nil && info.Mode().IsRegular() && info.Size() <= 256*1024 {
		data, err = os.ReadFile(path)
	} else if errors.Is(err, os.ErrNotExist) {
		err = nil
	} else {
		err = invalidConfig
	}
	items, parseErr := parseProviders(data)
	if err != nil || parseErr != nil {
		return nil, errors.New("服务商配置不可读取，请检查 providers.json")
	}
	if op != nil {
		if op.Version != versionOf(data) {
			return nil, errors.New("配置已变化，请刷新后重试")
		}
		if items, err = op.apply(items); err == nil {
			data, err = json.MarshalIndent(items, "", "  ")
			if err == nil {
				items, err = parseProviders(data)
			}
		}
		if err != nil {
			return nil, errors.New("请检查名称和 HTTPS 地址。只允许同一公网域名，不含端口、凭据、参数或片段，最多 32 个节点。")
		}
		if err = writePrivate(path, data); err != nil {
			return nil, errors.New("配置写入失败")
		}
	}
	return &snapshot{Version: versionOf(data), Providers: items}, nil
}
