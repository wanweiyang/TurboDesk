# TurboDesk 0.6.0 · 多服务商 AI 桌面工作台

macOS、Windows、Linux 共用 Tauri 2 桌面宿主和内置界面。应用不打开外部浏览器，不启动前端 HTTP 服务。`127.0.0.1:8787` 仅用于本机 API 客户端与网关诊断，不再提供 `/dashboard`、`/desktop` 或网页设置接口。

## 使用

1. 新安装默认没有服务商，也不访问任何上游。点「＋ 添加」，可选 CRS、OhMyToken、DeepSeek、OpenAI、Anthropic、Gemini、OpenRouter、通义千问、Moonshot 预设或自定义。预设只填充表单；保存后才注册路由。同一预设可以添加多次，分别保存密钥。请在输入密钥前核对当前节点和域名。
2. 在「服务商与密钥」填写密钥。默认明文显示，分享屏幕前请隐藏。可选用独立的至少 12 字符口令加密保存；重启后需解锁。密文隔离存储于本应用的 WebView 本地存储中，使用 Web Crypto，不支持时不降级为明文。忘记口令或删除应用数据可能导致密钥无法恢复。
3. 打开「模型中心」，选协议，查询、搜索或手动输入模型 ID。获取目录不调用推理；目录不代表该模型在特定协议下一定可用。选择模型后，在对话中用 ⌘/Ctrl + Enter 发送。多轮历史按节点、协议和模型分开，仅保存在内存中。发送按上游规则计费；停止生成不代表撤销计费。
4. 「代理中心」查看各节点的入口、上游请求地址、保活、出站代理与最近连接复用情况。点击「单节点测速」只探测该节点，点击「管理」可修改启用、保活及出站代理设置。「监控」可测所有启用的节点，并查看最近有效 SSE 的首文本延迟、用量和估算速度。每 30 秒为开启保活的节点发起匿名 HEAD。手动测速比较连接池与独立冷连接，不能当成模型推理提速。
5. 「设置」控制登录自启、清空临时数据、退出。关窗隐藏至系统托盘；再次启动会唤起已有窗口。Linux 桌面需支持 AppIndicator 才能显示托盘。完全退出会关闭本实例拉起的子进程，不影响独立运行的网关。

## 升级

- 请先停用旧版 Windows/Linux 浏览器便携版自启并退出旧进程。0.4 不再使用旧网页中的加密存储；保存密钥前请准备好原始凭据。不会自动提取或删除旧浏览器数据。
- 原 macOS 版可在对应节点点击「从旧版钥匙串导入」，按系统提示授权。成功后需要在新应用中加密保存；导入不会删除原记录。
- 如此前安装了独立 Mac LaunchAgent，需要先更新该服务（在源码根目录运行 `./scripts/install-launchd.sh`），或退出旧代理后改用内置网关。旧服务占用 8787 时，新客户端会拒绝不匹配的网关版本。
- 服务商配置沿用原系统配置目录下的 `TurboDesk/providers.json`。macOS 为 `~/Library/Application Support`，Windows 为 `%APPDATA%`，Linux 为 `$XDG_CONFIG_HOME` 或 `~/.config`。配置不含 API Key。版本冲突时重新读取再编辑。

## HTTP / SOCKS5 出站代理

每个服务商可独立选择出站网络路径，默认「直连」，不影响其他服务商：

| 模式 | 用途 | 说明 |
| --- | --- | --- |
| 直连 | 不使用出站代理 | 保持原有公网地址校验和直连行为 |
| HTTP | 本地或远程 HTTP 代理 | 通过 `CONNECT` 隧道访问 HTTPS 上游；可选用户名密码 Basic 认证 |
| SOCKS5 | 本地或远程 SOCKS5 代理 | 仅支持 TCP `CONNECT`，域名交给代理解析；可选用户名密码认证 |

在桌面端「服务商与密钥 → 编辑服务商」选择「出站代理」，填写代理地址、端口和可选认证信息后保存。模型目录、对话、后台保活和单节点测速都会使用该服务商配置的出站代理；代理中心会显示当前出站模式和测试结果。修改代理设置后会清空该服务商的本地会话缓存，下次请求使用新线路。保存后可在代理中心点击「单节点测速」验证代理链路。

代理密码不写入 `providers.json`，单独保存在同目录的 `proxy-secrets.json`（权限 0600）。它不会通过 `/providers`、`/metrics` 或日志返回；界面只显示是否已保存密码。删除服务商、切换为直连或勾选「清除已保存的代理密码」会删除对应密码。代理地址可填 `127.0.0.1`、`localhost` 或局域网主机（例如本机 Clash 的 HTTP/SOCKS5 端口），但仍只用于 TurboDesk 的显式上游请求，不接管系统网络。应仅配置可信代理；上游 HTTPS 证书仍由 Go 客户端验证。

- 0.4.1 不会自动创建旧版的两个固定节点。若要保留旧客户端地址，升级前可在配置中将对应服务商作为普通记录保留，沿用 `crs` 或 `ohmytoken` 的 ID 和原域名。没有记录的旧路径返回 404。界面新建的节点始终分配独立 ID，删除后重建需重新复制地址。

## 本机 API 和反向代理

在「服务商与密钥 → 接入其他客户端」复制地址。`{id}` 是已启用的服务商标识，不是模型 ID。网关按路径查找已保存的 HTTPS 上游，对请求和响应做必要的头部清理，保留模型、请求体、查询参数和流式输出。它不是系统 VPN、全局代理或自动选路器。

| 类型 | 客户端 Base URL | 请求如何转发 |
| --- | --- | --- |
| OpenAI | `http://127.0.0.1:8787/{id}/v1` | `/chat/completions` 追加至配置的 OpenAI Base URL |
| Claude Code | `http://127.0.0.1:8787/{id}/anthropic` | `/v1/messages` 追加至配置的 Anthropic Base URL |

停用和删除会移除新请求的入口和后续保活，已开始的请求仍可完成。服务商列表为空或配置无效时没有默认转发目标。关闭保活只停止定期 HEAD；主动测速仍可检查已启用的节点。

外部客户端必须自行提供对应服务商凭据。Claude Code 自行拼接 `/v1/messages`。同一节点仅启用实际配置的协议，不做跨服务商自动重放或协议转换。自定义最多 32 个，仅支持公网 HTTPS 域名且无端口、凭据、查询串及片段。双协议共用密钥，域名必须一致。更换域名需新建节点；改名不影响本地地址。HTTP/SOCKS5 出站代理只影响网关向后的连接，外部客户端连接 `127.0.0.1:8787` 的方式不变。

## 架构和构建

- `ui/` 仅打入桌面应用，不可独立部署。界面通过 Tauri IPC 调用 Rust 的配置、密钥迁移、流式请求、监控、剪贴板和登录项命令。参考 EchoBird 的单实例、托盘和服务商中心机制，使用独立实现。
- `src-tauri/` 管理桌面生命周期。附带 Go 子进程：`--settings` 只通过标准输入输出读取或更新配置，`--sidecar` 随父进程管道关闭退出。`go run .` 单独运行的仅为 API 网关。健康检查 `curl http://127.0.0.1:8787/healthz`。
- 使用 Rust 1.93+、Go 1.23+、Python 3。三端均需安装 [Tauri 平台构建依赖](https://v2.tauri.app/start/prerequisites/)，Windows 需 WebView2 和 MSVC，Linux 需 WebKitGTK 4.1 和 AppIndicator，macOS 目标为 14+。用户运行打包后的程序不需要 Node、Rust 或 Go。

```sh
# 从项目根目录，在目标系统原生构建。Windows 可把 python3 换成 python。
python3 scripts/sidecar.py
cargo install tauri-cli --version '^2' --locked
cargo tauri build

# 或仅在 macOS 生成本地签名的应用，输出到全新的应用目录
./scripts/build-desktop.sh "$HOME/Applications/TurboDesk.app"
```

测试命令（Node 22+ 仅用于界面测试）：

```sh
python3 scripts/sidecar.py
go test ./...
go vet ./...
node --test tests/ui.test.mjs
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

仓库的 `Desktop bundles` 工作流可手动运行三端构建。构建成功并不等于通过真机测试。产物未做商业签名或 Apple 公证。
