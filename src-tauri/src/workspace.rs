use serde_json::{json, Value};
use std::{
    fs::OpenOptions,
    io::Write,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

fn main_only(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主窗口允许此操作".into());
    }
    Ok(())
}

fn export(dir: &Path, name: &str, text: &str) -> Result<String, String> {
    let ext = name.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
    if !matches!(ext, "json" | "txt" | "csv" | "md") || text.len() > 12 * 1024 * 1024 {
        return Err("不支持的导出格式或大小".into());
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "系统时间错误")?
        .as_millis();
    let file = dir.join(format!("TurboDesk-{stamp}.{ext}"));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&file).map_err(|_| "无法创建导出文件")?;
    f.write_all(text.as_bytes())
        .and_then(|_| f.sync_all())
        .map_err(|_| "写入导出文件失败")?;
    Ok(file.display().to_string())
}
#[tauri::command]
pub fn export_text(
    window: tauri::WebviewWindow,
    filename: String,
    text: String,
) -> Result<String, String> {
    main_only(&window)?;
    export(
        &window.path().download_dir().map_err(|_| "找不到下载目录")?,
        &filename,
        &text,
    )
}

fn clean_list(items: &Value) -> Result<Value, String> {
    let rows = items.as_array().ok_or("备份格式无效")?;
    if rows.len() > 32 {
        return Err("服务商数量超限".into());
    }
    let result:Vec<_>=rows.iter().map(|p|json!({"name":p["name"],"openai":p["openai"],"anthropic":p["anthropic"],"keepalive":p["keepalive"]})).collect();
    Ok(json!(result))
}
#[tauri::command]
pub async fn backup_config(window: tauri::WebviewWindow) -> Result<String, String> {
    main_only(&window)?;
    let snapshot = crate::settings(None).await?;
    let data =
        json!({"schema":"turbodesk.providers.1","providers":clean_list(&snapshot["providers"])?});
    export_text(
        window,
        "providers.json".into(),
        serde_json::to_string_pretty(&data).map_err(|_| "备份失败")?,
    )
}
#[tauri::command]
pub async fn restore_config(
    window: tauri::WebviewWindow,
    backup: Value,
    version: String,
) -> Result<Value, String> {
    main_only(&window)?;
    if backup["schema"] != "turbodesk.providers.1" {
        return Err("不是 TurboDesk 服务商备份".into());
    }
    crate::settings(Some(
        json!({"action":"restore","version":version,"import":clean_list(&backup["providers"])?}),
    ))
    .await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn whitelist() {
        let clean=clean_list(&json!([{"id":"old","key":"private","proxy":{"username":"secret"},"openai":"https://example.com"}])).unwrap();
        assert!(clean[0].get("id").is_none());
        assert!(!clean.to_string().contains("private"));
        assert!(!clean.to_string().contains("secret"));
    }
}
