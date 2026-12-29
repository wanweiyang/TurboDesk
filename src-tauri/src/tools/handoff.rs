//! Short-lived macOS Terminal rendezvous. No credential or executable comes from argv.
use super::*;
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    io::Read,
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt},
        io::AsRawFd,
        net::{UnixListener, UnixStream},
        process::CommandExt,
    },
    time::{Duration, Instant},
};

const ERROR: &str = "无法建立一次性启动通道，请重新启动。";
const FLAG: &str = "--td-cli-handoff";
const TTL: Duration = Duration::from_secs(30);
#[link(name = "proc")]
extern "C" {
    fn proc_pidpath(pid: i32, buffer: *mut u8, size: u32) -> i32;
}

// Restrict both ends to our own executable. A terminal history entry alone is
// not a credential; the listener accepts one request and expires even on failure.
fn peer(stream: &UnixStream) -> bool {
    let mut pid: i32 = 0;
    let mut size = std::mem::size_of_val(&pid) as libc::socklen_t;
    let mut path = [0u8; 4096];
    // SAFETY: the kernel fills a pid_t (LOCAL_PEERPID) and a bounded path buffer.
    let n = unsafe {
        if libc::getsockopt(
            stream.as_raw_fd(),
            0,
            2,
            (&mut pid as *mut i32).cast(),
            &mut size,
        ) != 0
        {
            return false;
        }
        proc_pidpath(pid, path.as_mut_ptr(), path.len() as u32)
    };
    if n <= 0 {
        return false;
    }
    let Ok(name) = std::ffi::CStr::from_bytes_until_nul(&path) else {
        return false;
    };
    let Ok(other) = fs::metadata(std::ffi::OsStr::from_bytes(name.to_bytes())) else {
        return false;
    };
    env::current_exe()
        .and_then(fs::metadata)
        .is_ok_and(|me| me.dev() == other.dev() && me.ino() == other.ino())
}
struct Socket(PathBuf);
impl Drop for Socket {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("cli"));
        let _ = fs::remove_dir(&self.0);
    }
}
pub(super) fn serve(
    binary: &Path,
    plan: &LaunchPlan,
    tool: &str,
    key: &str,
) -> Result<(PathBuf, Vec<String>)> {
    let exe = env::current_exe().map_err(|_| ERROR)?;
    let mut random = [0u8; 16];
    SystemRandom::new().fill(&mut random).map_err(|_| ERROR)?;
    let id = format!("td-{:032x}", u128::from_le_bytes(random));
    let dir = Path::new("/private/tmp").join(&id);
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .map_err(|_| ERROR)?;
    let socket = Socket(dir);
    let listener = UnixListener::bind(socket.0.join("cli")).map_err(|_| ERROR)?;
    listener.set_nonblocking(true).map_err(|_| ERROR)?;
    let data = serde_json::to_vec(&(tool, binary, &plan.args, key)).map_err(|_| ERROR)?;
    std::thread::Builder::new()
        .spawn(move || {
            let _cleanup = socket;
            let start = Instant::now();
            while start.elapsed() < TTL {
                match listener.accept() {
                    Ok((mut stream, _)) if peer(&stream) => {
                        if stream
                            .set_write_timeout(Some(Duration::from_secs(2)))
                            .is_ok()
                        {
                            let _ = stream.write_all(&data);
                        }
                        break;
                    }
                    Ok(_) => continue,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(25))
                    }
                    Err(_) => break,
                }
            }
        })
        .map_err(|_| ERROR)?;
    Ok((exe, vec![FLAG.into(), id]))
}
fn receive(id: &str) -> Result<()> {
    if id.len() != 35 || !id.starts_with("td-") || !id[3..].bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ERROR.into());
    }
    let stream =
        UnixStream::connect(Path::new("/private/tmp").join(id).join("cli")).map_err(|_| ERROR)?;
    if !peer(&stream) {
        return Err(ERROR.into());
    }
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|_| ERROR)?;
    let mut bytes = Vec::new();
    stream
        .take(65536)
        .read_to_end(&mut bytes)
        .map_err(|_| ERROR)?;
    let (tool, binary, args, key): (String, PathBuf, Vec<String>, String) =
        serde_json::from_slice(&bytes).map_err(|_| ERROR)?;
    let spec = adapter(&tool).ok_or(ERROR)?;
    let home = env::home_dir().ok_or(ERROR)?;
    for name in spec.overrides {
        if let Some(v) = env::var_os(name).filter(|s| !s.is_empty()) {
            if *name == "GROK_HOME" && Path::new(&v) == home.join(".grok") {
                continue;
            }
            return Err(format!("{name} 覆盖了默认配置，未启动。"));
        }
    }
    let _ = Command::new(binary)
        .current_dir(home)
        .args(args)
        .env(spec.credential, key)
        .exec();
    Err("启动目标 CLI 失败，请检查安装位置。".into())
}
pub(crate) fn dispatch() {
    let mut args = env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(FLAG)) {
        return;
    }
    if let Err(error) = receive(
        args.next()
            .as_deref()
            .and_then(|v| v.to_str())
            .unwrap_or(""),
    ) {
        eprintln!("TurboDesk: {error}");
    }
    std::process::exit(1);
}

#[cfg(test)]
#[test]
fn private_one_shot() {
    let (_, args) = serve(
        Path::new("/usr/bin/false"),
        &LaunchPlan::default(),
        "grok",
        "mock-credential",
    )
    .unwrap();
    assert!(!args.join(" ").contains("mock-credential"));
    let path = Path::new("/private/tmp").join(&args[1]).join("cli");
    let mut stream = UnixStream::connect(&path).unwrap();
    assert!(peer(&stream));
    let mut msg = String::new();
    stream.read_to_string(&mut msg).unwrap();
    assert!(msg.contains("mock-credential"));
    assert!(receive("../invalid").is_err());
}
