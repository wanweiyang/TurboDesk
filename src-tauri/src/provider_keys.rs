//! Private desktop-only file. Never part of the gateway or provider export schema.
use crate::{client, configuration, tools};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::Path, sync::Mutex};
use tauri::Manager;

const ERROR: &str = "无法安全读取或保存 api-keys.json，请检查文件格式和权限。";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    openai: String,
    anthropic: String,
    key: String,
}
impl Record {
    fn matches(&self, provider: &Value) -> bool {
        self.openai == provider["openai"].as_str().unwrap_or_default()
            && self.anthropic == provider["anthropic"].as_str().unwrap_or_default()
    }
}

fn valid(key: &str) -> bool {
    !key.is_empty() && key.len() <= 8192 && key.bytes().all(|b| b.is_ascii_graphic())
}

fn operate(dir: &Path, request: Value, snapshot: &Value) -> Result<Value, String> {
    if dir.is_symlink() {
        return Err(ERROR.into());
    }
    let path = dir.join("api-keys.json");
    let source = tools::read(&path)?;
    let mut records: BTreeMap<String, Record> =
        serde_json::from_str(source.as_deref().unwrap_or("{}")).map_err(|_| ERROR)?;
    if records
        .iter()
        .any(|(id, r)| !client::valid_id(id) || !valid(&r.key))
    {
        return Err(ERROR.into());
    }
    let providers = snapshot["providers"].as_array().ok_or(ERROR)?;
    if request["version"] != snapshot["version"] {
        return Err("服务商已更改，请重新读取。".into());
    }
    if request["action"] == "load" {
        let mut result = json!({});
        for p in providers {
            let id = p["id"].as_str().ok_or(ERROR)?;
            if let Some(r) = records
                .get(id)
                .filter(|r| r.matches(p) && p["enabled"] == true)
            {
                result[id] = json!(r.key);
            }
        }
        return Ok(result);
    }
    let id = request["node"]
        .as_str()
        .filter(|id| client::valid_id(id))
        .ok_or(ERROR)?;
    let current = providers.iter().find(|p| p["id"] == id);
    match request["action"].as_str() {
        Some("save") => {
            let provider = current.filter(|p| p["enabled"] == true).ok_or(ERROR)?;
            let key = request["key"].as_str().filter(|k| valid(k)).ok_or(ERROR)?;
            records.insert(
                id.into(),
                Record {
                    openai: provider["openai"].as_str().unwrap_or_default().into(),
                    anthropic: provider["anthropic"].as_str().unwrap_or_default().into(),
                    key: key.into(),
                },
            );
        }
        Some("delete") => {
            if records.remove(id).is_none() {
                return Ok(Value::Null);
            }
        }
        _ => return Err(ERROR.into()),
    }
    fs::create_dir_all(dir).map_err(|_| ERROR)?;
    if tools::read(&path)? != source {
        return Err(ERROR.into());
    }
    tools::write(
        &path,
        &serde_json::to_string_pretty(&records).map_err(|_| ERROR)?,
    )?;
    Ok(Value::Null)
}

#[tauri::command]
pub async fn provider_keys(window: tauri::WebviewWindow, request: Value) -> Result<Value, String> {
    if window.label() != "main" {
        return Err(ERROR.into());
    }
    let dir = window
        .path()
        .config_dir()
        .map_err(|_| ERROR)?
        .join("TurboDesk");
    static LOCK: Mutex<()> = Mutex::new(());
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = LOCK.lock().map_err(|_| ERROR)?;
        operate(&dir, request, &configuration(Value::Null)?)
    })
    .await
    .map_err(|_| ERROR)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn file_roundtrip_is_scoped_and_refuses_corruption() {
        let dir = std::env::temp_dir().join(format!("td-key-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("api-keys.json");
        let snap = json!({"version":"v1","providers":[{"id":"one","openai":"https://one.example","enabled":true},{"id":"two","openai":"https://two.example","enabled":true}]});
        let run = |act: &str, id: &str, key: &str, s: &Value| {
            operate(
                &dir,
                json!({"action":act,"node":id,"version":"v1","key":key}),
                s,
            )
        };
        run("save", "one", "first", &snap).unwrap();
        run("save", "two", "second", &snap).unwrap();
        run("save", "one", "changed", &snap).unwrap();
        assert_eq!(
            run("load", "", "", &snap).unwrap(),
            json!({"one":"changed","two":"second"})
        );
        let mut other = snap.clone();
        other["providers"][0]["openai"] = json!("https://new.example");
        assert_eq!(
            run("load", "", "", &other).unwrap(),
            json!({"two":"second"})
        );
        run("delete", "one", "", &snap).unwrap();
        assert_eq!(run("load", "", "", &snap).unwrap(), json!({"two":"second"}));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        fs::write(&path, "broken").unwrap();
        assert!(run("save", "one", "third", &snap).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "broken");
        fs::remove_dir_all(dir).unwrap();
    }
}
