package main

import (
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
)

// Reopening the launcher asks the running instance for a fresh, single-use
// ticket. The persistent local control credential never enters the browser.
func control(action string) error {
	secret, err := os.ReadFile(controlFile(configFile()))
	if err != nil || len(secret) != 64 {
		return errors.New("无法找到本用户的 TurboDesk 实例，请检查端口 8787")
	}
	client := http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	req, err := http.NewRequest("POST", "http://"+addr+"/desktop/"+action, nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-Turbo-Control", string(secret))
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if action == "stop" && resp.StatusCode == 204 {
		return nil
	}
	if action == "open" && resp.StatusCode == 200 {
		data, err := io.ReadAll(io.LimitReader(resp.Body, 65))
		if err == nil && len(data) == 64 {
			return openDesk(string(data))
		}
	}
	return errors.New("本机端口已被占用或 TurboDesk 版本不兼容")
}
func startProcess(exe string, args ...string) bool {
	cmd := exec.Command(exe, args...)
	if cmd.Start() != nil {
		return false
	}
	go func() { _ = cmd.Wait() }()
	return true
}
func openDesk(ticket string) error {
	if len(ticket) != 64 {
		return errors.New("无效的临时窗口凭据")
	}
	for _, c := range ticket {
		if !(c >= 'a' && c <= 'f' || c >= '0' && c <= '9') {
			return errors.New("无效的临时窗口凭据")
		}
	}
	url := "http://" + addr + "/dashboard#launch=" + ticket
	switch runtime.GOOS {
	case "windows":
		for _, env := range []string{"ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"} {
			root := os.Getenv(env)
			if !filepath.IsAbs(root) {
				continue
			}
			for _, browser := range []string{`Microsoft\Edge\Application\msedge.exe`, `Google\Chrome\Application\chrome.exe`} {
				if startProcess(filepath.Join(root, browser), "--app="+url) {
					return nil
				}
			}
		}
		if startProcess(filepath.Join(os.Getenv("SystemRoot"), "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", url) {
			return nil
		}
	case "linux":
		for _, browser := range []string{"google-chrome", "chromium", "chromium-browser", "microsoft-edge"} {
			if startProcess(browser, "--app="+url) {
				return nil
			}
		}
		if startProcess("xdg-open", url) {
			return nil
		}
	}
	return errors.New("无法打开窗口，请检查系统浏览器和桌面环境")
}
func reportError(err error) {
	log.Print(err)
	if runtime.GOOS == "windows" {
		showError(err.Error())
	}
}
