//! 本地音乐：扫描 / 读标签 / 失效检查 / lm 协议（参考 electron/localMusic.ts）
//!
//! 分层与 Electron 版一致：主进程只做「对话框 + 递归读盘 + 搬字节」，
//! 标签解析（src/services/audioTags.ts）与业务口径（去重/排序/失效）留在渲染层。
//!
//! 安全边界（v1.4.16-pre2/pre3）：
//! - `lm` 协议只放行「音频扩展名 + 位于已授权目录内」的文件，否则 403；
//! - 授权目录来自用户在系统对话框里选定的目录（pickDir）或 M3U 导入路径所在的目录（authorizePaths）；
//! - Electron 用 safeStorage 加密落盘；Rust 版按约定落为 `data_dir/local-music-dirs.json` 普通 JSON 数组
//!   （读不懂的旧 `{"dirs":"enc:..."}` 文件视为空集合，用户重选一次目录即可）。
use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::state::Core;

/// 支持的音频扩展名（小写比较）
const AUDIO_EXTS: [&str; 5] = [".mp3", ".flac", ".m4a", ".wav", ".ogg"];
/// 扫描保护上限：用户可能误选 C:\ 或整个数据盘
const MAX_DEPTH: usize = 8;
const MAX_FILES: usize = 20000;
const MAX_FILE_SIZE: u64 = 500 * 1024 * 1024;
/// 读取文件头部/尾部的字节数，与 src/services/audioTags.ts 的 HEAD_BYTES 对齐
const HEAD_BYTES: u64 = 256 * 1024;
const ID3V1_BYTES: u64 = 128;
/// 授权集合落盘文件（data_dir 下）
const AUTH_FILE: &str = "local-music-dirs.json";

/// 正在进行的扫描的取消标志（同一时间只允许一个扫描；新的扫描会先取消旧的）
static ACTIVE_SCAN: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

/// 已授权的音乐目录集合（规范化绝对路径，小写）
static AUTH_DIRS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static AUTH_LOADED: AtomicBool = AtomicBool::new(false);

pub async fn handle(app: &AppHandle, core: &Core, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match channel {
        "localMusic:pickDir" => Some(Ok(lm_pick_dir(app, core).await)),
        "localMusic:scan" => Some(Ok(lm_scan(app, core, args).await)),
        "localMusic:cancel" => Some(Ok(lm_cancel(core))),
        "localMusic:readTags" => Some(Ok(lm_read_tags(args).await)),
        "localMusic:readTagsFallback" => Some(Ok(lm_read_tags_fallback(app, core, args).await)),
        "localMusic:checkExists" => Some(Ok(lm_check_exists(args).await)),
        "localMusic:authorizePaths" => Some(Ok(lm_authorize_paths(core, args))),
        _ => None,
    }
}

fn arg_string(args: &[Value], i: usize) -> String {
    match args.get(i) {
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

fn arg_string_list(args: &[Value], i: usize) -> Vec<String> {
    args.get(i)
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default()
}

// ===== 授权目录集合（v1.4.16-pre2/pre3） =====

fn auth_dirs() -> &'static Mutex<HashSet<String>> {
    AUTH_DIRS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn auth_file(data_dir: &Path) -> PathBuf {
    data_dir.join(AUTH_FILE)
}

/// 启动 / 首次使用时读回授权集合。文件不存在或格式不认识都当空集合，不抛错。
fn ensure_auth_loaded(data_dir: &Path) {
    if AUTH_LOADED.load(Ordering::Acquire) {
        return;
    }
    let mut guard = auth_dirs().lock().unwrap_or_else(|e| e.into_inner());
    if AUTH_LOADED.load(Ordering::Acquire) {
        return;
    }
    if let Ok(text) = std::fs::read_to_string(auth_file(data_dir)) {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&text) {
            for v in arr {
                if let Some(s) = v.as_str() {
                    if !s.is_empty() {
                        guard.insert(s.to_string());
                    }
                }
            }
        }
    }
    AUTH_LOADED.store(true, Ordering::Release);
}

/// 规范化绝对路径 + 小写（对应 Electron 的 `path.resolve(p).toLowerCase()`）。
/// 纯词法归一化（不解析符号链接），保证已授权前缀与待校验路径口径一致。
fn resolve_norm(p: &str) -> Option<String> {
    let raw = p.trim();
    if raw.is_empty() {
        return None;
    }
    let path = Path::new(raw);
    let abs: PathBuf = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().ok()?.join(path)
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                Some(Component::RootDir) | Some(Component::Prefix(_)) => {}
                _ => out.push(comp.as_os_str()),
            },
            other => out.push(other.as_os_str()),
        }
    }
    let s = out.to_string_lossy().to_lowercase();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn persist_auth_dirs(dirs: &HashSet<String>, data_dir: &Path) {
    let _ = std::fs::create_dir_all(data_dir);
    let mut list: Vec<String> = dirs.iter().cloned().collect();
    list.sort();
    if let Ok(s) = serde_json::to_string_pretty(&list) {
        if std::fs::write(auth_file(data_dir), s).is_err() {
            // 落盘失败不影响本次运行：内存里的授权照常生效
            eprintln!("[localMusic] 目录授权落盘失败");
        }
    }
}

/// 登记一个已授权目录（用户通过对话框选定后调用），并落盘。
fn authorize_music_dir(dir: &str, data_dir: &Path) {
    ensure_auth_loaded(data_dir);
    let Some(key) = resolve_norm(dir) else {
        return;
    };
    let mut guard = auth_dirs().lock().unwrap_or_else(|e| e.into_inner());
    if guard.contains(&key) {
        return;
    }
    guard.insert(key);
    persist_auth_dirs(&guard, data_dir);
}

/// 为一个具体文件授权：只授权该文件所在目录（对应 Electron 的 authorizeMusicFile）。
fn authorize_music_file(file_path: &str, data_dir: &Path) {
    let raw = file_path.trim();
    if raw.is_empty() {
        return;
    }
    let path = Path::new(raw);
    let abs: PathBuf = if path.is_absolute() {
        path.to_path_buf()
    } else {
        match std::env::current_dir() {
            Ok(cwd) => cwd.join(path),
            Err(_) => return,
        }
    };
    if let Some(parent) = abs.parent() {
        if let Some(ps) = parent.to_str() {
            if !ps.is_empty() {
                authorize_music_dir(ps, data_dir);
            }
        }
    }
}

/// 判断目标文件是否落在某个已授权目录内（前缀断言带分隔符，避免 /music 放行 /music-evil）。
fn is_authorized_music_file(file_path: &str, data_dir: &Path) -> bool {
    ensure_auth_loaded(data_dir);
    let Some(target) = resolve_norm(file_path) else {
        return false;
    };
    let guard = auth_dirs().lock().unwrap_or_else(|e| e.into_inner());
    let sep = std::path::MAIN_SEPARATOR;
    for dir in guard.iter() {
        let with_sep = if dir.ends_with('\\') || dir.ends_with('/') {
            dir.clone()
        } else {
            format!("{}{}", dir, sep)
        };
        if target.starts_with(&with_sep) {
            return true;
        }
    }
    false
}

// ===== 通道实现 =====

/// 选目录：返回用户选中的绝对路径；取消返回 `{ok:false, canceled:true}`。
/// 用户显式选定的目录即视为授权，登记后 lm 协议才允许读它下面的文件。
async fn lm_pick_dir(app: &AppHandle, core: &Core) -> Value {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .set_title("选择本地音乐目录")
        .blocking_pick_folder();
    let Some(fp) = picked else {
        return json!({ "ok": false, "canceled": true });
    };
    let Ok(path) = fp.into_path() else {
        return json!({ "ok": false, "canceled": true });
    };
    let path_str = path.to_string_lossy().to_string();
    authorize_music_dir(&path_str, &core.data_dir);
    json!({ "ok": true, "path": path_str })
}

/// 取消当前扫描。
fn lm_cancel(core: &Core) -> Value {
    {
        let slot = ACTIVE_SCAN.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(f) = slot.as_ref() {
            f.store(true, Ordering::SeqCst);
        }
    }
    core.scan_cancel.store(true, Ordering::SeqCst);
    json!({ "ok": true })
}

struct CollectOutcome {
    files: Vec<Value>,
    truncated: bool,
    truncated_reason: String,
    skipped: u64,
    canceled: bool,
}

fn should_stop(flag: &AtomicBool, shared: &AtomicBool) -> bool {
    flag.load(Ordering::SeqCst) || shared.load(Ordering::SeqCst)
}

fn emit_progress(app: &AppHandle, scanned: usize, current: &str, skipped: u64) {
    let payload = json!({
        "scanned": scanned,
        "found": scanned,
        "current": current,
        "skipped": skipped
    });
    let _ = app.emit("localMusic:scanProgress", payload);
}

/// 递归收集音频文件（在 spawn_blocking 线程里跑，不阻塞异步运行时）。
/// 用显式栈而不是递归函数：目录树很宽时也能在每层之间回报进度、响应取消。
fn collect_files(app: &AppHandle, root: &str, flag: &AtomicBool, shared: &AtomicBool) -> CollectOutcome {
    let mut files: Vec<Value> = Vec::new();
    let mut skipped: u64 = 0;
    let mut truncated = false;
    let mut truncated_reason = String::new();
    let mut stack: Vec<(String, usize)> = vec![(root.to_string(), 0)];
    let mut last_progress = std::time::Instant::now();

    while let Some((dir, depth)) = stack.pop() {
        if should_stop(flag, shared) {
            break;
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(_) => {
                // 无权限 / 目录已被删除：跳过这一个目录，不中断整次扫描
                skipped += 1;
                continue;
            }
        };
        let mut processed_in_dir: usize = 0;
        for entry in entries {
            if should_stop(flag, shared) {
                break;
            }
            let Ok(entry) = entry else { continue };
            let name_os = entry.file_name();
            let name = name_os.to_string_lossy().to_string();
            let full = Path::new(&dir).join(&name_os);
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                if depth + 1 > MAX_DEPTH {
                    skipped += 1;
                    continue;
                }
                // 跳过常见的大而无用目录，避免误选根目录时爬进系统目录
                if name == "node_modules" || name == "$RECYCLE.BIN" || name == "System Volume Information" {
                    skipped += 1;
                    continue;
                }
                stack.push((full.to_string_lossy().to_string(), depth + 1));
                continue;
            }
            if !ft.is_file() || !is_audio_file(&name) {
                continue;
            }
            let meta = match std::fs::metadata(&full) {
                Ok(m) => m,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            if meta.len() > MAX_FILE_SIZE {
                skipped += 1;
                continue;
            }
            if files.len() >= MAX_FILES {
                truncated = true;
                truncated_reason = format!("文件数已达上限 {} 个", MAX_FILES);
                break;
            }
            let mtime = meta
                .modified()
                .map(iso8601_utc)
                .unwrap_or_else(|_| iso8601_utc(UNIX_EPOCH));
            files.push(json!({
                "filePath": full.to_string_lossy().to_string(),
                "size": meta.len(),
                "mtime": mtime
            }));
            processed_in_dir += 1;
            // 大目录里也周期性回报，进度条不会长时间停住
            if processed_in_dir % 200 == 0 && last_progress.elapsed() >= Duration::from_millis(150) {
                emit_progress(app, files.len(), &dir, skipped);
                last_progress = std::time::Instant::now();
            }
        }
        if truncated {
            break;
        }
        if should_stop(flag, shared) {
            break;
        }
        emit_progress(app, files.len(), &dir, skipped);
        last_progress = std::time::Instant::now();
    }

    let canceled = should_stop(flag, shared);
    CollectOutcome {
        files,
        truncated,
        truncated_reason,
        skipped,
        canceled,
    }
}

async fn lm_scan(app: &AppHandle, core: &Core, args: &[Value]) -> Value {
    let dir = arg_string(args, 0).trim().to_string();
    if dir.is_empty() {
        return json!({ "ok": false, "message": "没有指定目录" });
    }
    match std::fs::metadata(&dir) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return json!({ "ok": false, "message": format!("这不是一个目录：{}", dir) }),
        Err(_) => return json!({ "ok": false, "message": format!("目录不存在或无法访问：{}", dir) }),
    }

    // 同一时间只允许一个扫描：新的直接取代旧的（旧的在下一个检查点退出）
    let my_flag = Arc::new(AtomicBool::new(false));
    {
        let mut slot = ACTIVE_SCAN.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(old) = slot.take() {
            old.store(true, Ordering::SeqCst);
        }
        *slot = Some(my_flag.clone());
    }
    core.scan_cancel.store(false, Ordering::SeqCst);

    let app2 = app.clone();
    let flag = my_flag.clone();
    let shared = core.scan_cancel.clone();
    let root = dir.clone();
    let joined = tokio::task::spawn_blocking(move || collect_files(&app2, &root, &flag, &shared)).await;

    // 清理当前槽位（仅当仍指向本次扫描；若已被新扫描取代则不动新槽位）
    {
        let mut slot = ACTIVE_SCAN.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().map(|f| Arc::ptr_eq(f, &my_flag)).unwrap_or(false) {
            *slot = None;
        }
    }

    match joined {
        Ok(out) if out.canceled => json!({ "ok": false, "canceled": true }),
        Ok(out) => json!({
            "ok": true,
            "files": out.files,
            "truncated": out.truncated,
            "truncatedReason": out.truncated_reason,
            "skipped": out.skipped
        }),
        Err(_) => json!({ "ok": false, "message": "扫描失败" }),
    }
}

/// 读标签：主进程只搬文件头/尾字节，解析交给渲染层（src/services/audioTags.ts）。
fn read_tags_sync(target: &str) -> Result<Value, String> {
    let meta = std::fs::metadata(target).map_err(|e| e.to_string())?;
    if meta.len() > MAX_FILE_SIZE {
        return Err("文件超过大小上限".to_string());
    }
    let size = meta.len();
    let mut file = std::fs::File::open(target).map_err(|e| e.to_string())?;

    let head_len = HEAD_BYTES.min(size);
    let mut head: Vec<u8> = Vec::with_capacity(head_len as usize);
    (&file).take(head_len).read_to_end(&mut head).map_err(|e| e.to_string())?;

    let tail_len = ID3V1_BYTES.min(size);
    let mut tail: Vec<u8> = Vec::with_capacity(tail_len as usize);
    if tail_len > 0 {
        let start = size.saturating_sub(ID3V1_BYTES);
        file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
        (&file).take(tail_len).read_to_end(&mut tail).map_err(|e| e.to_string())?;
    }

    Ok(json!({ "ok": true, "head": head, "tail": tail, "size": size }))
}

async fn lm_read_tags(args: &[Value]) -> Value {
    let target = arg_string(args, 0);
    if target.is_empty() {
        return json!({ "ok": false, "message": "没有指定文件" });
    }
    match tokio::task::spawn_blocking(move || read_tags_sync(&target)).await {
        Ok(Ok(v)) => v,
        Ok(Err(message)) => json!({ "ok": false, "message": message }),
        Err(_) => json!({ "ok": false, "message": "读取文件失败" }),
    }
}

/// 解析 ffmpeg stderr 里的 Title / Artist / Album / Duration（对应 Electron 的 readTagsWithFfmpeg）。
fn parse_ffmpeg_tags(text: &str) -> Option<Value> {
    let mut title: Option<String> = None;
    let mut artist: Option<String> = None;
    let mut album: Option<String> = None;
    let mut duration: Option<i64> = None;

    for line in text.lines() {
        if duration.is_none() {
            if let Some(pos) = line.find("Duration:") {
                let rest = &line[pos + "Duration:".len()..];
                let token = rest
                    .trim_start()
                    .split(|c: char| c == ',' || c.is_whitespace())
                    .next()
                    .unwrap_or("");
                let parts: Vec<&str> = token.split(':').collect();
                if parts.len() == 3 {
                    let h = parts[0].parse::<f64>().ok();
                    let m = parts[1].parse::<f64>().ok();
                    let s = parts[2].parse::<f64>().ok();
                    if let (Some(h), Some(m), Some(s)) = (h, m, s) {
                        duration = Some((h * 3600.0 + m * 60.0 + s).round() as i64);
                    }
                }
            }
        }
        let Some((k, v)) = line.split_once(':') else { continue };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        if val.is_empty() {
            continue;
        }
        match key.as_str() {
            "title" if title.is_none() => title = Some(val.to_string()),
            "artist" if artist.is_none() => artist = Some(val.to_string()),
            "album" if album.is_none() => album = Some(val.to_string()),
            _ => {}
        }
    }

    let mut obj = serde_json::Map::new();
    if let Some(t) = title {
        obj.insert("title".into(), json!(t));
    }
    if let Some(a) = artist {
        obj.insert("artist".into(), json!(a));
    }
    if let Some(a) = album {
        obj.insert("album".into(), json!(a));
    }
    if let Some(d) = duration {
        obj.insert("duration".into(), json!(d));
    }
    if obj.is_empty() {
        None
    } else {
        Some(Value::Object(obj))
    }
}

async fn read_tags_with_ffmpeg(ffmpeg_path: &Path, file_path: &str) -> Option<Value> {
    let mut cmd = tokio::process::Command::new(ffmpeg_path);
    cmd.arg("-hide_banner")
        .arg("-i")
        .arg(file_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    // ffmpeg 把信息打到 stderr，退出码非 0 也照常解析（它本来就没有「只读信息」模式）
    let out = match tokio::time::timeout(Duration::from_secs(10), cmd.output()).await {
        Ok(Ok(o)) => o,
        _ => return None,
    };
    let text = String::from_utf8_lossy(&out.stderr);
    parse_ffmpeg_tags(&text)
}

async fn lm_read_tags_fallback(app: &AppHandle, core: &Core, args: &[Value]) -> Value {
    let target = arg_string(args, 0);
    if target.is_empty() {
        return json!({ "ok": false, "message": "没有指定文件" });
    }
    let res_dir = app.path().resource_dir().unwrap_or_else(|_| core.data_dir.clone());
    let ffmpeg_path = match crate::ffmpeg::ensure(core, &res_dir).await {
        Ok(p) => p,
        Err(_) => return json!({ "ok": false, "message": "无法读取标签" }),
    };
    match read_tags_with_ffmpeg(&ffmpeg_path, &target).await {
        Some(tags) => json!({ "ok": true, "tags": tags }),
        None => json!({ "ok": false, "message": "无法读取标签" }),
    }
}

/// 检查文件是否还存在（渲染层用来标记失效条目，不自动删）：返回不存在的那些路径。
async fn lm_check_exists(args: &[Value]) -> Value {
    let list = arg_string_list(args, 0);
    let missing = tokio::task::spawn_blocking(move || {
        let mut missing: Vec<String> = Vec::new();
        for p in list {
            if p.is_empty() {
                continue;
            }
            if !Path::new(&p).exists() {
                missing.push(p);
            }
        }
        missing
    })
    .await
    .unwrap_or_default();
    json!({ "ok": true, "missing": missing })
}

/// 为一批本地文件授权（M3U 导入的本地路径条目走这里）：只授权各文件所在目录。
fn lm_authorize_paths(core: &Core, args: &[Value]) -> Value {
    let list = arg_string_list(args, 0);
    for p in list {
        if !p.is_empty() {
            authorize_music_file(&p, &core.data_dir);
        }
    }
    json!({ "ok": true })
}

// ===== lm 协议（本地音频流） =====

fn audio_mime(ext: &str) -> Option<&'static str> {
    match ext {
        ".mp3" => Some("audio/mpeg"),
        ".flac" => Some("audio/flac"),
        ".m4a" => Some("audio/mp4"),
        ".wav" => Some("audio/wav"),
        ".ogg" => Some("audio/ogg"),
        _ => None,
    }
}

fn ext_lower(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_lowercase()))
        .unwrap_or_default()
}

fn is_audio_file(name: &str) -> bool {
    let ext = ext_lower(name);
    AUDIO_EXTS.contains(&ext.as_str())
}

/// 解析 Range 请求头（只支持单区间，够 <audio> 用）。非法 / 越界返回 None（按整段 200 处理）。
fn parse_range(header: Option<&str>, size: u64) -> Option<(u64, u64)> {
    let header = header?.trim();
    let rest = header.strip_prefix("bytes=")?;
    let (s, e) = rest.split_once('-')?;
    let has_start = !s.is_empty();
    let has_end = !e.is_empty();
    if !has_start && !has_end {
        return None;
    }
    let digits = |x: &str| !x.is_empty() && x.bytes().all(|b| b.is_ascii_digit());
    if (has_start && !digits(s)) || (has_end && !digits(e)) {
        return None;
    }
    if size == 0 {
        return None;
    }
    let (start, end) = if !has_start {
        // bytes=-N：最后 N 字节
        let suffix: u64 = e.parse::<u64>().unwrap_or(u64::MAX);
        if suffix == 0 {
            return None;
        }
        (size.saturating_sub(suffix), size - 1)
    } else {
        let start: u64 = s.parse::<u64>().unwrap_or(u64::MAX);
        let end = if has_end {
            e.parse::<u64>().unwrap_or(u64::MAX).min(size - 1)
        } else {
            size - 1
        };
        (start, end)
    };
    if start > end || start >= size {
        return None;
    }
    Some((start, end))
}

fn plain_response(status: u16, body: &str) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Access-Control-Allow-Origin", "*")
        .body(body.as_bytes().to_vec())
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

fn lm_serve<R: tauri::Runtime>(
    app: &AppHandle<R>,
    request: &tauri::http::Request<Vec<u8>>,
) -> Result<tauri::http::Response<Vec<u8>>, (u16, String)> {
    let method = request.method();
    if method == tauri::http::Method::OPTIONS {
        return tauri::http::Response::builder()
            .status(204)
            .header("Access-Control-Allow-Origin", "*")
            .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
            .header("Access-Control-Allow-Headers", "Range")
            .header("Access-Control-Max-Age", "86400")
            .body(Vec::new())
            .map_err(|e| (500, format!("error: {}", e)));
    }

    // 渲染层生成的 URL：http://lm.localhost/local/<encodeURIComponent(绝对路径)>
    let uri_path = request.uri().path();
    let rest = uri_path.strip_prefix("/local/").ok_or((400, "bad request".to_string()))?;
    let decoded = urlencoding::decode(rest).map_err(|_| (400, "bad request".to_string()))?;
    let target = decoded.as_ref();
    if target.is_empty() {
        return Err((400, "bad request".to_string()));
    }

    // 只放行音频扩展名：这个协议只服务于播放，不该变成任意文件读取通道
    let ext = ext_lower(target);
    let mime = audio_mime(&ext)
        .filter(|_| AUDIO_EXTS.contains(&ext.as_str()))
        .ok_or((403, "forbidden".to_string()))?;

    // v1.4.16-pre2：只放行用户已导入目录内的文件（光校验扩展名不够）
    let core = app.try_state::<Core>().ok_or((500, "error: state unavailable".to_string()))?;
    if !is_authorized_music_file(target, &core.data_dir) {
        eprintln!("[BiliMusic] lm:// 拒绝未授权路径: {}", target);
        return Err((403, "forbidden".to_string()));
    }

    let meta = std::fs::metadata(target).map_err(|_| (404, "not found".to_string()))?;
    if !meta.is_file() {
        return Err((404, "not found".to_string()));
    }
    let size = meta.len();
    let range_header = request.headers().get("range").and_then(|v| v.to_str().ok());
    let range = parse_range(range_header, size);
    let is_head = method == tauri::http::Method::HEAD;
    let cors_expose = "Content-Range, Content-Length, Accept-Ranges";

    match range {
        None => {
            // 无 Range：整段返回，但必须带 Content-Length，否则 <audio>.duration 算不出来
            let data = std::fs::read(target).map_err(|e| (500, format!("error: {}", e)))?;
            let builder = tauri::http::Response::builder()
                .status(200)
                .header("Content-Type", mime)
                .header("Content-Length", size.to_string())
                .header("Accept-Ranges", "bytes")
                .header("Access-Control-Allow-Origin", "*")
                .header("Access-Control-Expose-Headers", cors_expose);
            if is_head {
                return builder.body(Vec::new()).map_err(|e| (500, format!("error: {}", e)));
            }
            builder.body(data).map_err(|e| (500, format!("error: {}", e)))
        }
        Some((start, end)) => {
            // 有 Range：只回请求的那一段，206 + Content-Range
            let length = end - start + 1;
            let mut file = std::fs::File::open(target).map_err(|e| (500, format!("error: {}", e)))?;
            file.seek(SeekFrom::Start(start))
                .map_err(|e| (500, format!("error: {}", e)))?;
            let mut buf: Vec<u8> = Vec::with_capacity(length as usize);
            file.take(length)
                .read_to_end(&mut buf)
                .map_err(|e| (500, format!("error: {}", e)))?;
            let builder = tauri::http::Response::builder()
                .status(206)
                .header("Content-Type", mime)
                .header("Content-Length", length.to_string())
                .header("Content-Range", format!("bytes {}-{}/{}", start, end, size))
                .header("Accept-Ranges", "bytes")
                .header("Access-Control-Allow-Origin", "*")
                .header("Access-Control-Expose-Headers", cors_expose);
            if is_head {
                return builder.body(Vec::new()).map_err(|e| (500, format!("error: {}", e)));
            }
            builder.body(buf).map_err(|e| (500, format!("error: {}", e)))
        }
    }
}

/// `lm://` 本地音频协议（Tauri Windows 上实际地址为 http://lm.localhost/local/<encoded path>）。
/// 由 lib.rs 的 `register_uri_scheme_protocol("lm", |ctx, request| lm_protocol(ctx.app_handle(), request))` 调用。
pub fn lm_protocol(
    app: &AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    match lm_serve(app, &request) {
        Ok(resp) => resp,
        Err((status, msg)) => plain_response(status, &msg),
    }
}

// ===== 时间格式化（ISO8601 UTC，与 JS Date.toISOString() 同形） =====

/// SystemTime → `YYYY-MM-DDTHH:mm:ss.sssZ`（UTC，毫秒 3 位）。渲染层只做字符串相等比较。
fn iso8601_utc(t: SystemTime) -> String {
    let dur = t.duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let (h, mi, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y, m, d, h, mi, s, millis
    )
}

/// Howard Hinnant 的 civil_from_days：Unix 天数 → (年, 月, 日)。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso8601_matches_js() {
        // 2024-02-29T12:34:56.789Z（闰年）
        let t = UNIX_EPOCH + Duration::from_millis(1_709_210_096_789);
        assert_eq!(iso8601_utc(t), "2024-02-29T12:34:56.789Z");
        assert_eq!(iso8601_utc(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
    }

    #[test]
    fn range_parsing() {
        assert_eq!(parse_range(Some("bytes=0-99"), 1000), Some((0, 99)));
        assert_eq!(parse_range(Some("bytes=900-"), 1000), Some((900, 999)));
        assert_eq!(parse_range(Some("bytes=-100"), 1000), Some((900, 999)));
        assert_eq!(parse_range(Some("bytes=0-5000"), 1000), Some((0, 999)));
        assert_eq!(parse_range(Some("bytes=1000-"), 1000), None);
        assert_eq!(parse_range(Some("bytes=0-1,5-9"), 1000), None);
        assert_eq!(parse_range(Some("bytes=-0"), 1000), None);
        assert_eq!(parse_range(None, 1000), None);
        assert_eq!(parse_range(Some("bytes=0-0"), 0), None);
    }

    #[test]
    fn ffmpeg_stderr_parse() {
        let text = "Input #0, mp3, from 'a.mp3':\n  Metadata:\n    title           : 稻香\n    artist          : 周杰伦\n    album           : 魔杰座\n  Duration: 00:03:43.50, start: 0.000000, bitrate: 320 kb/s\n";
        let v = parse_ffmpeg_tags(text).unwrap();
        assert_eq!(v["title"], json!("稻香"));
        assert_eq!(v["artist"], json!("周杰伦"));
        assert_eq!(v["album"], json!("魔杰座"));
        assert_eq!(v["duration"], json!(224));
        assert!(parse_ffmpeg_tags("Input #0, wav\n  Duration: N/A\n").is_none());
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn normalize_and_prefix() {
        let n = resolve_norm(r"C:\Music\..\Music\Sub\a.mp3").unwrap();
        assert_eq!(n, r"c:\music\sub\a.mp3");
        let dir = r"c:\music\sub";
        let with_sep = format!("{}{}", dir, std::path::MAIN_SEPARATOR);
        assert!(n.starts_with(&with_sep));
        assert!(!r"c:\music\sub-evil\a.mp3".starts_with(&with_sep));
    }
}
