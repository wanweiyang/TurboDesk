//! Opt-in updater. Only the build can select the HTTPS origin and Ed25519 key.
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, Url};
use ring::{rand::SecureRandom, signature};
use semver::Version;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env::consts::{ARCH, OS},
    fs,
    io::Write,
    path::Path,
    process::Command,
    time::Duration,
};
use tauri::Manager;

type Result<T> = std::result::Result<T, String>;
const RELEASES: &str = "https://github.com/wanweiyang/TurboDesk/releases";
const LIMIT: u64 = 512 * 1024 * 1024;
const UNCONFIGURED: &str = "此版本未配置有效的签名更新源或公钥。";
const INVALID: &str = "更新清单无效或不适用于当前平台。";
const NETWORK: &str = "无法读取更新源，请检查网络或稍后重试。";
const DISK: &str = "无法保存更新包，请检查可用空间与应用缓存权限。";

fn main_only(window: &tauri::WebviewWindow) -> Result<()> {
    if window.label() != "main" {
        return Err("仅主窗口可管理更新。".into());
    }
    Ok(())
}

struct Feed {
    base: Url,
    key: [u8; 32],
}
impl Feed {
    fn configured() -> Result<Self> {
        Self::parse(
            option_env!("TURBODESK_UPDATE_BASE_URL").unwrap_or_default(),
            option_env!("TURBODESK_UPDATE_PUBLIC_KEY").unwrap_or_default(),
        )
    }
    fn parse(base: &str, key: &str) -> Result<Self> {
        let base = Url::parse(base).map_err(|_| UNCONFIGURED)?;
        if base.scheme() != "https"
            || base.host_str().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
            || !base.path().ends_with('/')
        {
            return Err(UNCONFIGURED.into());
        }
        let key = STANDARD
            .decode(key)
            .map_err(|_| UNCONFIGURED)?
            .try_into()
            .map_err(|_| UNCONFIGURED)?;
        Ok(Self { base, key })
    }
    fn verify(&self, payload: &[u8], sig: &[u8]) -> Result<()> {
        signature::UnparsedPublicKey::new(&signature::ED25519, self.key)
            .verify(payload, sig)
            .map_err(|_| "更新签名验证失败，已阻止更新。".into())
    }
    async fn get(&self, file: &str, seconds: u64) -> Result<reqwest::Response> {
        let client = Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(seconds))
            .build()
            .map_err(|_| NETWORK)?;
        let response = client
            .get(self.base.join(file).map_err(|_| INVALID)?)
            .send()
            .await
            .map_err(|_| NETWORK)?;
        if response.status() != reqwest::StatusCode::OK {
            return Err(format!(
                "更新源不可用（HTTP {}），不接受重定向。",
                response.status().as_u16()
            ));
        }
        Ok(response)
    }
    async fn latest(&self) -> Result<Release> {
        let mut response = self.get(&format!("{OS}-{ARCH}.json"), 20).await?;
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
            if data.len() + chunk.len() > 16384 {
                return Err(INVALID.into());
            }
            data.extend_from_slice(&chunk);
        }
        let signed: Envelope = serde_json::from_slice(&data).map_err(|_| INVALID)?;
        let payload = STANDARD.decode(signed.payload).map_err(|_| INVALID)?;
        let sig = STANDARD.decode(signed.signature).map_err(|_| INVALID)?;
        self.verify(&payload, &sig)?;
        Release::parse(&payload)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Release {
    product: String,
    target: String,
    version: String,
    size: u64,
    sha256: String,
}
impl Release {
    fn parse(payload: &[u8]) -> Result<Self> {
        let r: Self = serde_json::from_slice(payload).map_err(|_| INVALID)?;
        let v = Version::parse(&r.version).map_err(|_| INVALID)?;
        if r.product != "TurboDesk"
            || r.target != format!("{OS}-{ARCH}")
            || !v.pre.is_empty()
            || !v.build.is_empty()
            || !(1..=LIMIT).contains(&r.size)
            || r.sha256.len() != 64
            || !r
                .sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(INVALID.into());
        }
        Ok(r)
    }
    fn newer(&self, current: &Version) -> Result<bool> {
        Ok(Version::parse(&self.version)
            .map_err(|_| INVALID)?
            .cmp_precedence(current)
            .is_gt())
    }
    fn filename(&self) -> String {
        let ext = match OS {
            "windows" => "exe",
            "macos" => "dmg",
            _ => "deb",
        };
        format!("TurboDesk-{}-{}.{ext}", self.version, self.target)
    }
    fn approve(&self, current: &Version, version: &str, sha256: &str) -> Result<()> {
        if !self.newer(current)? || version != self.version || sha256 != self.sha256 {
            return Err("版本或安装包已变化，请重新检查更新。".into());
        }
        Ok(())
    }
}

#[tauri::command]
pub fn update_status(window: tauri::WebviewWindow) -> Result<Value> {
    main_only(&window)?;
    let feed = Feed::configured();
    Ok(
        json!({"current":window.package_info().version.to_string(), "configured":feed.is_ok(), "reason":feed.err()}),
    )
}
#[tauri::command]
pub async fn update_check(window: tauri::WebviewWindow) -> Result<Value> {
    main_only(&window)?;
    let r = Feed::configured()?.latest().await?;
    Ok(
        json!({"available":r.newer(&window.package_info().version)?, "version":r.version, "size":r.size, "sha256":r.sha256}),
    )
}

// A new private directory for every download. Never open a pre-existing file.
fn staging(cache: &Path) -> Result<std::path::PathBuf> {
    let mut random = [0u8; 16];
    ring::rand::SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| DISK)?;
    let dir = cache.join(format!("update-{:032x}", u128::from_be_bytes(random)));
    fs::create_dir_all(cache).map_err(|_| DISK)?;
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    builder.create(&dir).map_err(|_| DISK)?;
    Ok(dir)
}
fn verify_file(path: &Path, release: &Release) -> Result<()> {
    let mut file = fs::File::open(path).map_err(|_| DISK)?;
    let mut digest = Sha256::new();
    let size = std::io::copy(&mut file, &mut digest).map_err(|_| DISK)?;
    if size != release.size || format!("{:x}", digest.finalize()) != release.sha256 {
        return Err("安装包完整性校验失败，已阻止安装。".into());
    }
    Ok(())
}
fn launch(cmd: &mut Command, error: &str) -> Result<()> {
    let mut child = cmd.spawn().map_err(|_| error.to_owned())?;
    // Reap short-lived desktop openers without waiting for an interactive installer.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
fn handoff(path: &Path) -> Result<()> {
    #[cfg(target_os = "windows")]
    let mut cmd = Command::new(path);
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new(if OS == "macos" {
            "/usr/bin/open"
        } else {
            "/usr/bin/xdg-open"
        });
        c.arg(path);
        c
    };
    launch(&mut cmd, "无法打开已验证的安装包。")
}
#[tauri::command]
pub async fn update_install(
    window: tauri::WebviewWindow,
    version: String,
    sha256: String,
) -> Result<()> {
    static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    main_only(&window)?;
    let _guard = INSTALL.try_lock().map_err(|_| "更新正在进行中。")?;
    let feed = Feed::configured()?;
    let release = feed.latest().await?;
    release.approve(&window.package_info().version, &version, &sha256)?;
    let name = release.filename();
    let mut response = feed.get(&name, 600).await?;
    if response.content_length().is_some_and(|n| n != release.size) {
        return Err(INVALID.into());
    }
    let dir = staging(&window.path().app_cache_dir().map_err(|_| DISK)?)?;
    let path = dir.join(name);
    let result = async {
        let mut file = fs::File::create_new(&path).map_err(|_| DISK)?;
        let mut remaining = release.size;
        while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
            remaining = remaining.checked_sub(chunk.len() as u64).ok_or(INVALID)?;
            file.write_all(&chunk).map_err(|_| DISK)?;
        }
        file.sync_all().map_err(|_| DISK)?;
        drop(file);
        let verified = path.clone();
        tauri::async_runtime::spawn_blocking(move || {
            verify_file(&verified, &release)?;
            handoff(&verified)
        })
        .await
        .map_err(|_| "安装包验证未完成。")?
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_file(path);
        let _ = fs::remove_dir(dir);
    }
    result
}
#[tauri::command]
pub fn update_releases(window: tauri::WebviewWindow) -> Result<()> {
    main_only(&window)?;
    #[cfg(target_os = "windows")]
    let opener =
        std::path::PathBuf::from(std::env::var_os("SystemRoot").ok_or("无法定位系统目录。")?)
            .join("explorer.exe");
    #[cfg(not(target_os = "windows"))]
    let opener = if OS == "macos" {
        "/usr/bin/open"
    } else {
        "/usr/bin/xdg-open"
    };
    launch(Command::new(opener).arg(RELEASES), "无法打开浏览器。")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }
    #[test]
    fn requires_https_and_valid_signature() {
        // RFC 8032 §7.1 TEST 2: public verification vector only, no signing key.
        let key = STANDARD.encode(bytes(
            "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
        ));
        let mut sig = bytes(concat!(
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da",
            "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"
        ));
        for url in [
            "http://example.invalid/",
            "https://example.invalid/?token=a",
            "https://x@example.invalid/",
            "file:///tmp/",
            "https://example.invalid/no-slash",
        ] {
            assert!(Feed::parse(url, &key).is_err());
        }
        assert!(Feed::parse("https://example.invalid/", "").is_err());
        let feed = Feed::parse("https://example.invalid/", &key).unwrap();
        feed.verify(b"r", &sig).unwrap();
        assert!(feed.verify(b"s", &sig).is_err());
        sig[0] ^= 1;
        assert!(feed.verify(b"r", &sig).is_err());
    }
    #[test]
    fn pins_target_version_and_artifact() {
        let payload = json!({"product":"TurboDesk", "target":format!("{OS}-{ARCH}"), "version":"1.10.0", "size":3, "sha256":format!("{:x}", Sha256::digest(b"abc"))});
        let release = Release::parse(payload.to_string().as_bytes()).unwrap();
        let current = Version::parse("1.9.0").unwrap();
        release
            .approve(&current, "1.10.0", &release.sha256)
            .unwrap();
        assert!(release
            .approve(&current, "1.11.0", &release.sha256)
            .is_err());
        assert!(release.approve(&current, "1.10.0", "wrong").is_err());
        assert!(!release.newer(&Version::parse("1.10.0").unwrap()).unwrap());
        assert!(!release.newer(&Version::parse("2.0.0").unwrap()).unwrap());
        for (key, value) in [
            ("version", json!("../evil")),
            ("version", json!("1.11.0-beta")),
            ("target", json!("other")),
            ("size", json!(LIMIT + 1)),
            ("product", json!("other")),
            ("url", json!("https://other.invalid/")),
        ] {
            let mut invalid = payload.clone();
            invalid[key] = value;
            assert!(Release::parse(invalid.to_string().as_bytes()).is_err());
        }
        let dir = staging(&std::env::temp_dir()).unwrap();
        let path = dir.join("mock.bin");
        fs::write(&path, b"abc").unwrap();
        verify_file(&path, &release).unwrap();
        fs::write(&path, b"xyz").unwrap();
        assert!(verify_file(&path, &release).is_err());
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
