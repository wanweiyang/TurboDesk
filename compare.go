package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

type comparisonInput struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	Host    string `json:"host"`
	Port    int    `json:"port"`
}
type comparisonRow struct {
	Mode    string  `json:"mode"`
	Success int     `json:"success"`
	MS      float64 `json:"ms"`
	Status  int     `json:"status"`
}
type comparison struct {
	Results []comparisonRow `json:"results"`
	Fastest string          `json:"fastest"`
}

// Use independent cold connections for all paths. Reusing the active pool only
// on one path would bias the result. Never send a model request or API key.
func raceRoutes(sample func(string) probeResult) comparison {
	result := comparison{Results: []comparisonRow{{Mode: "direct"}, {Mode: "http"}, {Mode: "socks5"}}}
	var wg sync.WaitGroup
	for i := range result.Results {
		wg.Add(1)
		go func(row *comparisonRow) {
			defer wg.Done()
			var times []float64
			for n := 0; n < 3; n++ {
				s := sample(row.Mode)
				// Some API roots require authentication or don't implement HEAD.
				if s.Error == "" && s.WarmMS > 0 && ((s.Status >= 200 && s.Status < 400) || s.Status == 401 || s.Status == 404 || s.Status == 405) {
					times = append(times, s.WarmMS)
					row.Status = s.Status
				} else if row.Status == 0 {
					row.Status = s.Status
				}
			}
			row.Success = len(times)
			if len(times) >= 2 {
				sort.Float64s(times)
				row.MS = (times[(len(times)-1)/2] + times[len(times)/2]) / 2
			}
		}(&result.Results[i])
	}
	wg.Wait()
	var best comparisonRow
	for _, row := range result.Results {
		if row.Success >= 2 && (row.Success > best.Success || row.Success == best.Success && row.MS < best.MS) {
			best = row
		}
	}
	result.Fastest = best.Mode
	return result
}

func compareRoutes(in io.Reader, out io.Writer) error {
	enc := json.NewEncoder(out)
	fail := func(msg string) error { return enc.Encode(map[string]string{"error": msg}) }
	var input comparisonInput
	dec := json.NewDecoder(io.LimitReader(in, 16384))
	dec.DisallowUnknownFields()
	if dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF {
		return fail("测速参数错误")
	}
	state, err := manage(strings.NewReader("null"))
	if err != nil || input.Version != state.Version {
		return fail("配置已变化，请重新读取")
	}
	var node provider
	for _, p := range state.Providers {
		if p.ID == input.ID && p.Enabled {
			node = p
			break
		}
	}
	if node.ID == "" {
		return fail("服务商不存在或已停用")
	}
	raw := node.OpenAI
	if raw == "" {
		raw = node.Anthropic
	}
	u, err := endpoint(raw)
	if err != nil {
		return fail("服务商地址错误")
	}
	proxy, err := normalizeProxy(&proxySetting{Mode: "http", Host: input.Host, Port: input.Port})
	if err != nil || proxy.Port == 8787 {
		return fail("代理地址或端口无效，不能使用本机网关端口")
	}
	// Never send stored credentials to an alternate address or protocol.
	var password string
	if node.Proxy != nil && node.Proxy.Username != "" {
		if proxy.Host != node.Proxy.Host || proxy.Port != node.Proxy.Port {
			return fail("请在编辑服务商中修改认证代理地址")
		}
		path, err := configFile()
		if err != nil {
			return fail("无法读取配置")
		}
		secrets, err := loadProxySecrets(path)
		if err != nil {
			return fail("无法读取代理凭据")
		}
		password = secrets[node.ID]
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	result := raceRoutes(func(mode string) probeResult {
		var tr *http.Transport
		if mode == "direct" {
			tr = providerTransport()
		} else {
			candidate := *proxy
			candidate.Mode = mode
			secret := ""
			if node.Proxy != nil && node.Proxy.Mode == mode {
				candidate.Username = node.Proxy.Username
				secret = password
			}
			pair, err := defaultProxyTransportBuilder(&candidate, secret)
			if err != nil {
				return probeResult{Error: "代理配置错误"}
			}
			tr = pair.warm.(*http.Transport)
		}
		defer tr.CloseIdleConnections()
		return head(ctx, tr, u.Host)
	})
	return enc.Encode(result)
}
