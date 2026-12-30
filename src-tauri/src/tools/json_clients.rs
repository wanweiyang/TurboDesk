//! Single-file OpenAI-compatible clients. Only selectors and container presence
//! go into the backup; we never copy credentials or unrelated provider entries.
use super::*;
use jsonc_parser::{
    cst::{CstInputValue, CstObject, CstRootNode},
    parse_to_serde_value,
};

const CONFLICT: &str = "已有同名模型、独立提供商或外部修改的配置，未覆盖。请手动检查。";
const QWEN_ENV: &str = "TURBODESK_QWEN_API_KEY";

pub(super) fn config(
    tool: &str,
    source: &str,
    target: &Value,
    restore: bool,
    snapshot: Option<&Value>,
) -> Result<(String, Value)> {
    let commented = matches!(tool, "opencode" | "mimo-cli");
    let mut doc: Value = if commented {
        parse_to_serde_value(source, &Default::default())
            .map_err(|_| INVALID)?
            .ok_or(INVALID)?
    } else {
        serde_json::from_str(source).map_err(|_| INVALID)?
    };
    if !doc.is_object() || (restore && snapshot != Some(target)) {
        return Err(INVALID.into());
    }
    let selection = if restore {
        None
    } else {
        let model = target["model"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(INVALID)?;
        let base = local_base(&target["base"])?;
        Some((model, base))
    };
    let before = match tool {
        "opencode" => open_code(&mut doc, selection, snapshot, "TURBODESK_OPENCODE_API_KEY")?,
        "mimo-cli" => open_code(&mut doc, selection, snapshot, "TURBODESK_MIMO_API_KEY")?,
        "qwen" => qwen(&mut doc, selection, snapshot)?,
        _ => return Err(INVALID.into()),
    };
    if commented {
        // Patch only the two owned properties, not the rest of the user's file.
        let root = CstRootNode::parse(source, &Default::default()).map_err(|_| INVALID)?;
        let obj = root.object_value().ok_or(INVALID)?;
        patch(&obj, "model", doc.get("model"))?;
        if let Some(existing) = obj
            .object_value("provider")
            .filter(|_| doc.get("provider").is_some())
        {
            patch(&existing, PROVIDER, doc["provider"].get(PROVIDER))?;
        } else {
            patch(&obj, "provider", doc.get("provider"))?;
        }
        let text = root.to_string();
        if parse_to_serde_value(&text, &Default::default())
            .map_err(|_| INVALID)?
            .as_ref()
            != Some(&doc)
        {
            return Err(INVALID.into());
        }
        return Ok((text, before));
    }
    Ok((
        serde_json::to_string_pretty(&doc).map_err(|_| INVALID)? + "\n",
        before,
    ))
}

fn patch(obj: &CstObject, key: &str, next: Option<&Value>) -> Result<()> {
    fn input(v: &Value) -> Result<CstInputValue> {
        match v {
            Value::String(s) => Ok(CstInputValue::String(s.clone())),
            Value::Object(map) => Ok(CstInputValue::Object(
                map.iter()
                    .map(|(k, v)| Ok((k.clone(), input(v)?)))
                    .collect::<Result<_>>()?,
            )),
            _ => Err(INVALID.into()),
        }
    }
    let props = obj.properties();
    if props
        .iter()
        .filter(|p| p.name().and_then(|n| n.decoded_value().ok()).as_deref() == Some(key))
        .count()
        > 1
    {
        return Err(CONFLICT.into());
    }
    match (obj.get(key), next) {
        (Some(p), Some(v)) => p.set_value(input(v)?),
        (Some(p), None) => p.remove(),
        (None, Some(v)) => {
            obj.append(key, input(v)?);
        }
        (None, None) => (),
    }
    Ok(())
}

fn local_base(base: &Value) -> Result<&str> {
    let url = base.as_str().ok_or(INVALID)?;
    let id = url
        .strip_prefix("http://127.0.0.1:8787/")
        .and_then(|s| s.strip_suffix("/v1"))
        .ok_or(CONFLICT)?;
    if id != "auto" && !crate::client::valid_id(id) {
        return Err(CONFLICT.into());
    }
    Ok(url)
}

fn table(doc: &mut Value, key: &str) -> Result<bool> {
    let obj = doc.as_object_mut().ok_or(INVALID)?;
    let existed = obj.contains_key(key);
    if !obj.entry(key).or_insert_with(|| json!({})).is_object() {
        return Err(INVALID.into());
    }
    Ok(existed)
}

fn remove_empty(doc: &mut Value, key: &str, existed: &Value) -> Result<()> {
    if !existed.as_bool().ok_or(INVALID)? && doc[key] == json!({}) {
        doc.as_object_mut().ok_or(INVALID)?.remove(key);
    }
    Ok(())
}

fn restore_field(doc: &mut Value, key: &str, value: &Value) -> Result<()> {
    if scalar(value)?.is_some() {
        doc[key] = value.clone();
    } else {
        doc.as_object_mut().ok_or(INVALID)?.remove(key);
    }
    Ok(())
}

fn provider(model: &str, base: &str, env: &str) -> Value {
    json!({
        "name": "TurboDesk", "npm": "@ai-sdk/openai-compatible",
        "options": {"baseURL": base, "apiKey": format!("{{env:{env}}}")},
        "models": {(model): {"name": model}}
    })
}

fn open_code(
    doc: &mut Value,
    selection: Option<(&str, &str)>,
    snapshot: Option<&Value>,
    env: &str,
) -> Result<Value> {
    let had_table = table(doc, "provider")?;
    let before =
        json!({"model": scalar(&doc["model"])?, "model_provider": null, "hadTable": had_table});
    if doc["providers"].get(PROVIDER).is_some() {
        return Err(CONFLICT.into());
    }
    if snapshot.is_some() {
        let id = doc["model"]
            .as_str()
            .and_then(|s| s.strip_prefix("turbodesk/"))
            .ok_or(CONFLICT)?;
        let old = &doc["provider"][PROVIDER];
        if *old != provider(id, local_base(&old["options"]["baseURL"])?, env) {
            return Err(CONFLICT.into());
        }
    } else if doc["provider"].get(PROVIDER).is_some() {
        return Err(CONFLICT.into());
    }
    if let Some((model, base)) = selection {
        // Never broaden an allowlist, or silently bypass an existing denylist.
        for (key, required) in [("enabled_providers", true), ("disabled_providers", false)] {
            if let Some(filter) = doc.get(key) {
                if filter
                    .as_array()
                    .ok_or(INVALID)?
                    .iter()
                    .any(|p| p == PROVIDER)
                    != required
                {
                    return Err("客户端提供商过滤规则不允许 turbodesk，未修改规则。".into());
                }
            }
        }
        doc["provider"][PROVIDER] = provider(model, base, env);
        doc["model"] = json!(format!("{PROVIDER}/{model}"));
    } else {
        let saved = snapshot.ok_or(INVALID)?;
        doc["provider"]
            .as_object_mut()
            .ok_or(INVALID)?
            .remove(PROVIDER);
        remove_empty(doc, "provider", &saved["hadTable"])?;
        restore_field(doc, "model", &saved["model"])?;
    }
    Ok(before)
}

fn qwen_entry(id: &str, base: &str) -> Value {
    json!({"id": id, "name": format!("TurboDesk · {id}"), "baseUrl": base, "envKey": QWEN_ENV})
}

fn qwen(
    doc: &mut Value,
    selection: Option<(&str, &str)>,
    snapshot: Option<&Value>,
) -> Result<Value> {
    let had_table = table(doc, "modelProviders")?;
    let had_model = table(doc, "model")?;
    let had_security = table(doc, "security")?;
    let had_auth = table(&mut doc["security"], "auth")?;
    let had_list = doc["modelProviders"].get("openai").is_some();
    let before = json!({
        "model": scalar(&doc["model"]["name"])?, "model_provider": scalar(&doc["security"]["auth"]["selectedType"])?,
        "hadTable": had_table, "hadList": had_list, "hadModel": had_model, "hadSecurity": had_security, "hadAuth": had_auth
    });
    if selection.is_some() && doc["env"].get(QWEN_ENV).is_some() {
        return Err(CONFLICT.into());
    }
    if !had_list {
        doc["modelProviders"]["openai"] = json!([]);
    }
    let list = doc["modelProviders"]["openai"]
        .as_array_mut()
        .ok_or(INVALID)?;
    if snapshot.is_some() {
        let id = before["model"].as_str().ok_or(CONFLICT)?;
        let pos = list
            .iter()
            .position(|e| e["envKey"] == QWEN_ENV)
            .ok_or(CONFLICT)?;
        let old = &list[pos];
        if before["model_provider"] != "openai"
            || *old != qwen_entry(id, local_base(&old["baseUrl"])?)
        {
            return Err(CONFLICT.into());
        }
        list.remove(pos);
    }
    if list
        .iter()
        .any(|e| e["envKey"] == QWEN_ENV || selection.is_some_and(|(id, _)| e["id"] == id))
    {
        return Err(CONFLICT.into());
    }
    if let Some((id, base)) = selection {
        list.push(qwen_entry(id, base));
        doc["model"]["name"] = json!(id);
        doc["security"]["auth"]["selectedType"] = json!("openai");
    } else {
        let saved = snapshot.ok_or(INVALID)?;
        if list.is_empty() && !saved["hadList"].as_bool().ok_or(INVALID)? {
            doc["modelProviders"]
                .as_object_mut()
                .ok_or(INVALID)?
                .remove("openai");
        }
        restore_field(&mut doc["model"], "name", &saved["model"])?;
        restore_field(
            &mut doc["security"]["auth"],
            "selectedType",
            &saved["model_provider"],
        )?;
        remove_empty(doc, "modelProviders", &saved["hadTable"])?;
        remove_empty(doc, "model", &saved["hadModel"])?;
        remove_empty(&mut doc["security"], "auth", &saved["hadAuth"])?;
        remove_empty(doc, "security", &saved["hadSecurity"])?;
    }
    Ok(before)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(id: &str) -> Value {
        json!({"base":"http://127.0.0.1:8787/auto/v1", "model":id})
    }

    #[test]
    fn round_trip_and_switch_preserve_unrelated_fields() {
        for (tool, original, env) in [
            (
                "opencode",
                json!({"model":"other/m", "provider":{"other":{"options":{"apiKey":"private"}}}, "small_model":"other/s"}),
                "TURBODESK_OPENCODE_API_KEY",
            ),
            (
                "mimo-cli",
                json!({"provider":{},"mcp":{}}),
                "TURBODESK_MIMO_API_KEY",
            ),
            (
                "qwen",
                json!({"security":{"auth":{"selectedType":"qwen-oauth"}},"model":{"name":"other"},"modelProviders":{"openai":[{"id":"other"}]},"env":{"KEY":"private"}}),
                QWEN_ENV,
            ),
        ] {
            for source in [original, json!({})] {
                let (first, backup) =
                    config(tool, &source.to_string(), &target("x"), false, None).unwrap();
                assert!(!backup.to_string().contains("private"));
                assert!(first.contains(env));
                let (second, _) =
                    config(tool, &first, &target("vendor/y"), false, Some(&backup)).unwrap();
                assert!(second.contains("vendor/y"));
                let (text, _) = config(tool, &second, &backup, true, Some(&backup)).unwrap();
                assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), source);
            }
        }
    }

    #[test]
    fn reject_conflicting_or_externally_modified_profiles() {
        let t = target("x");
        for (tool, doc) in [
            ("opencode", json!({"provider":{"turbodesk":{}}})),
            ("opencode", json!({"providers":{"turbodesk":{}}})),
            ("mimo-cli", json!({"disabled_providers":["turbodesk"]})),
            ("qwen", json!({"modelProviders":{"openai":[{"id":"x"}]}})),
            ("qwen", json!({"env":{(QWEN_ENV):"private"}})),
        ] {
            assert!(config(tool, &doc.to_string(), &t, false, None).is_err());
            let (text, backup) = config(tool, "{}", &t, false, None).unwrap();
            let edited = text.replace("127.0.0.1", "other.example");
            assert!(config(tool, &edited, &backup, true, Some(&backup)).is_err());
            assert!(config(tool, &edited, &t, false, Some(&backup)).is_err());
        }
    }
}
