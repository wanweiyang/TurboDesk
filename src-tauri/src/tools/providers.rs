//! Pi selects a registered model with CLI arguments. OpenClaw uses its native primary selector.
use super::*;

fn entry(tool: &str, base: &str, model: &str) -> Result<Value> {
    let key = adapter(tool).ok_or(INVALID)?.credential;
    let mut provider = json!({"baseUrl":base,"api":"openai-completions","apiKey":format!("${{{key}}}"),"models":[{"id":model,"name":model}]});
    if tool == "pi" {
        provider["models"][0]["compat"] =
            json!({"supportsDeveloperRole":false,"supportsStore":false});
    }
    Ok(provider)
}

pub(super) fn config(
    tool: &str,
    source: &str,
    target: &Value,
    restore: bool,
    snapshot: Option<&Value>,
) -> Result<(String, Value)> {
    let mut doc: Value = serde_json::from_str(source).map_err(|_| INVALID)?;
    let claw = tool == "openclaw";
    let mut before = json!({"model":null,"model_provider":null,"hadTable":false});
    // Remember only which empty containers may be removed on restore.
    let mut paths = vec![("", "providers")];
    if claw {
        paths = vec![
            ("", "models"),
            ("/models", "providers"),
            ("", "agents"),
            ("/agents", "defaults"),
            ("/agents/defaults", "model"),
        ];
    }
    for (parent, key) in &paths {
        let map = doc
            .pointer_mut(parent)
            .and_then(Value::as_object_mut)
            .ok_or(INVALID)?;
        before[*key] = json!(map.contains_key(*key));
        if !map.entry(*key).or_insert(json!({})).is_object() {
            return Err(INVALID.into());
        }
    }
    let providers = if claw {
        &mut doc["models"]["providers"]
    } else {
        &mut doc["providers"]
    };
    if let Some(old) = providers.get(PROVIDER) {
        let id = old["models"][0]["id"].as_str().ok_or(INVALID)?;
        let base = old["baseUrl"].as_str().ok_or(INVALID)?;
        if snapshot.is_none()
            || !base.starts_with("http://127.0.0.1:8787/")
            || old != &entry(tool, base, id)?
        {
            return Err("已有独立或修改过的 turbodesk 提供商，未覆盖。".into());
        }
    } else if snapshot.is_some() {
        return Err(CHANGED.into());
    }
    if restore {
        providers.as_object_mut().ok_or(INVALID)?.remove(PROVIDER);
    } else {
        providers[PROVIDER] = entry(
            tool,
            target["base"].as_str().ok_or(INVALID)?,
            target["model"].as_str().ok_or(INVALID)?,
        )?;
    }
    if claw {
        let selector = &mut doc["agents"]["defaults"]["model"];
        before["hadTable"] = before["model"].clone();
        let old = scalar(&selector["primary"])?;
        if snapshot.is_some() && !old.is_some_and(|s| s.starts_with("turbodesk/")) {
            return Err(CHANGED.into());
        }
        before["model"] = json!(old);
        if restore {
            if let Some(previous) = scalar(&target["model"])? {
                selector["primary"] = json!(previous);
            } else {
                selector.as_object_mut().ok_or(INVALID)?.remove("primary");
            }
        } else {
            let id = format!("{PROVIDER}/{}", target["model"].as_str().ok_or(INVALID)?);
            if let Some(allowed) = doc.pointer("/agents/defaults/models") {
                if allowed.get(&id).is_none() {
                    return Err("OpenClaw 模型白名单未授权该模型，请手动检查。".into());
                }
            }
            doc["agents"]["defaults"]["model"]["primary"] = json!(id);
        }
    }
    if restore {
        for (parent, key) in paths.into_iter().rev() {
            let had = target[if key == "model" { "hadTable" } else { key }]
                .as_bool()
                .ok_or(INVALID)?;
            let map = doc
                .pointer_mut(parent)
                .and_then(Value::as_object_mut)
                .ok_or(INVALID)?;
            if !had && map[key] == json!({}) {
                map.remove(key);
            }
        }
    }
    Ok((
        serde_json::to_string_pretty(&doc).map_err(|_| INVALID)? + "\n",
        before,
    ))
}
