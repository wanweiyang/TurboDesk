use crate::client::{self, Network};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::multipart::{Form, Part};
use serde_json::{json, Value};
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

// Only the provider ID crosses from the workspace to the floating meter.
static NODE: Mutex<Option<String>> = Mutex::new(None);

fn sample(metrics: &Value, id: &str) -> Value {
    let route = &metrics["routes"][id];
    let positive = |name: &str| route[name].as_f64().filter(|v| *v > 0.0);
    json!({"node":id,"ttft":positive("ttft_ms"),"rate":positive("tokens_per_second")})
}

// Window creation must not block the Windows webview's IPC thread.
#[tauri::command]
pub async fn island(
    app: AppHandle,
    window: WebviewWindow,
    net: State<'_, Network>,
    action: String,
    node: Option<String>,
) -> Result<Value, String> {
    let meter = app.get_webview_window("island");
    match (window.label(), action.as_str()) {
        ("main", "sync" | "toggle") => {
            if node.as_deref().is_some_and(|id| !client::valid_id(id)) {
                return Err("无效节点".into());
            }
            *NODE.lock().map_err(|_| "悬浮窗状态异常")? = node;
            if action == "sync" {
                return Ok(Value::Null);
            }
            match meter {
                Some(w) if w.is_visible().unwrap_or(false) => {
                    w.hide().map_err(|_| "无法隐藏悬浮窗")?;
                    return Ok(json!(false));
                }
                Some(w) => w.show().map_err(|_| "无法显示悬浮窗")?,
                None => {
                    WebviewWindowBuilder::new(
                        &app,
                        "island",
                        WebviewUrl::App("island.html".into()),
                    )
                    .title("TurboDesk · 实时监控")
                    .inner_size(340.0, 68.0)
                    .center()
                    .resizable(false)
                    .decorations(false)
                    .always_on_top(true)
                    .skip_taskbar(true)
                    .focused(false)
                    .build()
                    .map_err(|_| "无法创建悬浮窗")?;
                }
            }
            Ok(json!(true))
        }
        ("island", "hide") => {
            window.hide().map_err(|_| "无法隐藏悬浮窗")?;
            Ok(Value::Null)
        }
        ("island", "read") => {
            if !window.is_visible().unwrap_or(false) {
                return Ok(Value::Null);
            }
            let Some(id) = NODE.lock().map_err(|_| "悬浮窗状态异常")?.clone() else {
                return Ok(Value::Null);
            };
            let metrics = client::metrics(net).await?;
            if NODE.lock().map_err(|_| "悬浮窗状态异常")?.as_ref() != Some(&id) {
                return Ok(Value::Null);
            }
            Ok(sample(&metrics, &id))
        }
        _ => Err("无效悬浮窗操作".into()),
    }
}

const LIMIT: usize = 4 * 1024 * 1024;

fn recording(audio: &str, mime: &str) -> Result<Part, String> {
    let ext = match mime {
        "audio/mp4" => "mp4",
        "audio/webm" => "webm",
        _ => return Err("不支持此录音格式".into()),
    };
    if audio.is_empty() || audio.len() > LIMIT.div_ceil(3) * 4 {
        return Err("录音为空或过长".into());
    }
    let data = STANDARD.decode(audio).map_err(|_| "录音无效")?;
    if data.len() > LIMIT {
        return Err("录音过长".into());
    }
    Part::bytes(data)
        .file_name(format!("draft.{ext}"))
        .mime_str(mime)
        .map_err(|_| "录音格式无效".into())
}

#[tauri::command]
pub async fn transcribe(
    window: WebviewWindow,
    net: State<'_, Network>,
    node: String,
    endpoint: String,
    key: String,
    audio: String,
    mime: String,
) -> Result<String, String> {
    if window.label() != "main"
        || !client::valid_id(&node)
        || key.is_empty()
        || !key.bytes().all(|b| b.is_ascii_graphic())
        || !endpoint.starts_with("https://")
    {
        return Err("请检查服务商和密钥".into());
    }
    let file = recording(&audio, &mime)?;
    net.ready().await?;
    // Do not silently follow a provider edit made while consent was pending.
    let settings = crate::settings(None).await?;
    if !settings["providers"].as_array().is_some_and(|list| {
        list.iter()
            .any(|p| p["id"] == node && p["enabled"] == true && p["openai"] == endpoint)
    }) {
        return Err("服务商配置已变化".into());
    }
    let mut response = net
        .http
        .post(format!("{}/{node}/v1/audio/transcriptions", client::BASE))
        .timeout(Duration::from_secs(60))
        .bearer_auth(&key)
        .multipart(Form::new().text("model", "whisper-1").part("file", file))
        .send()
        .await
        .map_err(|_| "转写连接失败")?;
    if !response.status().is_success() {
        return Err("服务商未能转写录音".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "转写响应中断")? {
        if bytes.len() + chunk.len() > 128 * 1024 {
            return Err("转写结果过长".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let result: Value = serde_json::from_slice(&bytes).map_err(|_| "转写响应无效")?;
    result["text"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains(&key))
        .map(str::to_owned)
        .ok_or_else(|| "未识别到文字".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_expose_selected_numbers() {
        let raw = json!({"routes":{"a":{"ttft_ms":12,"tokens_per_second":0,"key":"secret"},"b":{"tokens_per_second":9}}});
        assert_eq!(
            sample(&raw, "a"),
            json!({"node":"a","ttft":12.0,"rate":null})
        );
        assert_eq!(sample(&raw, "missing")["ttft"], Value::Null);
    }
    #[test]
    fn reject_invalid_audio() {
        assert!(recording("", "audio/mp4").is_err());
        assert!(recording("?", "audio/webm").is_err());
        assert!(recording("YQ==", "text/plain").is_err());
        assert!(recording(&"A".repeat(LIMIT.div_ceil(3) * 4 + 4), "audio/mp4").is_err());
    }
}
