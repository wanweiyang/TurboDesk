//! Only manage the default per-user CLI files. No provider secrets cross this IPC.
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
    for dir in dirs {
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

fn launch(home: &Path, claude: bool, binary: &Path) -> Result<Value> {
    // The only shell strings here are literals. Never splice in paths, models, or node IDs.
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("/usr/bin/osascript");
        c.args([
            "-e",
            if claude {
                r#"tell application "Terminal" to do script "cd ~ && claude""#
            } else {
                r#"tell application "Terminal" to do script "cd ~ && codex""#
            },
            "-e",
            r#"tell application "Terminal" to activate"#,
        ]);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("cmd.exe");
        c.creation_flags(0x10)
            .args(["/d", "/k", if claude { "claude" } else { "codex" }]);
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
        c.arg(arg).arg(binary);
        c
    };
    let _ = (binary, claude);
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

fn read(path: &Path) -> Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Ok(m) if m.is_file() && m.len() <= 2 * 1024 * 1024 => {
            fs::read_to_string(path).map(Some).map_err(|_| IO.into())
        }
        _ => Err(IO.into()),
    }
}

fn write(path: &Path, content: &str) -> Result<()> {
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
    managed: bool,
) -> Result<(String, Value)> {
    let mut doc = source.parse::<DocumentMut>().map_err(|_| INVALID)?;
    let mut before = json!({"hadTable":doc.contains_key("model_providers")});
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
        if !managed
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

fn manage(
    home: &Path,
    action: &str,
    tool: &str,
    node: &str,
    model: &str,
    confirmation: Option<&str>,
) -> Result<Value> {
    let (claude, dir, file) = match tool {
        "claude" => (true, home.join(".claude"), "settings.json"),
        "codex" => (false, home.join(".codex"), "config.toml"),
        _ => return Err("未知工具".into()),
    };
    let path = dir.join(file);
    let backup = dir.join(format!("{file}.turbodesk.bak"));
    if action == "launch" {
        return launch(
            home,
            claude,
            &executable(home, tool).ok_or("未检测到 CLI，请检查安装及 PATH。")?,
        );
    }
    if dir.is_symlink() {
        return Err(IO.into());
    }
    if action == "status" {
        return Ok(
            json!({"binary":executable(home,tool),"path":path,"backup":backup.is_file(),"configured":path.is_file()}),
        );
    }
    let restore = match action {
        "previewRestore" | "restore" => true,
        "preview" | "apply" => false,
        _ => return Err("未知操作".into()),
    };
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
        {
            return Err(INVALID.into());
        }
        scalar(&b["model"])?;
        scalar(&b[other])?;
    }
    let target = if restore {
        snapshot.ok_or("没有可恢复的备份。")?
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
            || model.starts_with("sk-")
        {
            return Err("请填写有效模型 ID，不要填写密钥。".into());
        }
        let base = format!(
            "http://127.0.0.1:8787/{node}/{}",
            if claude { "anthropic" } else { "v1" }
        );
        json!({"base":base,"model":model,"model_provider":PROVIDER})
    };
    let (text, mut before) = if claude {
        claude_config(source.as_deref().unwrap_or("{}"), &target, restore)?
    } else {
        codex_config(
            source.as_deref().unwrap_or(""),
            &target,
            restore,
            saved.is_some(),
        )?
    };
    let digest = format!(
        "{:x}",
        Sha256::digest(json!([tool, restore, source, saved, target]).to_string())
    );
    if matches!(action, "preview" | "previewRestore") {
        let changes = if restore {
            "恢复首次接入前的模型、入口及提供商选择；其他设置保留。".into()
        } else if claude {
            format!(
                "env.ANTHROPIC_BASE_URL = {} · model = {model}",
                target["base"]
            )
        } else {
            format!("model = {model} · model_provider = turbodesk · base_url = {} · wire_api = responses · env_key = TURBODESK_API_KEY",target["base"])
        };
        return Ok(json!({"confirmation":digest,"changes":changes,"path":path,"backup":backup}));
    }
    if confirmation != Some(digest.as_str()) || read(&path)? != source || read(&backup)? != saved {
        return Err(CHANGED.into());
    }
    if !dir.exists() {
        fs::create_dir(&dir).map_err(|_| IO)?;
    }
    if saved.is_none() {
        before["tool"] = json!(tool);
        before["existed"] = json!(source.is_some());
        write(&backup, &before.to_string())?;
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
    Ok(json!({"restored":restore}))
}

#[tauri::command]
pub fn tools(
    action: String,
    tool: String,
    node: Option<String>,
    model: Option<String>,
    confirmation: Option<String>,
) -> Result<Value> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "工具配置锁异常")?;
    let home = env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or("找不到用户目录。")?;
    manage(
        &home,
        &action,
        &tool,
        node.as_deref().unwrap_or_default(),
        model.as_deref().unwrap_or_default(),
        confirmation.as_deref(),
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
                manage(&home, action, tool, "auto", model, confirmation)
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
    fn reject_invalid_input_and_conflicting_settings() {
        let home = mock_home();
        for (tool, node, model) in [
            ("claude;", "a", "model"),
            ("claude", "../", "model"),
            ("codex", "a", "m\n[x]"),
        ] {
            assert!(manage(&home, "preview", tool, node, model, None).is_err());
        }
        assert!(claude_config(r#"{"env":{"ANTHROPIC_API_KEY":""}}"#, &json!({}), false).is_err());
        assert!(codex_config(
            "[model_providers.turbodesk]\nname='foreign'",
            &json!({}),
            false,
            false
        )
        .is_err());
        assert!(claude_config("bad", &json!({}), false).is_err());
        assert!(codex_config("[bad", &json!({}), false, false).is_err());
        fs::remove_dir(home).unwrap();
    }
}
