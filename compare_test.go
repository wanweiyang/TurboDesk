package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestRaceRoutes(t *testing.T) {
	for _, tc := range []struct {
		name   string
		times  [3][3]float64
		winner string
	}{
		{"outlier", [3][3]float64{{270, 260, 235}, {99, 1500, 111}, {130, 140, 150}}, "http"},
		{"stability", [3][3]float64{{30, 31, 0}, {0, 0, 0}, {60, 61, 62}}, "socks5"},
		{"tie", [3][3]float64{{20, 21, 22}, {21, 20, 22}, {0, 0, 5}}, "direct"},
		{"unavailable", [3][3]float64{{20, 0, 0}, {0, 21, 0}, {0, 0, 5}}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var count [3]int
			result := raceRoutes(func(mode string) probeResult {
				i := map[string]int{"direct": 0, "http": 1, "socks5": 2}[mode]
				n := count[i]
				count[i]++
				ms := tc.times[i][n]
				if ms == 0 {
					return probeResult{Status: 503, WarmMS: 1}
				}
				return probeResult{Status: 405, WarmMS: ms}
			})
			if count != [3]int{3, 3, 3} || result.Fastest != tc.winner {
				t.Fatalf("%v %v", count, result)
			}
		})
	}
}

func TestCompareRejectsUnknownTargets(t *testing.T) {
	isolatedConfig(t)
	for _, data := range []string{`{"id":"unknown","host":"localhost","port":12451,"version":"` + versionOf([]byte("[]")) + `"}`, `{"url":"https://arbitrary.example"}`, `{"id":"crs","version":"stale"}`} {
		var out bytes.Buffer
		if err := compareRoutes(strings.NewReader(data), &out); err != nil || !strings.Contains(out.String(), `"error"`) {
			t.Fatal(out.String(), err)
		}
	}
}
