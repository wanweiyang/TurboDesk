//! Only manage the default per-user CLI files. Only confirmed managed launches accept a temporary credential.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};
use toml_edit::{value, DocumentMut, Item, Table};

mod grok;
#[cfg(target_os = "macos")]
pub(crate) mod handoff;
mod json_clients;
mod providers;

struct Adapter {
    dir: &'static str,
    file: &'static str,
    credential: &'static str,
    overrides: &'static [&'static str],
}
fn adapter(tool: &str) -> Option<Adapter> {
    let (dir, file, credential, overrides): (_, _, _, &[&str]) = match tool {
        "claude" => (
            ".claude",
            "settings.json",
            "ANTHROPIC_AUTH_TOKEN",
            &[
                "CLAUDE_CONFIG_DIR",
                "ANTHROPIC_BASE_URL",
                "ANTHROPIC_MODEL",
                "ANTHROPIC_API_KEY",
            ],
        ),
        "codex" => (
            ".codex",
            "config.toml",
            "TURBODESK_API_KEY",
            &["CODEX_HOME"],
        ),
        "grok" => (
            ".grok",
            "config.toml",
            "TURBODESK_GROK_API_KEY",
            &["GROK_HOME"],
        ),
        "opencode" | "opencode-desktop" => (
            ".config/opencode",
            "opencode.json",
            "TURBODESK_OPENCODE_API_KEY",
            &[
                "XDG_CONFIG_HOME",
                "OPENCODE_CONFIG",
                "OPENCODE_CONFIG_DIR",
                "OPENCODE_CONFIG_CONTENT",
            ],
        ),
        "mimo-cli" => (
            ".config/mimocode",
            "mimocode.json",
            "TURBODESK_MIMO_API_KEY",
            &["XDG_CONFIG_HOME", "MIMOCODE_CONFIG", "MIMOCODE_CONFIG_DIR"],
        ),
        "qwen" => (
            ".qwen",
            "settings.json",
            "TURBODESK_QWEN_API_KEY",
            &["QWEN_HOME", "OPENAI_BASE_URL", "OPENAI_MODEL"],
        ),
        "pi" => (
            ".pi/agent",
            "models.json",
            "TURBODESK_PI_API_KEY",
            &["PI_CODING_AGENT_DIR"],
        ),
        "openclaw" => (
            ".openclaw",
            "openclaw.json",
            "TURBODESK_OPENCLAW_API_KEY",
            &[
                "OPENCLAW_CONFIG_PATH",
                "OPENCLAW_STATE_DIR",
                "OPENCLAW_HOME",
            ],
        ),
        _ => return None,
    };
    Some(Adapter {
        dir,
        file,
        credential,
        overrides,
    })
}

// Only fixed environment names and validated model IDs reach the launcher.
#[derive(Default)]
struct LaunchPlan {
    args: Vec<String>,
}
impl Adapter {
    fn plan(&self, tool: &str, model: &str) -> Result<LaunchPlan> {
        if (!cfg!(target_os = "macos") || tool == "opencode-desktop")
            && self
                .overrides
                .iter()
                .any(|k| env::var_os(k).is_some_and(|v| !v.is_empty()))
        {
            return Err(format!(
                "检测到环境覆盖，请检查：{}",
                self.overrides.join(", ")
            ));
        }
        let args = match tool {
            "pi" => vec![
                "--provider".into(),
                PROVIDER.into(),
                "--model".into(),
                model.into(),
            ],
            "opencode" => vec!["--model".into(), format!("{PROVIDER}/{model}")],
            _ => vec![],
        };
        Ok(LaunchPlan { args })
    }
}

type Result<T> = std::result::Result<T, String>;
const IO: &str = "无法安全读写配置，请检查权限、符号链接和文件大小。";
const INVALID: &str = "原配置或备份格式不兼容，未修改。请先手动检查。";
const CHANGED: &str = "配置或选项已变更，请重新预览并确认。";
const PROVIDER: &str = "turbodesk";

fn executable(home: &Path, name: &str) -> Option<PathBuf> {
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    dirs.extend([
        home.join(".local/bin"),
        home.join(".npm-global/bin"),
        home.join(".volta/bin"),
    ]);
    #[cfg(unix)]
    dirs.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
    ]);
    #[cfg(windows)]
    if let Some(appdata) = env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join("npm"));
    }
    for dir in dirs.into_iter().filter(|dir| dir.is_absolute()) {
        for suffix in if cfg!(windows) {
            &[".exe", ".cmd"][..]
        } else {
            &[""][..]
        } {
            let path = dir.join(format!("{name}{suffix}"));
            if !path.is_file() {
                continue;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if !path
                    .metadata()
                    .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
                {
                    continue;
                }
            }
            return Some(path);
        }
    }
    None
}

// Never use the IPC tool id as a command, bundle name or path. Desktop entries
// must not fall back to a similarly named CLI (and vice versa).
enum App {
    Desktop(&'static str, &'static str), // product name, Linux executable
    Cli(&'static str),
}

fn app(id: &str) -> Result<App> {
    use App::*;
    Ok(match id {
        "claude-desktop" => Desktop("Claude", "claude-desktop"),
        "chatgpt" => Desktop("ChatGPT", "chatgpt-desktop"),
        "gemini" => Desktop("Gemini", "gemini-desktop"),
        "deepseek-harness" => Desktop("DeepSeek Harness", "deepseek-harness"),
        "grok-build" => Desktop("Grok Build", "grok-build"),
        "hermes" => Desktop("Hermes", "hermes-desktop"),
        "mimo" => Desktop("MiMo", "mimo-desktop"),
        "opencode-desktop" => Desktop("OpenCode", "opencode-desktop"),
        "qoder" => Desktop("Qoder", "qoder"),
        "workbuddy" => Desktop("WorkBuddy", "workbuddy"),
        "workbuddy-ai" => Desktop("WorkBuddy AI", "workbuddy-ai"),
        "grok-bot" => Desktop("Grok Bot", "grok-bot"),
        "claude" => Cli("claude"),
        "grok" => Cli("grok"),
        "mimo-cli" => Cli("mimo"),
        "openclaw" => Cli("openclaw"),
        "opencode" => Cli("opencode"),
        "pi" => Cli("pi"),
        "qwen" => Cli("qwen"),
        "codex" => Cli("codex"),
        _ => return Err("未知工具".into()),
    })
}

fn detect(home: &Path, app: &App) -> Option<PathBuf> {
    let (name, linux) = match app {
        App::Cli(name) => return executable(home, name),
        App::Desktop(name, linux) => (*name, *linux),
    };
    let _ = (name, linux);
    #[cfg(target_os = "macos")]
    return [PathBuf::from("/Applications"), home.join("Applications")]
        .into_iter()
        .map(|dir| dir.join(format!("{name}.app")))
        .find(|bundle| bundle.is_dir() && bundle.join("Contents/Info.plist").is_file());
    #[cfg(windows)]
    return ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(env::var_os)
        .map(PathBuf::from)
        .filter(|root| root.is_absolute())
        .flat_map(|root| [root.join("Programs"), root])
        .map(|dir| dir.join(name).join(format!("{name}.exe")))
        .find(|path| path.is_file());
    #[cfg(not(any(windows, target_os = "macos")))]
    executable(home, linux)
}

fn launch(home: &Path, app: &App, binary: &Path, plan: LaunchPlan) -> Result<Value> {
    if matches!(app, App::Desktop(..)) {
        #[cfg(target_os = "macos")]
        {
            if !Command::new("/usr/bin/open")
                .arg(binary)
                .status()
                .is_ok_and(|s| s.success())
            {
                return Err("无法启动应用，请检查安装与权限。".into());
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut child = Command::new(binary)
                .current_dir(home)
                .spawn()
                .map_err(|_| "无法启动应用，请检查安装与权限。")?;
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
        return Ok(json!({"launched":true}));
    }
    // Use the detected absolute executable, never a second shell PATH lookup.
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("/usr/bin/osascript");
        c.arg("-e")
            .arg(
                r#"on run argv
            set cli to quoted form of (item 1 of argv)
            repeat with i from 2 to (count of argv)
                set cli to cli & " " & quoted form of (item i of argv)
            end repeat
            set launchLine to "cd ~ && " & cli
            tell application "Terminal" to do script launchLine
            tell application "Terminal" to activate
        end run"#,
            )
            .arg(binary)
            .args(&plan.args);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new(
            PathBuf::from(env::var_os("SystemRoot").ok_or(IO)?).join("System32/cmd.exe"),
        );
        c.creation_flags(0x10)
            .env("TURBODESK_CLI_PATH", binary)
            .raw_arg(format!(
                r#"/d /v:off /s /k ""%TURBODESK_CLI_PATH%" {}""#,
                plan.args.join(" ")
            ));
        c
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut cmd = {
        let (terminal, arg) = [
            ("x-terminal-emulator", "-e"),
            ("gnome-terminal", "--"),
            ("konsole", "-e"),
            ("xterm", "-e"),
        ]
        .into_iter()
        .find_map(|(name, arg)| executable(home, name).map(|p| (p, arg)))
        .ok_or("未找到终端，请手动启动 CLI。")?;
        let mut c = Command::new(terminal);
        c.arg(arg).arg(binary).args(&plan.args);
        c
    };
    let mut child = cmd
        .current_dir(home)
        .spawn()
        .map_err(|_| "无法打开终端，请检查权限或手动启动。")?;
    #[cfg(target_os = "macos")]
    if !child.wait().is_ok_and(|s| s.success()) {
        return Err("请允许自动化控制终端，或手动启动 CLI。".into());
    }
    #[cfg(not(target_os = "macos"))]
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(json!({"launched":true}))
}

pub(crate) fn read(path: &Path) -> Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Ok(m) if m.is_file() && m.len() <= 2 * 1024 * 1024 => {
            fs::read_to_string(path).map(Some).map_err(|_| IO.into())
        }
        _ => Err(IO.into()),
    }
}

pub(crate) fn write(path: &Path, content: &str) -> Result<()> {
    if content.len() > 2 * 1024 * 1024 {
        return Err(IO.into());
    }
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.open(&tmp).map_err(|_| IO)?;
    let result = f.write_all(content.as_bytes()).and_then(|_| f.sync_all());
    drop(f);
    result.and_then(|_| fs::rename(&tmp, path)).map_err(|_| {
        let _ = fs::remove_file(tmp);
        IO.to_string()
    })
}

// Snapshot only overwritten scalar fields; copying an entire settings file could duplicate keys.
fn scalar(v: &Value) -> Result<Option<&str>> {
    match v {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s)),
        _ => Err(INVALID.into()),
    }
}
fn claude_config(source: &str, target: &Value, restore: bool) -> Result<(String, Value)> {
    let mut doc: Value = serde_json::from_str(source).map_err(|_| INVALID)?;
    let root = doc.as_object_mut().ok_or(INVALID)?;
    let had_env = root.contains_key("env");
    let env = root
        .entry("env")
        .or_insert(json!({}))
        .as_object_mut()
        .ok_or(INVALID)?;
    if env.keys().any(|k| {
        matches!(
            k.as_str(),
            "ANTHROPIC_API_KEY"
                | "ANTHROPIC_AUTH_TOKEN"
                | "ANTHROPIC_CUSTOM_HEADERS"
                | "CLAUDE_CODE_OAUTH_TOKEN"
        )
    }) || doc.get("apiKeyHelper").is_some()
    {
        return Err("检测到现有 Claude 凭据配置。请先手动移除认证项并改用专用环境变量。".into());
    }
    let before =
        json!({"model":doc["model"],"base":doc["env"]["ANTHROPIC_BASE_URL"],"hadTable":had_env});
    scalar(&before["model"])?;
    if scalar(&before["base"])?.is_some_and(|s| s.contains(['?', '@', '#'])) {
        return Err(INVALID.into());
    }
    for (key, field) in [("base", "ANTHROPIC_BASE_URL"), ("model", "model")] {
        let map = if key == "base" {
            &mut doc["env"]
        } else {
            &mut doc
        };
        if let Some(s) = scalar(&target[key])? {
            map[field] = json!(s);
        } else {
            map.as_object_mut().ok_or(INVALID)?.remove(field);
        }
    }
    if restore && target["hadTable"] == false && doc["env"] == json!({}) {
        doc.as_object_mut().unwrap().remove("env");
    }
    Ok((
        serde_json::to_string_pretty(&doc).map_err(|_| INVALID)? + "\n",
        before,
    ))
}

fn codex_config(
    source: &str,
    target: &Value,
    restore: bool,
    snapshot: Option<&Value>,
    capabilities: &[String],
    notes: &mut Vec<String>,
) -> Result<(String, Value)> {
    let mut doc = source.parse::<DocumentMut>().map_err(|_| INVALID)?;
    let mut before = json!({"hadTable":doc.contains_key("model_providers")});
    // Only claim keys we inserted. This also works when upgrading a backup
    // created before capability support, or adding options on a later apply.
    for (cap, key, setting) in [
        ("context1m", "model_context_window", value(1_000_000_i64)),
        ("webSearch", "web_search", value("live")),
    ] {
        let owned = snapshot.and_then(|s| s.get(key)).is_some();
        let matches = doc.get(key).is_some_and(|item| match key {
            "web_search" => item.as_str() == Some("live"),
            _ => item.as_integer() == Some(1_000_000),
        });
        if restore {
            if owned && matches {
                doc.remove(key);
                notes.push(format!("删除本应用添加的 {key}"));
            } else if owned {
                notes.push(format!("{key} 已由外部修改，保留现状"));
            }
        } else if capabilities.iter().any(|c| c == cap) {
            if doc.contains_key(key) && !matches {
                return Err(format!(
                    "已有不同的 {key}，未覆盖。请取消勾选或手动检查 Codex 配置。"
                ));
            }
            notes.push(format!(
                "{key} = {}{}",
                setting.to_string().trim(),
                if matches { "（已有）" } else { "" }
            ));
            if !matches {
                doc[key] = setting;
                before[key] = Value::Null;
            }
        } else if owned && matches {
            notes.push(format!("保留已写入的 {key}（恢复备份可移除）"));
        }
    }
    for key in ["model", "model_provider"] {
        before[key] = match doc.get(key) {
            None => Value::Null,
            Some(i) => json!(i.as_str().ok_or(INVALID)?),
        };
        if let Some(s) = scalar(&target[key])? {
            doc[key] = value(s);
        } else {
            doc.remove(key);
        }
    }
    if !doc.contains_key("model_providers") {
        doc["model_providers"] = Item::Table(Table::new());
    }
    let providers = doc["model_providers"].as_table_mut().ok_or(INVALID)?;
    if let Some(old) = providers.get(PROVIDER) {
        let t = old.as_table().ok_or(INVALID)?;
        if snapshot.is_none()
            || t.len() != 4
            || [
                ("name", "TurboDesk"),
                ("wire_api", "responses"),
                ("env_key", "TURBODESK_API_KEY"),
            ]
            .iter()
            .any(|(k, v)| t.get(k).and_then(Item::as_str) != Some(*v))
            || !t
                .get("base_url")
                .and_then(Item::as_str)
                .is_some_and(|s| s.starts_with("http://127.0.0.1:8787/"))
        {
            return Err("已有独立或已修改的 turbodesk 提供商，未覆盖。请手动检查。".into());
        }
    }
    if restore {
        providers.remove(PROVIDER);
        if providers.is_empty() && target["hadTable"] == false {
            doc.remove("model_providers");
        }
    } else {
        let mut table = Table::new();
        for (k, v) in [
            ("name", "TurboDesk"),
            ("wire_api", "responses"),
            ("env_key", "TURBODESK_API_KEY"),
            ("base_url", target["base"].as_str().ok_or(INVALID)?),
        ] {
            table[k] = value(v);
        }
        providers[PROVIDER] = Item::Table(table);
    }
    Ok((doc.to_string(), before))
}

#[cfg(test)]
fn manage(
    home: &Path,
    action: &str,
    tool: &str,
    node: &str,
    model: &str,
    confirmation: Option<&str>,
    capabilities: &[String],
) -> Result<Value> {
    manage_request(
        home,
        action,
        tool,
        node,
        model,
        confirmation,
        capabilities,
        None,
    )
}
fn manage_request(
    home: &Path,
    action: &str,
    tool: &str,
    node: &str,
    model: &str,
    confirmation: Option<&str>,
    capabilities: &[String],
    launch_key: Option<&str>,
) -> Result<Value> {
    let app = app(tool)?;
    if cfg!(target_os = "macos")
        && matches!(app, App::Cli(_))
        && action == "applyLaunch"
        && launch_key.is_none()
    {
        return Err("请先在接入中心填写或解锁密钥，或启用智能路由。".into());
    }
    if let Some(key) = launch_key {
        if !cfg!(target_os = "macos")
            || action != "applyLaunch"
            || !matches!(app, App::Cli(_))
            || key.is_empty()
            || key.len() > 8192
            || !key.bytes().all(|b| b.is_ascii_graphic())
            || model.contains(key)
            || (node == "auto" && (key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit())))
        {
            return Err("启动凭据无效，请检查所选节点。".into());
        }
    }
    if action == "launch" {
        return launch(
            home,
            &app,
            &detect(home, &app).ok_or("未检测到应用，请检查安装位置或 PATH。")?,
            LaunchPlan::default(),
        );
    }
    let Some(spec) = adapter(tool) else {
        return if action == "status" {
            Ok(
                json!({"binary":detect(home,&app),"path":null,"backup":false,"configured":false,"adapter":null}),
            )
        } else {
            Err("该应用仅支持检测与启动。".into())
        };
    };
    // Both OpenCode clients use a single provider file and backup.
    let client = tool;
    let tool = if client == "opencode-desktop" {
        "opencode"
    } else {
        client
    };
    let claude = tool == "claude";
    let mut dir = home.to_path_buf();
    for component in spec.dir.split('/') {
        dir.push(component);
        if dir.is_symlink() {
            return Err(IO.into());
        }
    }
    let jsonc = format!("{}c", spec.file);
    let use_jsonc =
        matches!(tool, "opencode" | "mimo-cli") && dir.join(&jsonc).try_exists().map_err(|_| IO)?;
    if use_jsonc
        && (dir.join(spec.file).try_exists().map_err(|_| IO)?
            || dir.join(format!("{}.turbodesk.bak", spec.file)).exists())
    {
        return Err("同时存在 JSONC 和 JSON 配置或旧备份，请核对后再应用。".into());
    }
    let file = if use_jsonc { jsonc.as_str() } else { spec.file };
    let path = dir.join(file);
    let backup = dir.join(format!("{file}.turbodesk.bak"));
    if action == "status" {
        let caps: &[&str] = match tool {
            "claude" => &["context1m"],
            "codex" => &["context1m", "webSearch"],
            _ => &[],
        };
        let metadata = json!({"wire":if claude {"anthropic"}else{"openai"},"credential":spec.credential,"capabilities":caps});
        return Ok(
            json!({"binary":detect(home,&app),"path":path,"backup":backup.is_file(),"configured":path.is_file(),"adapter":metadata,"handoff":cfg!(target_os="macos") && matches!(app,App::Cli(_))}),
        );
    }
    let launching = matches!(action, "previewLaunch" | "applyLaunch");
    let binary = if launching {
        Some(detect(home, &app).ok_or("未检测到应用，请刷新应用列表。")?)
    } else {
        None
    };
    let restore = match action {
        "previewRestore" | "restore" => true,
        "preview" | "apply" | "previewLaunch" | "applyLaunch" => false,
        _ => return Err("未知操作".into()),
    };
    if capabilities.len() > 3
        || capabilities.iter().enumerate().any(|(i, c)| {
            capabilities[..i].contains(c)
                || !matches!(c.as_str(), "image" | "context1m" | "webSearch")
        })
    {
        return Err("未知能力选项。".into());
    }
    let mut notes = Vec::<String>::new();
    let source = read(&path)?;
    let saved = read(&backup)?;
    let snapshot = saved
        .as_deref()
        .map(serde_json::from_str::<Value>)
        .transpose()
        .map_err(|_| INVALID)?;
    if let Some(b) = &snapshot {
        let other = if claude { "base" } else { "model_provider" };
        if b["tool"] != tool
            || !b["hadTable"].is_boolean()
            || !b["existed"].is_boolean()
            || b.get("model").is_none()
            || b.get(other).is_none()
            || ["web_search", "model_context_window"]
                .iter()
                .any(|k| b.get(*k).is_some_and(|v| !v.is_null()))
        {
            return Err(INVALID.into());
        }
        scalar(&b["model"])?;
        scalar(&b[other])?;
    }
    let target = if restore {
        snapshot.clone().ok_or("没有可恢复的备份。")?
    } else {
        if node != "auto" && !crate::client::valid_id(node) {
            return Err("请选择有效节点。".into());
        }
        if node == "auto"
            && (model.len() > 96
                || !model
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphanumeric)
                || !model
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c)))
        {
            return Err("统一路由的模型请填写路由别名。".into());
        }
        if model.is_empty()
            || model.len() > 512
            || (model.len() == 64 && model.bytes().all(|c| c.is_ascii_hexdigit()))
            || !model
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-._/:+@".contains(&c))
            || model.starts_with('-')
            || model.starts_with("sk-")
        {
            return Err("请填写有效模型 ID，不要填写密钥。".into());
        }
        let base = format!(
            "http://127.0.0.1:8787/{node}/{}",
            if claude { "anthropic" } else { "v1" }
        );
        let mut selected = model.to_owned();
        for option in capabilities {
            match option.as_str() {
                "image" => notes.push("Image：由客户端和上游模型决定，不写入开关".into()),
                "webSearch" if claude => {
                    notes.push("Web Search：不修改 Claude 工具权限，需上游支持".into())
                }
                "context1m" if claude => {
                    if matches!(
                        model,
                        "sonnet" | "opus" | "claude-sonnet-4-6" | "claude-opus-4-6"
                    ) {
                        selected.push_str("[1m]");
                    } else {
                        notes.push("1M：不为未确认的模型或路由别名追加 [1m]".into());
                    }
                }
                _ => (),
            }
        }
        if !capabilities.is_empty() {
            notes.push("能力取决于实际模型、服务商与账户，配置不会扩展上游限制".into());
        }
        json!({"base":base,"model":selected,"model_provider":PROVIDER})
    };
    let plan = if launching {
        if (!cfg!(target_os = "macos") || matches!(app, App::Desktop(..)))
            && env::var_os(spec.credential).is_none_or(|s| s.is_empty())
        {
            return Err(format!("请先在启动环境设置 {}", spec.credential));
        }
        Some(spec.plan(client, model)?)
    } else {
        None
    };
    let (text, mut before) = if tool == "grok" {
        grok::config(
            source.as_deref().unwrap_or(""),
            &target,
            restore,
            snapshot.as_ref(),
        )?
    } else if matches!(tool, "pi" | "openclaw") {
        providers::config(
            tool,
            source.as_deref().unwrap_or("{}"),
            &target,
            restore,
            snapshot.as_ref(),
        )?
    } else if matches!(tool, "opencode" | "qwen" | "mimo-cli") {
        json_clients::config(
            tool,
            source.as_deref().unwrap_or("{}"),
            &target,
            restore,
            snapshot.as_ref(),
        )?
    } else if claude {
        claude_config(source.as_deref().unwrap_or("{}"), &target, restore)?
    } else {
        codex_config(
            source.as_deref().unwrap_or(""),
            &target,
            restore,
            snapshot.as_ref(),
            capabilities,
            &mut notes,
        )?
    };
    let digest = format!(
        "{:x}",
        Sha256::digest(
            json!([
                client,
                restore,
                source,
                saved,
                target,
                capabilities,
                path,
                binary,
                text
            ])
            .to_string()
        )
    );
    if matches!(action, "preview" | "previewRestore" | "previewLaunch") {
        let mut changes = if restore {
            "恢复首次接入前的模型、入口及提供商选择；其他设置保留。".into()
        } else if claude {
            format!(
                "env.ANTHROPIC_BASE_URL = {} · model = {}",
                target["base"], target["model"]
            )
        } else if tool != "codex" {
            format!(
                "model = {model} · base_url = {} · 凭据变量 {}",
                target["base"], spec.credential
            )
        } else {
            format!("model = {model} · model_provider = turbodesk · base_url = {} · wire_api = responses · env_key = TURBODESK_API_KEY",target["base"])
        };
        if let Some(bin) = &binary {
            changes.push_str(&format!("\n启动：{}", bin.display()));
        }
        for note in notes {
            changes.push_str(" · ");
            changes.push_str(&note);
        }
        return Ok(json!({"confirmation":digest,"changes":changes,"path":path,"backup":backup}));
    }
    if confirmation != Some(digest.as_str()) || read(&path)? != source || read(&backup)? != saved {
        return Err(CHANGED.into());
    }
    if !dir.exists() {
        fs::create_dir_all(&dir).map_err(|_| IO)?;
    }
    if saved.is_none() {
        before["tool"] = json!(tool);
        before["existed"] = json!(source.is_some());
        write(&backup, &before.to_string())?;
    } else if !restore && tool == "codex" {
        let mut updated = snapshot.ok_or(INVALID)?;
        let mut changed = false;
        for key in ["web_search", "model_context_window"] {
            if before.get(key).is_some() && updated.get(key).is_none() {
                updated[key] = Value::Null;
                changed = true;
            }
        }
        if changed {
            write(&backup, &updated.to_string())?;
        }
    }
    if restore && target["existed"] == false && matches!(text.trim(), "{}" | "") {
        if source.is_some() {
            fs::remove_file(path).map_err(|_| IO)?;
        }
    } else {
        write(&path, &text)?;
    }
    if restore {
        fs::remove_file(backup).map_err(|_| "已恢复，备份未能清除。")?;
    }
    if let (Some(bin), Some(plan)) = (binary, plan) {
        #[cfg(target_os = "macos")]
        let (bin, plan) = if let Some(key) = launch_key {
            let (exe, args) = handoff::serve(&bin, &plan, client, key)?;
            (exe, LaunchPlan { args })
        } else {
            (bin, plan)
        };
        return launch(home, &app, &bin, plan).map_err(|e| format!("配置已应用，可恢复备份。{e}"));
    }
    Ok(json!({"restored":restore}))
}

#[tauri::command]
pub fn tools(
    window: tauri::WebviewWindow,
    launch_key: Option<String>,
    action: String,
    tool: String,
    node: Option<String>,
    model: Option<String>,
    confirmation: Option<String>,
    capabilities: Option<Vec<String>>,
) -> Result<Value> {
    if window.label() != "main" {
        return Err("仅主窗口可管理应用".into());
    }
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "工具配置锁异常")?;
    let home = env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or("找不到用户目录。")?;
    manage_request(
        &home,
        &action,
        &tool,
        node.as_deref().unwrap_or_default(),
        model.as_deref().unwrap_or_default(),
        confirmation.as_deref(),
        capabilities.as_deref().unwrap_or_default(),
        launch_key.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mock_home() -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let dir = env::temp_dir().join(format!(
            "td-tools-{}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn preview_and_restore_both_cli_formats() {
        let home = mock_home();
        for (tool, file, original) in [
            (
                "claude",
                ".claude/settings.json",
                r#"{"env":{"OTHER":"keep"},"model":"old"}"#,
            ),
            (
                "codex",
                ".codex/config.toml",
                "model = 'old'\n[model_providers.alt]\nname = 'keep'\n# unrelated\n",
            ),
        ] {
            let path = home.join(file);
            fs::create_dir(path.parent().unwrap()).unwrap();
            fs::write(&path, original).unwrap();
            let run = |action, model, confirmation: Option<&str>| {
                manage(&home, action, tool, "auto", model, confirmation, &[])
            };
            let preview = run("preview", "one", None).unwrap();
            assert!(!preview.to_string().contains("keep"));
            assert!(run("apply", "one", None).is_err());
            assert!(run("apply", "two", preview["confirmation"].as_str()).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
            for model in ["one", "two"] {
                let p = run("preview", model, None).unwrap();
                run("apply", model, p["confirmation"].as_str()).unwrap();
                let config = fs::read_to_string(&path).unwrap();
                assert!(config.contains("127.0.0.1:8787/auto/") && config.contains("keep"));
                if tool == "codex" {
                    assert!(config.contains("TURBODESK_API_KEY") && config.contains("responses"));
                }
            }
            let backup = Path::new(preview["backup"].as_str().unwrap());
            assert!(!fs::read_to_string(backup).unwrap().contains("keep"));
            let p = run("previewRestore", "", None).unwrap();
            fs::write(
                &path,
                fs::read_to_string(&path).unwrap().replace("keep", "later"),
            )
            .unwrap();
            assert!(run("restore", "", p["confirmation"].as_str()).is_err());
            let p = run("previewRestore", "", None).unwrap();
            run("restore", "", p["confirmation"].as_str()).unwrap();
            let restored = fs::read_to_string(&path).unwrap();
            assert!(
                restored.contains("old")
                    && restored.contains("later")
                    && !restored.contains("turbodesk")
            );
            assert!(!backup.exists());
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn launch_catalog_is_closed_and_manual_settings_are_off_limits() {
        for id in [
            "claude-desktop",
            "chatgpt",
            "gemini",
            "deepseek-harness",
            "grok-build",
            "hermes",
            "mimo",
            "qoder",
            "workbuddy",
            "workbuddy-ai",
            "grok-bot",
        ] {
            assert!(matches!(app(id), Ok(App::Desktop(..))));
            assert!(manage(Path::new("."), "preview", id, "auto", "model", None, &[]).is_err());
        }
        for id in [
            "claude", "grok", "mimo-cli", "openclaw", "opencode", "pi", "qwen", "codex",
        ] {
            assert!(matches!(app(id), Ok(App::Cli(_))));
        }
        for id in ["../codex", "claude --help", "dsh", "cmd.exe", "grok;echo"] {
            assert!(app(id).is_err());
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn mac_cli_handles_missing_credentials_without_fallback() {
        let home = mock_home();
        let error = manage(&home, "applyLaunch", "grok", "auto", "smart", None, &[]).unwrap_err();
        assert!(error.contains("解锁"));
        assert!(!home.join(".grok").exists());
        fs::remove_dir(home).unwrap();
    }

    #[test]
    fn jsonc_existing_file_keeps_comments_and_restores_model() {
        let home = mock_home();
        for tool in ["mimo-cli", "opencode"] {
            let spec = adapter(tool).unwrap();
            let dir = home.join(spec.dir);
            fs::create_dir_all(&dir).unwrap();
            let path = dir.join(format!("{}c", spec.file));
            let original="{\n // keep header\n \"model\": \"other/old\",\n \"provider\": { /* preserve */ \"other\": {}, },\n \"mcp\": {},\n}";
            fs::write(&path, original).unwrap();
            let run = |action: &str, model: &str, token: Option<&str>| {
                manage(&home, action, tool, "auto", model, token, &[])
            };
            for (preview, action, model) in [
                ("preview", "apply", "smart"),
                ("preview", "apply", "second"),
                ("previewRestore", "restore", ""),
            ] {
                let p = run(preview, model, None).unwrap();
                assert_eq!(Path::new(p["path"].as_str().unwrap()), path.as_path());
                run(action, model, p["confirmation"].as_str()).unwrap();
                let text = fs::read_to_string(&path).unwrap();
                assert!(
                    text.contains("keep header")
                        && text.contains("preserve")
                        && text.contains("mcp")
                );
                assert_eq!(text.contains("turbodesk/"), action == "apply");
                assert!(!dir.join(spec.file).exists());
            }
            assert!(fs::read_to_string(&path).unwrap().contains("other/old"));
            fs::write(dir.join(spec.file), "{}").unwrap();
            assert!(run("preview", "new", None).is_err());
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn native_adapters_roundtrip_and_share_opencode_backup() {
        let home = mock_home();
        for tool in ["grok", "opencode", "mimo-cli", "pi", "qwen", "openclaw"] {
            let run = |tool: &str, action: &str, model: &str, token: Option<&str>| {
                manage(&home, action, tool, "auto", model, token, &[])
            };
            let status = run(tool, "status", "", None).unwrap();
            let path = Path::new(status["path"].as_str().unwrap());
            let credential = status["adapter"]["credential"].as_str().unwrap();
            for model in ["first", "second"] {
                let preview = run(tool, "preview", model, None).unwrap();
                let token = preview["confirmation"].as_str();
                assert!(run(tool, "applyLaunch", model, token).is_err());
                run(tool, "apply", model, token).unwrap();
                let text = fs::read_to_string(path).unwrap();
                assert!(
                    text.contains(credential)
                        && text.contains(model)
                        && text.contains("127.0.0.1:8787/auto/v1"),
                    "{tool}"
                );
            }
            let restore = if tool == "opencode" {
                "opencode-desktop"
            } else {
                tool
            };
            let preview = run(restore, "previewRestore", "", None).unwrap();
            run(restore, "restore", "", preview["confirmation"].as_str()).unwrap();
            assert!(!path.exists(), "{tool}");
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn capabilities_bound_to_preview_and_added_after_initial_backup() {
        let home = mock_home();
        let caps = ["image".into(), "context1m".into(), "webSearch".into()];
        let run = |action, confirmation: Option<&str>, selected: &[String]| {
            manage(
                &home,
                action,
                "codex",
                "auto",
                "model",
                confirmation,
                selected,
            )
        };
        let first = run("preview", None, &[]).unwrap();
        run("apply", first["confirmation"].as_str(), &[]).unwrap();
        let p = run("preview", None, &caps).unwrap();
        let changes = p["changes"].as_str().unwrap();
        assert!(
            changes.contains("web_search")
                && changes.contains("1000000")
                && changes.contains("Image")
        );
        assert!(run("apply", p["confirmation"].as_str(), &caps[1..]).is_err());
        run("apply", p["confirmation"].as_str(), &caps).unwrap();
        let path = home.join(".codex/config.toml");
        let config = fs::read_to_string(&path).unwrap();
        let doc = config.parse::<DocumentMut>().unwrap();
        assert_eq!(doc["web_search"].as_str(), Some("live"));
        assert_eq!(doc["model_context_window"].as_integer(), Some(1_000_000));
        assert!(!config.contains("image"));
        fs::write(&path, config.replace("live", "disabled")).unwrap();
        assert!(run("preview", None, &caps).is_err());
        let p = run("previewRestore", None, &[]).unwrap();
        run("restore", p["confirmation"].as_str(), &[]).unwrap();
        let restored = fs::read_to_string(&path).unwrap();
        assert!(restored.contains("disabled") && !restored.contains("model_context_window"));
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn codex_existing_preferences_are_not_claimed() {
        let target = json!({"base":"http://127.0.0.1:8787/auto/v1"});
        let caps = ["context1m".into(), "webSearch".into()];
        let original = "web_search = 'live'\nmodel_context_window = 1_000_000\n";
        let (text, before) =
            codex_config(original, &target, false, None, &caps, &mut vec![]).unwrap();
        let (restored, _) =
            codex_config(&text, &before, true, Some(&before), &[], &mut vec![]).unwrap();
        assert_eq!(restored, original);
        assert!(codex_config(
            "model_context_window=123",
            &target,
            false,
            None,
            &caps,
            &mut vec![]
        )
        .is_err());
    }

    #[test]
    fn claude_context_suffix_is_limited_to_known_models() {
        let home = mock_home();
        for (model, suffix) in [
            ("claude-sonnet-4-6", true),
            ("opus", true),
            ("my-route", false),
        ] {
            let caps = ["context1m".into(), "image".into(), "webSearch".into()];
            let p = manage(&home, "preview", "claude", "auto", model, None, &caps).unwrap();
            manage(
                &home,
                "apply",
                "claude",
                "auto",
                model,
                p["confirmation"].as_str(),
                &caps,
            )
            .unwrap();
            let text = fs::read_to_string(home.join(".claude/settings.json")).unwrap();
            assert_eq!(text.contains("[1m]"), suffix);
            assert!(!text.contains("image") && !text.contains("web_search"));
        }
        assert!(manage(
            &home,
            "preview",
            "claude",
            "auto",
            "opus",
            None,
            &["other".into()]
        )
        .is_err());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn reject_invalid_input_and_conflicting_settings() {
        let home = mock_home();
        for (tool, node, model) in [
            ("claude;", "a", "model"),
            ("claude", "../", "model"),
            ("codex", "a", "m\n[x]"),
        ] {
            assert!(manage(&home, "preview", tool, node, model, None, &[]).is_err());
        }
        assert!(claude_config(r#"{"env":{"ANTHROPIC_API_KEY":""}}"#, &json!({}), false).is_err());
        assert!(codex_config(
            "[model_providers.turbodesk]\nname='foreign'",
            &json!({}),
            false,
            None,
            &[],
            &mut vec![]
        )
        .is_err());
        assert!(claude_config("bad", &json!({}), false).is_err());
        assert!(codex_config("[bad", &json!({}), false, None, &[], &mut vec![]).is_err());
        fs::remove_dir(home).unwrap();
    }
}
