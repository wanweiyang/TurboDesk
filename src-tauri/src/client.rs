use reqwest::{Client, RequestBuilder, Response};
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::Mutex, time::Duration};
use tauri::{ipc::Channel, State};
use tokio::sync::oneshot;

pub const BASE: &str = "http://127.0.0.1:8787";
pub struct Network {
    pub http: Client,
    pub active: Mutex<Option<oneshot::Sender<()>>>,
}
impl Network {
    pub fn new() -> Self {
        Self {
            http: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(3))
                .build()
                .unwrap(),
            active: Mutex::new(None),
        }
    }
    pub async fn ready(&self) -> Result<(), String> {
        let h = read(
            self.http
                .get(format!("{BASE}/healthz"))
                .timeout(Duration::from_secs(2)),
        )
        .await?;
        if h["service"] != "ai-turbo-proxy" || h["desktop_version"] != env!("CARGO_PKG_VERSION") {
            return Err("本地网关版本不匹配，请更新旧版后台服务".into());
        }
        Ok(())
    }
}
pub fn valid_id(id: &str) -> bool {
    id.len() <= 40
        && id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !matches!(
            id,
            "desktop" | "metrics" | "probe" | "providers" | "healthz" | "dashboard" | "session"
        )
}
fn endpoint(
    net: &Network,
    node: &str,
    anthropic: bool,
    key: &str,
    chat: bool,
) -> Result<RequestBuilder, String> {
    if !valid_id(node) || key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("请检查节点或 API Key".into());
    }
    let path = if anthropic { "anthropic/v1" } else { "v1" };
    let method = if !chat {
        "models"
    } else if anthropic {
        "messages"
    } else {
        "chat/completions"
    };
    let url = format!("{BASE}/{node}/{path}/{method}");
    let req = if chat {
        net.http.post(url)
    } else {
        net.http.get(url)
    };
    Ok(if anthropic {
        req.header("anthropic-version", "2023-06-01")
            .header("x-api-key", key)
    } else {
        req.bearer_auth(key)
    })
}
async fn send(req: RequestBuilder) -> Result<Response, String> {
    let res = req.send().await.map_err(|_| "本地网关连接失败或超时")?;
    if !res.status().is_success() {
        return Err(format!(
            "HTTP {} · {}",
            res.status().as_u16(),
            match res.status().as_u16() {
                401 | 403 => "请检查密钥和账户权限",
                404 => "请检查协议、服务商状态及模型 ID",
                429 => "请求过于频繁或额度不足",
                _ => "请求失败",
            }
        ));
    }
    Ok(res)
}
async fn read(req: RequestBuilder) -> Result<Value, String> {
    let mut res = send(req).await?;
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| "响应中断")? {
        if body.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err("响应过大".into());
        }
        body.extend_from_slice(&chunk)
    }
    serde_json::from_slice(&body).map_err(|_| "响应格式异常".into())
}
#[tauri::command]
pub async fn metrics(net: State<'_, Network>) -> Result<Value, String> {
    net.ready().await?;
    read(
        net.http
            .get(format!("{BASE}/metrics"))
            .timeout(Duration::from_secs(4)),
    )
    .await
}
#[tauri::command]
pub async fn probe(net: State<'_, Network>, node: Option<String>) -> Result<(), String> {
    let mut request = net.http.post(format!("{BASE}/probe"));
    if let Some(id) = node {
        if !valid_id(&id) {
            return Err("无效节点".into());
        }
        request = request.query(&[("node", id)]);
    }
    net.ready().await?;
    send(request.timeout(Duration::from_secs(22)))
        .await
        .map(|_| ())
}
#[tauri::command]
pub async fn models(
    net: State<'_, Network>,
    node: String,
    anthropic: bool,
    key: String,
) -> Result<Vec<String>, String> {
    net.ready().await?;
    let mut ids = BTreeSet::new();
    let mut cursor = None::<String>;
    let mut seen = BTreeSet::new();
    for _ in 0..20 {
        let mut req =
            endpoint(&net, &node, anthropic, &key, false)?.timeout(Duration::from_secs(18));
        if let Some(last) = &cursor {
            req = req.query(&[(if anthropic { "after_id" } else { "after" }, last)])
        }
        let result = read(req).await?;
        for item in result["data"]
            .as_array()
            .ok_or("无标准目录，可手动输入模型 ID")?
        {
            let id = item["id"].as_str().ok_or("模型 ID 缺失")?;
            if id.is_empty() || id.len() > 1024 || id.contains(&key) || ids.len() >= 20000 {
                return Err("模型目录异常".into());
            }
            ids.insert(id.to_string());
        }
        if result["has_more"] != true {
            return Ok(ids.into_iter().collect());
        }
        let last = result["last_id"].as_str().ok_or("分页信息缺失")?.to_owned();
        if last.is_empty() || last.len() > 2048 || !seen.insert(last.clone()) {
            return Err("无效分页".into());
        }
        cursor = Some(last);
    }
    Err("目录超过 20 页".into())
}

#[derive(Default)]
struct Decoder {
    data: String,
    finished: bool,
    done: bool,
    has_text: bool,
}
impl Decoder {
    fn parse(&mut self, raw: &str, stream: bool) -> Result<Option<String>, String> {
        if raw.trim() == "[DONE]" {
            self.done = true;
            return Ok(None);
        }
        let v: Value = serde_json::from_str(raw).map_err(|_| "回复格式无效")?;
        if !v["error"].is_null() || v["type"] == "error" {
            return Err("模型返回错误，请检查协议与权限".into());
        }
        let choice = &v["choices"][0];
        if !choice["finish_reason"].is_null() {
            self.finished = true
        }
        if v["type"] == "message_stop" {
            self.done = true
        }
        let text = if !stream {
            choice["message"]["content"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    v["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|x| x["text"].as_str())
                        .collect()
                })
        } else {
            choice["delta"]["content"]
                .as_str()
                .or_else(|| v["delta"]["text"].as_str())
                .or_else(|| v["content_block"]["text"].as_str())
                .unwrap_or_default()
                .to_owned()
        };
        if text.is_empty() {
            Ok(None)
        } else {
            self.has_text = true;
            Ok(Some(text))
        }
    }
    fn line(&mut self, line: &str) -> Result<Option<String>, String> {
        if line.is_empty() && !self.data.is_empty() {
            let data = std::mem::take(&mut self.data);
            return self.parse(&data, true);
        }
        if let Some(payload) = line.strip_prefix("data:") {
            self.data.push_str(payload.trim_start());
            self.data.push('\n')
        }
        if line.trim() == "event: error" {
            return Err("模型流返回错误".into());
        }
        Ok(None)
    }
}
async fn stream(req: RequestBuilder, on_text: Channel<String>) -> Result<(), String> {
    let mut res = send(req).await?;
    let mut decoder = Decoder::default();
    let mut pending = Vec::new();
    let mut size = 0;
    let mut json = None;
    let emit = |s: Option<String>| -> Result<(), String> {
        if let Some(t) = s {
            on_text.send(t).map_err(|_| "窗口已关闭")?
        }
        Ok(())
    };
    while let Some(chunk) = res.chunk().await.map_err(|_| "连接中断")? {
        size += chunk.len();
        if size > 16 * 1024 * 1024 {
            return Err("回复超过长度限制".into());
        }
        pending.extend_from_slice(&chunk);
        if json.is_none() {
            json = pending
                .iter()
                .find(|b| !b.is_ascii_whitespace())
                .map(|b| *b == b'{')
        }
        if json != Some(false) {
            continue;
        }
        let mut start = 0;
        for (i, b) in pending.iter().enumerate() {
            if *b == b'\n' {
                let line = std::str::from_utf8(&pending[start..i])
                    .map_err(|_| "文本编码错误")?
                    .trim_end_matches('\r');
                emit(decoder.line(line)?)?;
                start = i + 1;
                if decoder.done {
                    break;
                }
            }
        }
        pending.drain(..start);
        if decoder.done {
            break;
        }
    }
    if !decoder.done {
        let tail = std::str::from_utf8(&pending)
            .map_err(|_| "文本编码错误")?
            .trim_end();
        if json == Some(true) {
            emit(decoder.parse(tail, false)?)?
        } else {
            emit(decoder.line(tail)?)?;
            emit(decoder.line("")?)?;
            if !decoder.done && !decoder.finished {
                return Err("响应未完成".into());
            }
        }
    }
    if !decoder.has_text {
        return Err("没有收到文本回复".into());
    }
    Ok(())
}
#[derive(serde::Serialize, serde::Deserialize)]
pub struct Turn {
    role: String,
    content: String,
}
#[tauri::command]
pub async fn chat(
    net: State<'_, Network>,
    node: String,
    anthropic: bool,
    key: String,
    model: String,
    messages: Vec<Turn>,
    on_text: Channel<String>,
) -> Result<(), String> {
    if model.trim().is_empty()
        || messages.is_empty()
        || messages
            .iter()
            .any(|m| !matches!(m.role.as_str(), "user" | "assistant" | "system"))
    {
        return Err("请检查消息和模型 ID".into());
    }
    let mut body = json!({"stream":true,"model":model,"messages":messages});
    if anthropic {
        body["max_tokens"] = json!(4096)
    }
    let req = endpoint(&net, &node, anthropic, &key, true)?
        .timeout(Duration::from_secs(600))
        .json(&body);
    let (tx, rx) = oneshot::channel();
    {
        let mut active = net.active.lock().unwrap();
        if active.is_some() {
            return Err("请先停止当前生成".into());
        }
        *active = Some(tx);
    }
    let result = tokio::select! {_ = rx=>Err("已停止".into()), r=async{net.ready().await?;stream(req,on_text).await}=>r};
    net.active.lock().unwrap().take();
    result
}
#[tauri::command]
pub fn cancel(net: State<'_, Network>) {
    if let Some(tx) = net.active.lock().unwrap().as_mut() {
        let (empty, _) = oneshot::channel();
        let _ = std::mem::replace(tx, empty).send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn requests() {
        let n = Network::new();
        for (a, s) in [
            (false, "v1/chat/completions"),
            (true, "anthropic/v1/messages"),
        ] {
            let r = endpoint(&n, "custom-1", a, "dummy", true)
                .unwrap()
                .build()
                .unwrap();
            assert_eq!(r.url().as_str(), format!("{BASE}/custom-1/{s}"));
            assert!(r
                .headers()
                .contains_key(if a { "x-api-key" } else { "authorization" }));
        }
        assert!(endpoint(&n, "../bad", false, "dummy", false).is_err());
    }
    #[test]
    fn messages() {
        let mut d = Decoder::default();
        for line in [
            r#"data: {"choices":[{"delta":{"content":"你好"}}]}"#,
            r#"data: {"delta":{"text":"你好"}}"#,
        ] {
            assert!(d.line(line).unwrap().is_none());
            assert_eq!(d.line("").unwrap().unwrap(), "你好");
        }
        assert!(d.parse(r#"{"error":"private"}"#, true).is_err());
        d.parse("[DONE]", true).unwrap();
        assert!(d.done);
    }
}
