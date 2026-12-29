# TurboDesk · AI Turbo Proxy

TurboDesk 在 macOS、Windows 和 Linux 上提供本地多服务商 AI 工作台。macOS 使用 SwiftUI 原生窗口；Windows 和 Linux 便携版使用系统浏览器承载本地界面。三者均使用同一 Go 网关与接入地址。

## Windows / Linux 便携版 0.3.0

| 平台 | 下载架构 | 启动 |
|---|---|---|
| Windows 10/11 | Intel、AMD 选 `amd64`；Windows on ARM 选 `arm64` | 解压 ZIP 后双击 `TurboDesk.exe` |
| Linux 图形桌面 | `uname -m` 为 `x86_64` 选 `amd64`，`aarch64` 选 `arm64` | 解压 tar.gz，在解压目录执行 `./TurboDesk` |

1. 将程序和脚本解压到当前用户自己的固定目录。无需管理员权限、Go 或 Node.js。请使用新版 Edge、Chrome 或 Chromium；找不到时尝试默认浏览器（Linux 需 `xdg-open`）。这是本地应用窗口或浏览器标签页，不是独立原生渲染器。
2. 从程序启动后，打开服务商管理，选择预设或自定义，保存上游地址。手动访问 `http://127.0.0.1:8787/dashboard` 可以查看监控，但不会自动获得管理权限。启动链接携带一次性凭据，1 分钟失效，不要分享。若服务重启或提示没有管理权限，请再次运行程序。
3. 在模型区域选择节点，输入密钥。可选用独立口令加密保存，刷新后手动解锁。同一浏览器、同一用户配置和站点才可访问保存项。选择模型或输入模型 ID，再展开对话并发送。历史只在当前页面保留，切换密钥或模型会重置对话。请勿把程序控制文件或配置目录上传或共享。
4. 关闭浏览器窗口不会停止网关。`--background` 只启动网关，不自动打开窗口，也不主动脱离父终端；用 `--stop` 停止本用户的实例。再次运行不带参数的程序会尝试打开已有工作台。登录自启为可选项，Windows 双击 `install-autostart.cmd`，Linux 在支持 XDG 的桌面执行 `./install-autostart.sh`；对应的 `uninstall-autostart` 脚本仅移除登录项。移动解压目录前请先取消自启。

Windows 配置在 `%APPDATA%\TurboDesk`，Linux 配置在 `$XDG_CONFIG_HOME/TurboDesk`（默认 `~/.config/TurboDesk`）。服务商元数据与 API Key 分离，应用不向外部客户端自动注入密钥。仅在可信的个人设备上使用；同一系统账户的其他程序也能访问该用户的本地控制文件。

开发者可在项目根目录运行 `python3 scripts/pack-portable.py`，使用 Go 1.23+ 和 Python 3 交叉构建四个便携包到 `build/`。构建不需要 Swift、CGO 或第三方依赖。产物未签名。交叉编译不等同于目标机实测，发布前应在对应桌面验证启动、打开第二窗口、模型目录、停止生成、启停服务商、登录自启和 `--stop`。

## macOS 原生桌面版快速开始

1. 打开 TurboDesk，选择内置 CRS、OhMyToken 或添加自定义服务商，进入「密钥与接入」。密钥明文显示，分享屏幕前请切换页面。点「保存到钥匙串」后下次启动自动读取；不保存也可仅在本次会话中使用。
2. 选择 OpenAI 或 Anthropic，点「查询模型」，在模型库搜索并点击「使用」，也可手动输入模型 ID。服务商的目录可能不区分协议。
3. 输入消息，按 ⌘↩ 发送。发送会按上游规则计费。对话使用 Chat Completions 或 Anthropic Messages，支持流式输出和停止。聊天记录按节点、协议和模型分开，仅保留在当前应用内存；更换该节点密钥或退出即清除相应记录。
4. 「实时监控」展示网关数据和不调用模型的多节点测速。「密钥与接入」可复制外部客户端配置，外部客户端仍需独立提供密钥，不会自动借用桌面钥匙串。

优先使用 127.0.0.1:8787 上的常驻代理。没有常驻服务时应用尝试拉起包内代理，随应用退出。仅信任自己管理的本机网关。桌面和网页的密钥不自动同步。若需清理桌面保存项，先在各节点「删除已存密钥」，再移除应用。

## 添加自定义服务商

在侧栏「服务商」旁点「＋ 添加」，选预设或填写名称与上游地址，保存后再填该服务商的密钥。提供 DeepSeek、OpenAI、Anthropic、Gemini、OpenRouter、通义千问和 Moonshot 预设。查看生成的本地地址，选择相应协议查询目录或手填模型 ID。只配置一种协议时，另一种不会被代理。地址只用于透传，不将一个协议的请求转换成另一个协议。需要改名、启停、调整保活或删除时，选择节点后打开「密钥与接入 → 管理服务商」。

| 协议 | 上游 Base URL 示例 | 外部客户端填写 | 上游实际请求示例 |
|---|---|---|---|
| OpenAI | `https://api.example.com/compatible/v1` | `http://127.0.0.1:8787/{id}/v1` | `/compatible/v1/chat/completions` |
| Anthropic | `https://api.example.com/anthropic` | `http://127.0.0.1:8787/{id}/anthropic` | `/anthropic/v1/messages` |

- `{id}` 由桌面端生成，请复制界面提供的地址。服务商改名不改变地址。要换上游，删除后重新添加，并检查新域名和密钥；不要复用旧标识。删除前请先清理需要移除的网页加密保存项。
- 当前最多 32 个自定义节点。只接收受信任的公网 HTTPS 域名，不支持自定义端口、IP、内网、地址内的凭据、查询串或片段。两种协议共享一份密钥，必须同一主机；不同主机请分开添加。保留服务商文档中的版本路径，不能将密钥粘贴到地址或名称中。
- 各平台将非密钥配置原子写入用户配置目录下的 `TurboDesk/providers.json`（macOS 为 `~/Library/Application Support/TurboDesk/providers.json`）。网关下一次请求时重新加载，停用后不接收新请求，已开始的流仍可完成。配置损坏时只保留内置路由，`GET /providers` 返回 `X-Turbo-Config: invalid`。该接口只读，返回节点标识、名称、协议开关及状态，不公开上游地址或密钥。
- 升级时如已安装旧 LaunchAgent，请先升级后台网关，再打开新版桌面端。常驻网关与桌面内置网关使用同一端口，不能同时监听。

### 从源码构建 macOS 应用

需要 macOS 14+、带 Swift 的 Xcode 命令行工具和 Go 1.23+。在项目目录执行：

```bash
./scripts/build-desktop.sh "$HOME/Applications/TurboDesk.app"
go test -race ./...
node --test webvault_test.mjs
swiftc -swift-version 5 desktop/API.swift desktop/tests/APITests.swift -o /tmp/turbodesk-api-tests && /tmp/turbodesk-api-tests
swiftc -swift-version 5 desktop/{API,Providers,Workspace,Vault}.swift desktop/tests/ProviderTests.swift -o /tmp/turbodesk-provider-tests && /tmp/turbodesk-provider-tests
swiftc desktop/Vault.swift desktop/tests/VaultTests.swift -o /tmp/turbodesk-vault-tests && /tmp/turbodesk-vault-tests
```

应用为当前 Mac 架构构建、本地临时签名，未公证。覆盖构建前请退出旧版，更新后系统可能再次要求授权钥匙串访问。测试使用模拟网络与独立、自动清理的钥匙串测试项。产品设计参考 [Chatbox](https://chatboxai.app/en) 的自带密钥、多模型交互以及 [Cherry Studio](https://www.cherryai.com.cn/) 的桌面工作台定位，基于本项目独立实现。

## AI Turbo Proxy 网关

本地 OpenAI 与 Anthropic 兼容网关。它维护 HTTPS 连接池和 HTTP/2 复用，并对 SSE/流式响应使用即时 flush。

## 启动

```bash
# 从仓库根目录运行（未安装常驻服务时）
go run .
```

默认监听 `127.0.0.1:8787`。两个上游入口分别是：

```text
http://127.0.0.1:8787/crs/v1
http://127.0.0.1:8787/ohmytoken/v1
```

客户端仍使用对应服务商自己的 API Key；代理不会保存、生成或打印密钥：

- `crs` 入口 → `https://crs.0w0ai.com`
- `ohmytoken` 入口 → `https://api.ohmytoken.com/v1`

健康检查：

```bash
curl http://127.0.0.1:8787/healthz
```

## 后台常驻与监控

macOS 可安装为登录后自动启动、关闭终端仍继续运行的 LaunchAgent：

```bash
./scripts/install-launchd.sh
```

卸载：`./scripts/uninstall-launchd.sh`。日志位于 `~/Library/Logs/ai-turbo-proxy.log`。

- `http://127.0.0.1:8787/dashboard`：本地可视化请求、首个文本延迟、输出 token 与速度。
- `http://127.0.0.1:8787/metrics`：JSON 指标接口。
- `POST /probe`：比较共享连接池的 warm HEAD 与独立冷直连 HEAD；不会发送真实模型请求，不会产生模型计费。

代理每 30 秒对开启保活的节点执行匿名 HEAD。手动测速覆盖全部已启用的节点。面板中的首个文本延迟只在 SSE 中识别到非空文本后记录；没有可识别的终端 `completion_tokens` 或 `output_tokens` 时不虚构 token 速度。

## 查询模型 ID

打开 [查询模型 ID](http://127.0.0.1:8787/dashboard#models)，按节点输入密钥，点「查询模型」。密钥明文显示，默认仅保留在当前页面，查询不会使用其他客户端的凭据，也不会发送推理请求。

可选「加密保存」：设置至少 12 个字符的独立口令。浏览器使用 Web Crypto 加密后将密文、盐和随机 IV 保存在当前站点的 localStorage。刷新后需手动解锁；清空输入不会删除密文，删除保存项请点「删除」。忘记口令无法恢复；清除站点数据也会移除记录。桌面端使用系统钥匙串，不需要此口令。

- OpenAI 入口：`GET /{节点}/v1/models`，使用 Bearer 验证。
- Claude Code 入口：`GET /{节点}/anthropic/v1/models`，使用 `x-api-key` 和 `anthropic-version`。支持 `has_more` 和 `last_id` 分页，最多读取 20 页。

内置服务商的两种入口转发到同一节点的 `/v1/models`；自定义节点按配置分别拼接目录路径。有些上游会返回相同的混合目录。列出 ID 不代表模型支持该协议或账户有推理权限。401 请检查密钥与节点；目录不可用不等于模型不可用。

## Claude Code（Anthropic Messages 协议）

在当前终端配置对应服务商的 `ANTHROPIC_API_KEY` 或 `ANTHROPIC_AUTH_TOKEN` 后，选择匹配的命令运行。切换节点时请同时更换密钥。

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:8787/crs/anthropic claude
# 或使用 OhMyToken 凭据运行：
ANTHROPIC_BASE_URL=http://127.0.0.1:8787/ohmytoken/anthropic claude
```

这里不要加 `/v1`。Claude Code 会自行拼接 `/v1/messages`，代理将请求转发到所选节点的 `/v1/messages`。原有 OpenAI 入口保持不变。请确认账户和模型支持 Anthropic Messages，代理不做协议转换。

## 设计取舍

- 不做跨上游自动故障切换：同一个请求不能在未知是否已计费的情况下重复发送。
- 代理只绑定本机回环地址；请求必须带客户端自己的 `Authorization` 或 `X-Api-Key`。
- 不记录请求体、响应体或密钥。
- 连接池会复用 TLS/HTTP2 连接；启动时后台预热两个域名。
- 收到 Ctrl-C 后会优雅停机，最多等待 15 秒让正在进行的流式响应完成。
- 不会改变请求的模型、内容或流式参数。

客户端配置示例：

```text
Base URL: http://127.0.0.1:8787/crs/v1
API Key: 你的 crs 密钥
```

或：

```text
Base URL: http://127.0.0.1:8787/ohmytoken/v1
API Key: 你的美国节点密钥
```

请勿将密钥写入 shell 历史、配置文件或代码仓库。若发生泄漏，请在对应服务商撤销并重新生成密钥。
