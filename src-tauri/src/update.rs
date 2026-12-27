//! Rust 版应用内自动更新：
//! GitHub API 检查最新版 → 按当前变体匹配安装包（rust-ondemand / rust-ffmpeg）→
//! 带进度下载 → SHA-256 校验（GitHub release asset digest）→ 退出时静默安装。
//! 与 electron-updater 同级完整性（HTTPS + GitHub + 哈希校验），不依赖签名基础设施。
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use crate::state::{Core, BILI_UA};

const REPO_API_LATEST: &str = "https://api.github.com/repos/SaiErOscar/BiliMusic/releases/latest";

pub struct PendingUpdate {
    pub version: String,
    pub path: PathBuf,
}

struct UpdateInner {
    checking: AtomicBool,
    pending: Mutex<Option<PendingUpdate>>,
    received: AtomicU64,
    total: AtomicU64,
}

fn inner() -> &'static UpdateInner {
    static INNER: OnceLock<UpdateInner> = OnceLock::new();
    INNER.get_or_init(|| UpdateInner {
        checking: AtomicBool::new(false),
        pending: Mutex::new(None),
        received: AtomicU64::new(0),
        total: AtomicU64::new(0),
    })
}

fn emit(app: &AppHandle, event: Value) {
    let _ = app.emit("updater:event", event);
}

/// 当前安装变体对应的安装包名后缀：含 ffmpeg 版更新到含 ffmpeg 包，按需版更新到按需包。
fn variant_suffix(app: &AppHandle, core: &Core) -> &'static str {
    let res_dir = app.path().resource_dir().unwrap_or_else(|_| core.data_dir.clone());
    if crate::ffmpeg::bundled_path(&res_dir).is_some() && !crate::ffmpeg::is_managed(&res_dir) {
        "-rust-ffmpeg"
    } else {
        "-rust-ondemand"
    }
}

pub async fn check(app: &AppHandle, core: &Core, manual: bool) {
    if inner().checking.swap(true, Ordering::SeqCst) {
        return;
    }
    let result = check_inner(app, core, manual).await;
    inner().checking.store(false, Ordering::SeqCst);
    if let Err(e) = result {
        // 后台静默检查失败不打扰用户；手动检查必须给反馈
        if manual {
            emit(app, json!({ "type": "error", "message": e }));
        } else {
            eprintln!("[update] 后台检查失败：{}", e);
        }
    }
}

async fn check_inner(app: &AppHandle, core: &Core, manual: bool) -> Result<(), String> {
    let current = env!("CARGO_PKG_VERSION");
    if manual {
        emit(app, json!({ "type": "checking" }));
    }
    let resp = core
        .http
        .get(REPO_API_LATEST)
        .header("User-Agent", BILI_UA)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("检查更新失败：{}", e))?;
    if !resp.status().is_success() {
        return Err(format!("检查更新失败：HTTP {}", resp.status().as_u16()));
    }
    let rel: Value = resp.json().await.map_err(|e| format!("检查更新失败：{}", e))?;
    let latest = rel
        .get("tag_name")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .trim_start_matches('v')
        .to_string();
    if latest.is_empty() || !crate::commands::semver_gt(&latest, current) {
        if manual {
            emit(app, json!({ "type": "up-to-date", "version": current }));
        }
        return Ok(());
    }
    // 在 latest release 的 assets 里找当前变体的 Windows x64 安装包
    let want = format!("BiliMusic-Setup-{}-x64{}.exe", latest, variant_suffix(app, core));
    let assets = rel.get("assets").and_then(|a| a.as_array()).cloned().unwrap_or_default();
    let Some(asset) = assets
        .iter()
        .find(|a| a.get("name").and_then(|n| n.as_str()) == Some(want.as_str()))
    else {
        return Err(format!(
            "发现新版本 v{}，但该 Release 缺少当前变体的安装包（{}）。请到 GitHub Release 页手动下载。",
            latest, want
        ));
    };
    let url = asset
        .get("browser_download_url")
        .and_then(|u| u.as_str())
        .unwrap_or("")
        .to_string();
    let size = asset.get("size").and_then(|s| s.as_u64()).unwrap_or(0);
    let expected = asset
        .get("digest")
        .and_then(|d| d.as_str())
        .and_then(|d| d.strip_prefix("sha256:"))
        .unwrap_or("")
        .to_string();
    if url.is_empty() || expected.is_empty() {
        return Err("发现新版本，但 Release 资产缺少下载地址或校验值".to_string());
    }
    emit(app, json!({ "type": "available", "version": latest, "notes": "" }));

    // 下载到 data_dir/update/（.part → 校验 → 改名）
    let dir = core.data_dir.join("update");
    std::fs::create_dir_all(&dir).map_err(|e| format!("准备更新目录失败：{}", e))?;
    let part = dir.join(format!("{}.part", want));
    let final_path = dir.join(&want);
    let resp = core
        .http_long
        .get(&url)
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|e| format!("下载更新失败：{}", e))?;
    if !resp.status().is_success() {
        return Err(format!("下载更新失败：HTTP {}", resp.status().as_u16()));
    }
    let total = if size > 0 { size } else { resp.content_length().unwrap_or(0) };
    inner().total.store(total, Ordering::Relaxed);
    inner().received.store(0, Ordering::Relaxed);
    use futures_util::StreamExt;
    let mut stream = resp.bytes_stream();
    let mut file = tokio::fs::File::create(&part).await.map_err(|e| format!("写入更新失败：{}", e))?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("下载更新中断：{}", e))?;
        hasher.update(&chunk);
        use tokio::io::AsyncWriteExt;
        file.write_all(&chunk).await.map_err(|e| format!("写入更新失败：{}", e))?;
        received += chunk.len() as u64;
        inner().received.store(received, Ordering::Relaxed);
        if total > 0 && last_emit.elapsed().as_millis() >= 200 {
            emit(app, json!({ "type": "progress", "percent": ((received as f64 / total as f64) * 100.0).round() as u32, "version": latest }));
            last_emit = std::time::Instant::now();
        }
    }
    file.sync_all().await.ok();
    drop(file);
    let got = hex::encode(hasher.finalize());
    if !got.eq_ignore_ascii_case(&expected) {
        let _ = std::fs::remove_file(&part);
        return Err("更新包校验失败（SHA-256 不匹配），已取消安装".to_string());
    }
    std::fs::rename(&part, &final_path).map_err(|e| format!("保存更新失败：{}", e))?;
    if let Ok(mut g) = inner().pending.lock() {
        *g = Some(PendingUpdate { version: latest.clone(), path: final_path });
    }
    emit(app, json!({ "type": "downloaded", "version": latest }));
    Ok(())
}

/// 用户点「重启并安装」：延迟 2 秒后以静默模式运行安装包，随后退出应用。
/// 延迟让当前进程先退出，避免安装器碰到被占用的 exe。
pub fn quit_and_install(app: &AppHandle, _core: &Core) -> Result<Value, String> {
    let pending = inner().pending.lock().ok().and_then(|mut g| g.take());
    let Some(pending) = pending else {
        return Err("当前没有已下载的更新".to_string());
    };
    let path = pending.path.to_string_lossy().to_string();
    let script = format!("timeout /t 2 /nobreak >NUL & start \"\" \"{}\" /S", path);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        std::process::Command::new("cmd")
            .args(["/C", &script])
            .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
            .spawn()
            .map_err(|e| format!("启动安装器失败：{}", e))?;
    }
    app.exit(0);
    Ok(Value::Null)
}
