//! ffmpeg 管理器（Rust 版）：内置 / 按需下载 / 系统 PATH 三种来源。
//! 按需下载版（资源目录没有内置 ffmpeg）在「设置 → 关于 → ffmpeg 管理」里下载或检测 PATH。
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

use crate::state::Core;

const RELEASE_BASE: &str = "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1";
const MISSING_MSG: &str = "未安装 ffmpeg，请前往「设置 → 关于 → ffmpeg 管理」下载，或检测系统 PATH 中的 ffmpeg";

pub struct FfmpegState {
    pub downloading: AtomicBool,
    pub received: AtomicU64,
    pub total: AtomicU64,
    pub last_error: Mutex<Option<String>>,
    pub version_cache: Mutex<Option<(String, String)>>,
}

impl Default for FfmpegState {
    fn default() -> Self {
        Self {
            downloading: AtomicBool::new(false),
            received: AtomicU64::new(0),
            total: AtomicU64::new(0),
            last_error: Mutex::new(None),
            version_cache: Mutex::new(None),
        }
    }
}

impl FfmpegState {
    pub fn is_downloading(&self) -> bool {
        self.downloading.load(Ordering::Relaxed)
    }
}

fn exe_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    }
}

/// 当前平台对应的下载资产与解压后二进制 sha256（来源：ffmpeg-static b6.1.1 release digest）
fn asset_for_current() -> Option<(&'static str, &'static str)> {
    let platform = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86") {
        "ia32"
    } else {
        ""
    };
    match (platform, arch) {
        ("win32", "x64") => Some(("ffmpeg-win32-x64.gz", "04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00")),
        ("linux", "x64") => Some(("ffmpeg-linux-x64.gz", "e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99")),
        ("linux", "arm64") => Some(("ffmpeg-linux-arm64.gz", "6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce")),
        ("linux", "arm") => Some(("ffmpeg-linux-arm.gz", "0afba4a11110e6e402053e0fc14c33a7eb207d7a588688ae87dba471a0f06c71")),
        ("linux", "ia32") => Some(("ffmpeg-linux-ia32.gz", "c6472eb993612db72ca50893a34137ba11173e60a1a4c028d4660a3f755d2490")),
        ("darwin", "x64") => Some(("ffmpeg-darwin-x64.gz", "ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894")),
        ("darwin", "arm64") => Some(("ffmpeg-darwin-arm64.gz", "a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584")),
        _ => None,
    }
}

pub fn bundled_path(resource_dir: &Path) -> Option<PathBuf> {
    let p = resource_dir.join("ffmpeg").join(exe_name());
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

pub fn is_managed(resource_dir: &Path) -> bool {
    if let Ok(mode) = std::env::var("BILIMUSIC_FFMPEG_MODE") {
        if mode == "ondemand" {
            return true;
        }
        if mode == "bundled" {
            return false;
        }
    }
    bundled_path(resource_dir).is_none()
}

pub fn ffmpeg_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("ffmpeg")
}

pub fn downloaded_path(data_dir: &Path) -> PathBuf {
    ffmpeg_dir(data_dir).join(exe_name())
}

fn state_file(data_dir: &Path) -> PathBuf {
    ffmpeg_dir(data_dir).join("state.json")
}

fn read_saved_path(data_dir: &Path) -> Option<PathBuf> {
    let raw = std::fs::read_to_string(state_file(data_dir)).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let p = v.get("path").and_then(|x| x.as_str())?;
    let pb = PathBuf::from(p);
    if pb.is_file() {
        Some(pb)
    } else {
        None
    }
}

fn save_path_state(data_dir: &Path, path: &Path) -> std::io::Result<()> {
    let dir = ffmpeg_dir(data_dir);
    std::fs::create_dir_all(&dir)?;
    let v = json!({ "source": "path", "path": path.to_string_lossy() });
    std::fs::write(state_file(data_dir), serde_json::to_string_pretty(&v).unwrap_or_default())
}

/// 运行 `ffmpeg -version` 取首行版本串（带 3 秒超时）。
pub fn version_of(path: &Path) -> String {
    let p = path.to_path_buf();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut cmd = std::process::Command::new(&p);
        cmd.arg("-version");
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .stdin(std::process::Stdio::null());
        let out = match cmd.output() {
            Ok(out) => {
                let text = String::from_utf8_lossy(&out.stdout);
                text.lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(120)
                    .collect::<String>()
            }
            Err(_) => String::new(),
        };
        let _ = tx.send(out);
    });
    rx.recv_timeout(std::time::Duration::from_secs(3))
        .unwrap_or_default()
}

/// 解析当前可用的 ffmpeg：内置 → 已下载 → 已检测的 PATH 路径。
pub fn resolve(core: &Core, resource_dir: &Path) -> Option<(String, PathBuf)> {
    if let Some(p) = bundled_path(resource_dir) {
        if !is_managed(resource_dir) {
            return Some(("bundled".to_string(), p));
        }
    }
    let dl = downloaded_path(&core.data_dir);
    if dl.is_file() {
        return Some(("downloaded".to_string(), dl));
    }
    if let Some(p) = read_saved_path(&core.data_dir) {
        return Some(("path".to_string(), p));
    }
    if !is_managed(resource_dir) {
        if let Some(p) = bundled_path(resource_dir) {
            return Some(("bundled".to_string(), p));
        }
    }
    None
}

pub async fn ensure(core: &Core, resource_dir: &Path) -> Result<PathBuf, String> {
    match resolve(core, resource_dir) {
        Some((_, p)) => Ok(p),
        None => Err(MISSING_MSG.to_string()),
    }
}

pub fn status_json(core: &Core, resource_dir: &Path) -> Value {
    let managed = is_managed(resource_dir);
    let resolved = resolve(core, resource_dir);
    let downloading = core.ffmpeg.is_downloading();
    let received = core.ffmpeg.received.load(Ordering::Relaxed);
    let total = core.ffmpeg.total.load(Ordering::Relaxed);
    let error = core.ffmpeg.last_error.lock().ok().and_then(|g| g.clone()).unwrap_or_default();
    let (source, path, version) = match &resolved {
        Some((src, p)) => {
            let ps = p.to_string_lossy().to_string();
            let cached = core
                .ffmpeg
                .version_cache
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .filter(|(cached_path, _)| *cached_path == ps);
            let ver = match cached {
                Some((_, v)) => v,
                None => {
                    let v = version_of(p);
                    if let Ok(mut g) = core.ffmpeg.version_cache.lock() {
                        *g = Some((ps.clone(), v.clone()));
                    }
                    v
                }
            };
            (src.clone(), ps, ver)
        }
        None => (String::new(), String::new(), String::new()),
    };
    json!({
        "managed": managed,
        "ready": resolved.is_some(),
        "source": source,
        "path": path,
        "version": version,
        "downloading": downloading,
        "received": received,
        "total": total,
        "percent": if total > 0 { (received * 100 / total) as u32 } else { 0 },
        "error": error
    })
}

fn emit_progress(app: &AppHandle, received: u64, total: u64, phase: &str) {
    let percent = if total > 0 { (received * 100 / total) as u32 } else { 0 };
    let _ = app.emit(
        "ffmpeg:progress",
        json!({ "received": received, "total": total, "percent": percent, "phase": phase }),
    );
}

/// 下载 ffmpeg（b6.1.1 静态构建 .gz → 解压 → sha256 校验 → 原子写入用户目录）
pub async fn download(app: &AppHandle, core: &Core, resource_dir: &Path) -> Result<Value, String> {
    if core.ffmpeg.downloading.swap(true, Ordering::SeqCst) {
        return Ok(status_json(core, resource_dir));
    }
    let result = download_inner(app, core).await;
    core.ffmpeg.downloading.store(false, Ordering::SeqCst);
    match result {
        Ok(()) => {
            if let Ok(mut g) = core.ffmpeg.last_error.lock() {
                *g = None;
            }
            emit_progress(app, core.ffmpeg.total.load(Ordering::Relaxed), core.ffmpeg.total.load(Ordering::Relaxed), "done");
            Ok(status_json(core, resource_dir))
        }
        Err(e) => {
            if let Ok(mut g) = core.ffmpeg.last_error.lock() {
                *g = Some(e.clone());
            }
            emit_progress(app, 0, 0, "error");
            Err(e)
        }
    }
}

async fn download_inner(app: &AppHandle, core: &Core) -> Result<(), String> {
    let (asset, expected_sha) = asset_for_current().ok_or_else(|| "当前平台/架构没有可用的 ffmpeg 下载包".to_string())?;
    let url = format!("{}/{}", RELEASE_BASE, asset);
    let resp = core
        .http_long
        .get(&url)
        .header("User-Agent", "BiliMusic")
        .send()
        .await
        .map_err(|e| format!("下载 ffmpeg 失败：{}", e))?;
    if !resp.status().is_success() {
        return Err(format!("下载 ffmpeg 失败：HTTP {}", resp.status().as_u16()));
    }
    let total = resp.content_length().unwrap_or(0);
    core.ffmpeg.total.store(total, Ordering::Relaxed);
    core.ffmpeg.received.store(0, Ordering::Relaxed);
    emit_progress(app, 0, total, "downloading");
    let mut gz: Vec<u8> = Vec::with_capacity(total as usize);
    let mut stream = resp.bytes_stream();
    use futures_util::StreamExt;
    let mut last_emit = std::time::Instant::now();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("下载 ffmpeg 中断：{}", e))?;
        gz.extend_from_slice(&chunk);
        let received = gz.len() as u64;
        core.ffmpeg.received.store(received, Ordering::Relaxed);
        if last_emit.elapsed().as_millis() >= 200 {
            emit_progress(app, received, total, "downloading");
            last_emit = std::time::Instant::now();
        }
    }
    emit_progress(app, gz.len() as u64, total, "verifying");
    // 解压 .gz
    use std::io::Read;
    let mut decoder = flate2::read::GzDecoder::new(&gz[..]);
    let mut bin: Vec<u8> = Vec::new();
    decoder
        .read_to_end(&mut bin)
        .map_err(|e| format!("解压 ffmpeg 失败：{}", e))?;
    let digest = Sha256::digest(&bin);
    let got = hex::encode(digest);
    if !got.eq_ignore_ascii_case(expected_sha) {
        return Err(format!("ffmpeg 校验失败（sha256 不匹配：{}）", got));
    }
    let dir = ffmpeg_dir(&core.data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let target = downloaded_path(&core.data_dir);
    let tmp = dir.join(format!("{}.tmp", exe_name()));
    std::fs::write(&tmp, &bin).map_err(|e| format!("写入 ffmpeg 失败：{}", e))?;
    // 与 Electron 版一致：Unix 下写盘后默认 0644，不加可执行位会导致 spawn ffmpeg 直接 PermissionDenied
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&tmp)
            .map_err(|e| format!("设置 ffmpeg 可执行权限失败：{}", e))?
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&tmp, perms)
            .map_err(|e| format!("设置 ffmpeg 可执行权限失败：{}", e))?;
    }
    if target.exists() {
        let _ = std::fs::remove_file(&target);
    }
    std::fs::rename(&tmp, &target).map_err(|e| format!("保存 ffmpeg 失败：{}", e))?;
    if let Ok(mut g) = core.ffmpeg.version_cache.lock() {
        *g = None;
    }
    Ok(())
}

/// 检测系统 PATH 中的 ffmpeg：找到可执行文件并验证 `-version` 可运行，保存其路径。
pub async fn detect_path(app: &AppHandle, core: &Core, resource_dir: &Path) -> Result<Value, String> {
    let exe = exe_name();
    let path_env = std::env::var_os("PATH").unwrap_or_default();
    let mut found: Option<PathBuf> = None;
    for dir in std::env::split_paths(&path_env) {
        let cand = dir.join(exe);
        if cand.is_file() {
            let v = version_of(&cand);
            if !v.is_empty() {
                found = Some(cand);
                break;
            }
        }
    }
    match found {
        Some(p) => {
            save_path_state(&core.data_dir, &p).map_err(|e| format!("保存 PATH 结果失败：{}", e))?;
            if let Ok(mut g) = core.ffmpeg.version_cache.lock() {
                *g = None;
            }
            let _ = app.emit("ffmpeg:progress", json!({ "phase": "done" }));
            Ok(status_json(core, resource_dir))
        }
        None => Err("未在系统 PATH 中找到可用的 ffmpeg".to_string()),
    }
}

/// 清除已下载文件与 PATH 记录。
pub fn reset(core: &Core, resource_dir: &Path) -> Result<Value, String> {
    let _ = std::fs::remove_file(downloaded_path(&core.data_dir));
    let _ = std::fs::remove_file(state_file(&core.data_dir));
    if let Ok(mut g) = core.ffmpeg.version_cache.lock() {
        *g = None;
    }
    if let Ok(mut g) = core.ffmpeg.last_error.lock() {
        *g = None;
    }
    Ok(status_json(core, resource_dir))
}

