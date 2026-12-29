# TurboDesk 签名更新源（可选）

默认构建不连接更新服务器。当前没有分发公钥或签名更新源，应用会明确禁用自动检查和内置升级，仅保留手动打开 `https://github.com/wanweiyang/TurboDesk/releases`（私有仓库，需在浏览器登录并具备权限；不保证已有发布）。该链接只用于人工查看，不是自动下载来源。应用不会读取 GitHub 凭据或执行未经校验的下载。首次启用签名更新需先手动安装带有可信公钥和更新源的构建。

## 发布者配置

1. 在 **构建客户端之前** 设置环境变量 `TURBODESK_UPDATE_BASE_URL`（以 `/` 结尾的固定 HTTPS 目录，不含凭据、查询或片段）和 `TURBODESK_UPDATE_PUBLIC_KEY`（可信发布者的 32 字节 Ed25519 原始公钥，标准带填充 Base64）。它们会编译进应用；不是运行时设置，不能填入令牌或私钥。更换信任根须重新分发可信构建。该目录须允许客户端直接 GET、返回 200、无需重定向或额外认证，可位于受控内网。不要把私有仓库发布地址当作该源。
2. 选择最终分发包，先完成平台要求的签名、公证等流程。按 `TurboDesk-X.Y.Z-系统-架构.扩展名` 命名，系统与扩展名对应 `macos` → `dmg`、`windows` → `exe`（NSIS）、`linux` → `deb`；架构为 `aarch64` 或 `x86_64`。仅稳定版，大小 1 字节至 512 MiB。发布者需确保文件名与实际包内容、版本、平台一致。
3. 用 Node 22 生成待签名字节。以下为示例，命令仅操作本地文件，不创建密钥、不自动签名或上传：

   ```sh
   pkg=TurboDesk-1.4.0-macos-aarch64.dmg
   node scripts/release/manifest.mjs "$pkg" > payload.bin
   # 使用发布者现有的离线签名服务，以 Ed25519 对 payload.bin 的原始内容签名，返回 64 字节原始 signature.bin。
   node scripts/release/manifest.mjs "$pkg" signature.bin > macos-aarch64.json
   ```

   第二条 Node 命令重新计算清单，用上述公钥验签，失败时退出非零；仅发布成功生成的非空文件。清单是 `{payload, signature}`，两个字段均为标准 Base64。解码后的 payload 为 UTF-8 JSON，字段仅含 `product`（固定 `TurboDesk`）、`target`（如 `macos-aarch64`）、`version`、`size`、`sha256`（小写十六进制）。不允许下载地址或执行参数。
4. 将版本化安装包放在更新源目录，最后原子替换同目录的 `系统-架构.json`，每个平台单独发布。不要重复使用版本号。发布流程不应覆盖正在提供服务的清单，直至对应安装包就绪。

## 客户端行为与边界

用户主动开启后，立即、每次启动及运行中每隔 24 小时仅检查清单；也可手动检查。点击下载并确认后，客户端重新验签并核对已批准的版本和摘要，拒绝降级、同版、平台不符、重定向或清单变更。下载到独立应用缓存子目录，核对落盘文件长度与签名清单内的 SHA-256 后才请求系统打开。macOS 手动拖放替换，Windows 按安装向导操作，Linux 需要 `xdg-open` 和可处理 `.deb` 的安装器；必要时自行退出正在运行的应用。请求打开不代表系统已完成安装，不会静默替换、退出、自动提权或自动重启。成功交接的安装包保留在应用缓存中，安装完成后可手动清理 `update-*` 对应子目录。

离线测试：`node --test tests/update.test.mjs`；在项目原有 Rust 测试条件下运行 `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml update::`。测试仅涉及模拟 IPC、临时文件及公开验签向量，不访问在线源或启动安装器。
