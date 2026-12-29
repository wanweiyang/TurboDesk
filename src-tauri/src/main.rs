#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
mod client;
mod provider_keys;
mod island;
mod tools;
mod update;
mod workspace;
use client::Network;
use serde_json::Value;
use std::{
    io::Write,
    process::{Child, Command, Stdio},
    sync::Mutex,
};
use tauri::{menu::MenuBuilder, tray::TrayIconBuilder, Manager};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_clipboard_manager::ClipboardExt;

fn gateway() -> Result<Command, String> {
    let exe = std::env::current_exe().map_err(|_| "找不到应用目录")?;
    let path = exe.with_file_name(format!("turbodesk-gateway{}", std::env::consts::EXE_SUFFIX));
    if !path.is_file() {
        return Err("找不到配套网关，请重新安装 TurboDesk".into());
    }
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.stdin(Stdio::piped()).stderr(Stdio::null());
    Ok(cmd)
}
struct Sidecar(Mutex<Option<Child>>);
impl Sidecar {
    fn start(&self) -> Result<(), String> {
        let mut child = self.0.lock().unwrap();
        if let Some(process) = child.as_mut() {
            if matches!(process.try_wait(), Ok(None)) {
                return Ok(());
            }
        }
        *child = Some(
            gateway()?
                .arg("--sidecar")
                .stdout(Stdio::null())
                .spawn()
                .map_err(|_| "网关启动失败")?,
        );
        Ok(())
    }
    fn stop(&self) {
        if let Some(mut process) = self.0.lock().unwrap().take() {
            drop(process.stdin.take());
            let _ = process.wait();
        }
    }
}
// Only server-defined subcommands; request bodies use anonymous pipes, not argv.
fn configuration(change: Value) -> Result<Value, String> {
    static WRITER: Mutex<()> = Mutex::new(());
    let _guard = WRITER.lock().map_err(|_| "配置锁异常")?;
    helper("--settings", change)
}
fn helper(command: &'static str, change: Value) -> Result<Value, String> {
    let data = serde_json::to_vec(&change).map_err(|_| "配置无效")?;
    if data.len() > 256 * 1024 {
        return Err("配置过长".into());
    }
    let mut p = gateway()?
        .arg(command)
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| "无法启动配置服务")?;
    let written = p.stdin.take().unwrap().write_all(&data);
    let out = p.wait_with_output().map_err(|_| "配置服务异常")?;
    if written.is_err() || !out.status.success() {
        return Err("无法保存或读取配置".into());
    }
    let res: Value = serde_json::from_slice(&out.stdout).map_err(|_| "配置服务响应无效")?;
    if let Some(msg) = res["error"].as_str() {
        return Err(msg.into());
    }
    Ok(res)
}
#[tauri::command]
async fn discover_models(window: tauri::WebviewWindow, request: Value) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("仅主窗口可以查询目录".into());
    }
    static BUSY: Mutex<()> = Mutex::new(());
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = BUSY
            .try_lock()
            .map_err(|_| "上次目录查询还未结束，请稍后再试")?;
        helper("--discover", request)
    })
    .await
    .map_err(|_| "目录查询失败")?
}
#[tauri::command]
async fn compare_routes(
    id: String,
    version: String,
    host: String,
    port: u16,
) -> Result<Value, String> {
    static BUSY: Mutex<()> = Mutex::new(());
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = BUSY.try_lock().map_err(|_| "正在测速，请稍后再试")?;
        helper(
            "--compare",
            serde_json::json!({"id":id,"version":version,"host":host,"port":port}),
        )
    })
    .await
    .map_err(|_| "测速未完成")?
}
#[tauri::command]
async fn settings(change: Option<Value>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || configuration(change.unwrap_or(Value::Null)))
        .await
        .map_err(|_| "配置操作未完成")?
}
#[tauri::command]
fn copy(app: tauri::AppHandle, text: String) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|_| "复制失败".into())
}
#[tauri::command]
fn autostart(app: tauri::AppHandle, enabled: Option<bool>) -> Result<bool, String> {
    let item = app.autolaunch();
    if let Some(on) = enabled {
        if on { item.enable() } else { item.disable() }
            .map_err(|_| "无法修改登录自启，请检查系统权限")?
    }
    item.is_enabled().map_err(|_| "无法检查登录自启".into())
}
#[tauri::command]
fn quit(app: tauri::AppHandle) {
    app.exit(0)
}
#[tauri::command]
async fn legacy_key(node: String) -> Result<String, String> {
    if !client::valid_id(&node) {
        return Err("无效节点".into());
    }
    #[cfg(target_os = "macos")]
    {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use sha2::{Digest, Sha256};
        tauri::async_runtime::spawn_blocking(move || {
            let account = if matches!(node.as_str(), "crs" | "ohmytoken") {
                node
            } else {
                let snapshot = configuration(Value::Null)?;
                let entry = snapshot["providers"]
                    .as_array()
                    .and_then(|list| list.iter().find(|p| p["id"] == node))
                    .ok_or("服务商不存在")?;
                let endpoints = format!(
                    "{}\n{}",
                    entry["openai"].as_str().unwrap_or_default(),
                    entry["anthropic"].as_str().unwrap_or_default()
                );
                format!(
                    "{}:{}",
                    node,
                    STANDARD.encode(Sha256::digest(endpoints.as_bytes()))
                )
            };
            let out = Command::new("/usr/bin/security")
                .args([
                    "find-generic-password",
                    "-s",
                    "com.taku.TurboDesk.provider",
                    "-a",
                    &account,
                    "-w",
                ])
                .output()
                .map_err(|_| "钥匙串不可用")?;
            if !out.status.success() {
                return Err("旧版钥匙串无记录或未授权".to_string());
            }
            Ok(String::from_utf8(out.stdout)
                .map_err(|_| "旧记录格式异常")?
                .trim_end()
                .to_owned())
        })
        .await
        .map_err(|_| "读取操作未完成")?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("仅用于迁移旧 macOS 钥匙串".into())
    }
}
fn show(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}
fn main() {
    #[cfg(target_os = "macos")]
    tools::handoff::dispatch();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .arg("--minimized")
                .build(),
        )
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(Network::new())
        .manage(Sidecar(Mutex::new(None)))
        .setup(|app| {
            let menu = MenuBuilder::new(app)
                .text("show", "打开 TurboDesk")
                .separator()
                .text("quit", "退出 TurboDesk")
                .build()?;
            TrayIconBuilder::with_id("turbodesk")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .tooltip("TurboDesk")
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => show(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            if std::env::args().any(|v| v == "--minimized") {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            // An already-running LaunchAgent owns its port. The sidecar exits on bind
            // failure, and quit only drains the process started by this instance.
            app.state::<Sidecar>().start()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            tools::tools,
            update::update_status,
            update::update_check,
            update::update_install,
            update::update_releases,
            island::island,
            island::transcribe,
            workspace::export_text,
            workspace::restore_config,
            workspace::backup_config,
            client::router,
            client::usage,
            settings,
            provider_keys::provider_keys,
            discover_models,
            compare_routes,
            copy,
            autostart,
            quit,
            legacy_key,
            client::metrics,
            client::probe,
            client::models,
            client::chat,
            client::cancel
        ])
        .build(tauri::generate_context!())
        .expect("TurboDesk initialization");
    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => show(app),
        tauri::RunEvent::Exit => app.state::<Sidecar>().stop(),
        _ => {}
    });
}
