use super::*;

const CONFLICT: &str = "Grok 的 turbodesk 模型已存在或被外部修改，未覆盖。请检查配置和备份。";
const FIXED: [(&str, &str); 3] = [
    ("name", "TurboDesk"),
    ("api_backend", "chat_completions"),
    ("env_key", "TURBODESK_GROK_API_KEY"),
];

fn gateway(base: &str) -> bool {
    base.strip_prefix("http://127.0.0.1:8787/")
        .and_then(|path| path.strip_suffix("/v1"))
        .is_some_and(|id| id == "auto" || crate::client::valid_id(id))
}

fn owned(profile: &Table) -> bool {
    profile.len() == FIXED.len() + 2
        && FIXED
            .iter()
            .all(|(k, v)| profile.get(k).and_then(Item::as_str) == Some(*v))
        && profile.get("model").and_then(Item::as_str).is_some()
        && profile
            .get("base_url")
            .and_then(Item::as_str)
            .is_some_and(gateway)
}

pub(super) fn config(
    source: &str,
    target: &Value,
    restore: bool,
    snapshot: Option<&Value>,
) -> Result<(String, Value)> {
    let mut doc = source.parse::<DocumentMut>().map_err(|_| INVALID)?;
    let mut before = json!({
        "model": null, "model_provider": null,
        "hadTable": doc.contains_key("models"), "hadModelTable": doc.contains_key("model")
    });
    if !doc.contains_key("model") {
        let mut profiles = Table::new();
        profiles.set_implicit(true);
        doc["model"] = Item::Table(profiles);
    }
    let profiles = doc["model"].as_table_mut().ok_or(INVALID)?;
    if let Some(profile) = profiles.get(PROVIDER) {
        if snapshot.is_none() || !profile.as_table().is_some_and(owned) {
            return Err(CONFLICT.into());
        }
    }
    if restore {
        if snapshot.is_none() || !target["hadModelTable"].is_boolean() {
            return Err(INVALID.into());
        }
        profiles.remove(PROVIDER);
        if profiles.is_empty() && target["hadModelTable"] == false {
            doc.remove("model");
        }
    } else {
        let base = target["base"]
            .as_str()
            .filter(|s| gateway(s))
            .ok_or(INVALID)?;
        let model = target["model"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(INVALID)?;
        let mut profile = Table::new();
        for (key, text) in FIXED {
            profile[key] = value(text);
        }
        profile["model"] = value(model);
        profile["base_url"] = value(base);
        profiles[PROVIDER] = Item::Table(profile);
    }

    if !doc.contains_key("models") {
        if restore {
            // A different tool already removed the default; do not recreate it.
            return Ok((doc.to_string(), before));
        }
        doc["models"] = Item::Table(Table::new());
    }
    let models = doc["models"].as_table_mut().ok_or(INVALID)?;
    if let Some(default) = models.get("default") {
        before["model"] = json!(default.as_str().ok_or(INVALID)?);
    }
    if snapshot.is_none() && before["model"] == PROVIDER {
        return Err(CONFLICT.into());
    }
    // Only restore a selector we still own. Never roll back another app's later selection.
    if !restore || before["model"] == PROVIDER {
        let next = if restore {
            scalar(&target["model"])?
        } else {
            Some(PROVIDER)
        };
        if let Some(name) = next {
            let mut selector = toml_edit::Value::from(name);
            if let Some(old) = models.get("default").and_then(Item::as_value) {
                *selector.decor_mut() = old.decor().clone();
            }
            models["default"] = Item::Value(selector);
        } else {
            models.remove("default");
        }
    }
    if restore && models.is_empty() && target["hadTable"] == false {
        doc.remove("models");
    }
    Ok((doc.to_string(), before))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Value {
        json!({"model":"test-model", "base":"http://127.0.0.1:8787/auto/v1"})
    }

    #[test]
    fn manages_only_one_profile_and_default() {
        let existing = "[model.echobird]\napi_key = 'old-secret'\n[models]\ndefault = \"echobird\" # keep\nother = 1\n[hooks]\nenabled = true\n";
        let (text, backup) = config(existing, &target(), false, None).unwrap();
        assert_eq!(backup["model"], "echobird");
        assert!(!backup.to_string().contains("old-secret"));
        let doc = text.parse::<DocumentMut>().unwrap();
        let profile = &doc["model"][PROVIDER];
        assert_eq!(profile["model"].as_str(), Some("test-model"));
        assert_eq!(profile["env_key"].as_str(), Some("TURBODESK_GROK_API_KEY"));
        assert!(profile.get("api_key").is_none());
        assert_eq!(doc["models"]["default"].as_str(), Some(PROVIDER));
        let mut new = target();
        new["model"] = json!("other-model");
        let (text, _) = config(&text, &new, false, Some(&backup)).unwrap();
        assert!(text.contains("other-model"));
        let (restored, _) = config(&text, &backup, true, Some(&backup)).unwrap();
        assert_eq!(restored, existing);
    }

    #[test]
    fn starts_empty_and_preserves_later_changes() {
        let (text, backup) = config("", &target(), false, None).unwrap();
        assert!(!text.contains("api_key ="));
        assert!(config(&text, &backup, true, Some(&backup))
            .unwrap()
            .0
            .trim()
            .is_empty());
        let changed = text.replace("default = \"turbodesk\"", "default = \"another\"");
        let (restored, _) = config(&changed, &backup, true, Some(&backup)).unwrap();
        assert!(restored.contains("default = \"another\""));
    }

    #[test]
    fn rejects_collisions_and_edited_credentials() {
        let (text, backup) = config("", &target(), false, None).unwrap();
        assert!(config(&text, &target(), false, None).is_err());
        for changed in [
            text.replace("env_key", "api_key"),
            text.replace("127.0.0.1", "example.com"),
            text.replace("[model.turbodesk]", "[model.turbodesk]\nextra = true"),
        ] {
            assert!(config(&changed, &target(), false, Some(&backup)).is_err());
            assert!(config(&changed, &backup, true, Some(&backup)).is_err());
        }
    }
}
