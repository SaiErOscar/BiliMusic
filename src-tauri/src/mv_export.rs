//! MV 导出（参考 electron/mvExport.ts、spectrum.ts、encoders.ts、exportProgress.ts）
//!
//! 实现方案（Tauri 2 / WebView2）：
//! - 用隐藏到屏幕外的 WebviewWindow `mv-stage` 加载 `index.html#/mv-export` 导出舞台
//!   （注入 shim.js 提供 window.electronAPI；舞台自身只读 window.__mvInit / __mvSetTime / __mvReady）。
//! - 通过 WebView2 `ICoreWebView2::ExecuteScript` 驱动时间轴，等双 rAF 标记后再
//!   `ICoreWebView2::CapturePreview(PNG)` 取帧（CreateStreamOnHGlobal 收集字节 → image 解码 RGBA）。
//! - 渲染与编码重叠：RGBA 帧直接写入 ffmpeg stdin（rawvideo），最终按 60fps 输出 H.264 MP4。
//! - 音频：下载 → ffmpeg 探测时长/编码 → 可视化开启时离线频谱（Port spectrum.ts 算法）→ 注入舞台。
//! - 进度：audio 0~9 / analyze 10~24 / render 25~98 / compose 99 / done 100（与 Electron 一致）。
//! - 编码器：GPU 厂商预判排序 + 真实任务探测回退 + 会话级失败缓存，libx264 保底。

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;

use crate::ffmpeg;
use crate::state::{Core, BILI_REFERER, BILI_UA};

// ===== 常量（对齐 electron/mvExport.ts / spectrum.ts） =====

const STAGE_LABEL: &str = "mv-stage";
const STAGE_WIDTH: f64 = 1280.0;
const STAGE_HEIGHT: f64 = 720.0;
const OUT_WIDTH: u32 = 1280;
const OUT_HEIGHT: u32 = 720;
const FPS: f64 = 60.0;
/// 等待「双 rAF 已绘制」标记的超时；超时代表该采样没有产生新画面（沿用上一帧）。
const PAINT_TIMEOUT_MS: u64 = 300;
/// 导出窗口移至屏幕外的坐标（逻辑像素）。
const OFFSCREEN_X: f64 = -20000.0;
const OFFSCREEN_Y: f64 = -20000.0;

/// 频谱分析帧率 / FFT 点数 / 桶数 / 采样率（spectrum.ts）
const ANALYSIS_HZ: f64 = 30.0;
const FFT_SIZE: usize = 2048;
const BAR_COUNT: usize = 40;
const SAMPLE_RATE: usize = 44100;
const HOP_SIZE: usize = 1470; // round(44100 / 30)
const SPECTRUM_USABLE_RATIO: f64 = 0.72;
const MIN_DECIBELS: f64 = -100.0;
const MAX_DECIBELS: f64 = -30.0;
const ANALYSER_SMOOTHING: f64 = 0.64;
const DISPLAY_SMOOTHING: f64 = 0.576;
/// 可视化开启时的采样点上限（约 6.7 分钟曲目）
const VISUALIZER_MAX_FRAMES: f64 = 12000.0;
/// PCM 解码上限（约 1 小时单声道 44100Hz 16bit）
const PCM_MAX_BYTES: usize = SAMPLE_RATE * 2 * 3600;

const COMPOSE_PERCENT: u32 = 99;
const DONE_PERCENT: u32 = 100;

// ===== 数据结构 =====

#[derive(Clone, Serialize)]
struct Lyric {
    time: f64,
    text: String,
}

struct MvPayload {
    title: String,
    artist: String,
    audio_url: String,
    cover_url: String,
    duration: f64,
    lyrics: Vec<Lyric>,
    watermark: bool,
    clean: bool,
    visualizer: bool,
    cover_fit: String,
    smoothness: String,
    output_dir: Option<String>,
}

struct StageSpectrum {
    base64: String,
    hz: f64,
    bars: usize,
}

struct Job {
    owner_tag: Option<String>,
    cancelled: AtomicBool,
    temp_dir: Mutex<Option<PathBuf>>,
}

impl Job {
    fn new(owner_tag: Option<String>) -> Self {
        Self {
            owner_tag,
            cancelled: AtomicBool::new(false),
            temp_dir: Mutex::new(None),
        }
    }
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }
}

#[derive(Clone)]
struct EncoderCandidate {
    codec: String,
    quality_args: Vec<String>,
}

impl EncoderCandidate {
    fn new(codec: &str, args: &[&str]) -> Self {
        Self {
            codec: codec.to_string(),
            quality_args: args.iter().map(|a| a.to_string()).collect(),
        }
    }
}

// ===== 全局任务状态 =====

static CURRENT_JOB: OnceLock<Mutex<Option<Arc<Job>>>> = OnceLock::new();
static FAILED_ENCODERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn current_slot() -> &'static Mutex<Option<Arc<Job>>> {
    CURRENT_JOB.get_or_init(|| Mutex::new(None))
}

fn current_job() -> Option<Arc<Job>> {
    lock(current_slot()).clone()
}

fn failed_encoders() -> &'static Mutex<HashSet<String>> {
    FAILED_ENCODERS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn report_job_ids() -> &'static str {
    "tree-acf869207fa6e640 / rust-mv-export"
}

// ===== 统一入口 =====

pub async fn handle(app: &AppHandle, core: &Core, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match channel {
        "mv:exportSingle" => Some(export_single(app, core, args).await),
        "mv:cancel" => Some(Ok(cancel_export(app, args))),
        _ => None,
    }
}

// ===== 进度 / 进度区间 =====

fn emit_progress(app: &AppHandle, payload: Value) {
    let _ = app.emit("mv:export-progress", payload);
}

/// 阶段内比例(0~1) → 全链路百分比，与 electron/exportProgress.ts 完全一致。
fn stage_percent(stage: &str, ratio: f64) -> u32 {
    let (start, end): (f64, f64) = match stage {
        "audio" => (0.0, 10.0),
        "analyze" => (10.0, 25.0),
        "render" => (25.0, 99.0),
        _ => (0.0, 100.0),
    };
    let clamped = if ratio.is_finite() { ratio.clamp(0.0, 1.0) } else { 0.0 };
    let value = (end - 1.0).min(start + (clamped * (end - start)).round());
    value.max(0.0) as u32
}

// ===== payload 校验 =====

fn is_http_url(s: &str) -> bool {
    s.get(..7).map(|p| p.eq_ignore_ascii_case("http://")).unwrap_or(false)
        || s.get(..8).map(|p| p.eq_ignore_ascii_case("https://")).unwrap_or(false)
}

fn validate_and_parse_payload(v: &Value) -> Result<MvPayload, String> {
    let Some(obj) = v.as_object() else {
        return Err("缺少音频地址".into());
    };
    let audio_url = match obj.get("audioUrl") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return Err("缺少音频地址".into()),
    };
    if !is_http_url(&audio_url) {
        return Err("音频地址协议不合法".into());
    }
    let cover_url = match obj.get("coverUrl") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => {
            if s.is_empty() {
                String::new()
            } else if !is_http_url(s) {
                return Err("封面地址协议不合法".into());
            } else {
                s.clone()
            }
        }
        Some(_) => return Err("封面地址协议不合法".into()),
    };
    match obj.get("visualizer") {
        None | Some(Value::Null) | Some(Value::Bool(_)) => {}
        Some(_) => return Err("可视化标志不合法".into()),
    }
    let output_dir = match obj.get("outputDir") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let absolute = Path::new(s).is_absolute();
            let has_dotdot = s.split(['/', '\\']).any(|seg| seg == "..");
            if !absolute || s.contains('\0') || has_dotdot {
                return Err("输出目录不合法".into());
            }
            Some(s.clone())
        }
        Some(_) => return Err("输出目录不合法".into()),
    };

    let title = obj.get("title").and_then(Value::as_str).unwrap_or("").to_string();
    let artist = obj.get("artist").and_then(Value::as_str).unwrap_or("").to_string();
    let duration = obj
        .get("duration")
        .and_then(Value::as_f64)
        .filter(|d| d.is_finite())
        .unwrap_or(0.0);
    let lyrics: Vec<Lyric> = obj
        .get("lyrics")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|item| {
                    let time = item
                        .get("time")
                        .and_then(Value::as_f64)
                        .filter(|t| t.is_finite())
                        .unwrap_or(0.0);
                    let text = item.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                    Lyric { time, text }
                })
                .collect()
        })
        .unwrap_or_default();
    let watermark = matches!(obj.get("watermark"), Some(Value::Bool(true)));
    let clean = matches!(obj.get("clean"), Some(Value::Bool(true)));
    let visualizer = matches!(obj.get("visualizer"), Some(Value::Bool(true)));
    let cover_fit = match obj.get("coverFit").and_then(Value::as_str) {
        Some("contain") => "contain".to_string(),
        Some("fill") => "fill".to_string(),
        _ => "cover".to_string(),
    };
    let smoothness = obj.get("smoothness").and_then(Value::as_str).unwrap_or("").to_string();

    Ok(MvPayload {
        title,
        artist,
        audio_url,
        cover_url,
        duration,
        lyrics,
        watermark,
        clean,
        visualizer,
        cover_fit,
        smoothness,
        output_dir,
    })
}

// ===== IPC 入口：mv:exportSingle / mv:cancel =====

async fn export_single(app: &AppHandle, core: &Core, args: &[Value]) -> Result<Value, String> {
    if current_job().is_some() {
        return Ok(json!({ "ok": false, "message": "已有导出任务进行中" }));
    }
    let payload_value = args.first().cloned().unwrap_or(Value::Null);
    let payload = match validate_and_parse_payload(&payload_value) {
        Ok(p) => p,
        Err(msg) => return Ok(json!({ "ok": false, "message": msg })),
    };
    // Electron: ownerTag || null —— 空字符串/undefined 均视为 null；非字符串视为 null
    let owner_tag = match args.get(1) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    };
    let job = Arc::new(Job::new(owner_tag));
    // 在任何 await 之前同步登记，避免并发通过守卫
    {
        *lock(current_slot()) = Some(job.clone());
    }

    let result = run_export(app, core, &job, payload).await;

    // 无论成功失败都清理 currentJob（对应 Electron 的 finally）
    {
        let mut slot = lock(current_slot());
        if slot.as_ref().map(|j| Arc::ptr_eq(j, &job)).unwrap_or(false) {
            *slot = None;
        }
    }

    match result {
        Ok(file_path) => Ok(json!({ "ok": true, "filePath": file_path })),
        Err(raw) => {
            let message = if job.is_cancelled() { "已取消".to_string() } else { raw };
            eprintln!("[mvExport] export failed ({}): {}", report_job_ids(), message);
            if message != "已取消" {
                // 失败与完成分离：不发 done / 100，而是 error / 0
                emit_progress(app, json!({ "phase": "error", "percent": 0, "message": message }));
            }
            Ok(json!({ "ok": false, "message": message }))
        }
    }
}

/// mv:cancel —— ownerTag 隔离：批量传 'batch' 只取消自己发起的任务；无标签取消当前任务。
fn cancel_export(app: &AppHandle, args: &[Value]) -> Value {
    let owner_tag: Option<String> = match args.first() {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        // 非 null 且非字符串：必然不等于任何合法任务标签
        Some(_) => Some("\u{0}__non_string_owner__".to_string()),
    };
    let job = current_job();
    let Some(job) = job else {
        return json!({ "ok": false });
    };
    if let Some(tag) = &owner_tag {
        if job.owner_tag.as_deref() != Some(tag.as_str()) {
            return json!({ "ok": false });
        }
    }
    job.cancel();
    // 立刻销毁离屏舞台窗口（与 Electron currentJob.windows.forEach(destroy) 对齐）；
    // 导出任务在各自循环（下载 / 分析 / 写帧 / 等 ffmpeg）里检测取消并 kill 子进程。
    destroy_stage_window(app);
    json!({ "ok": true })
}

// ===== 主流程 =====

async fn run_export(app: &AppHandle, core: &Core, job: &Arc<Job>, payload: MvPayload) -> Result<String, String> {
    // 按需版未安装 ffmpeg 时直接给出指引，避免先下载音频、开离屏窗口后才失败
    let resource_dir = app.path().resource_dir().unwrap_or_else(|_| core.data_dir.clone());
    let ffmpeg_path = ffmpeg::ensure(core, &resource_dir).await?;

    let base_dir = payload
        .output_dir
        .clone()
        .map(PathBuf::from)
        .unwrap_or_else(|| core.data_dir.join("downloads"));
    let out_dir = base_dir.join("MV");
    tokio::fs::create_dir_all(&out_dir)
        .await
        .map_err(|e| format!("创建输出目录失败：{}", e))?;
    let safe_name = safe_file_name(&payload.title);
    let mut output_path = out_dir.join(format!("{}.mp4", safe_name));
    let mut n: u32 = 2;
    while output_path.exists() {
        output_path = out_dir.join(format!("{} ({}).mp4", safe_name, n));
        n += 1;
        if n > 100_000 {
            break;
        }
    }

    let ts = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let temp_dir = std::env::temp_dir().join(format!(
        "bilimusic-mv-{}-{}",
        ts,
        uuid::Uuid::new_v4().simple()
    ));
    tokio::fs::create_dir_all(&temp_dir)
        .await
        .map_err(|e| format!("创建临时目录失败：{}", e))?;
    if let Ok(mut g) = job.temp_dir.lock() {
        *g = Some(temp_dir.clone());
    }

    let result = run_export_inner(app, core, job, &payload, &ffmpeg_path, &output_path, &temp_dir).await;
    if result.is_err() {
        // 失败或取消时清掉半成品 mp4
        let _ = tokio::fs::remove_file(&output_path).await;
    }
    let _ = tokio::fs::remove_dir_all(&temp_dir).await;
    result
}

async fn run_export_inner(
    app: &AppHandle,
    core: &Core,
    job: &Arc<Job>,
    payload: &MvPayload,
    ffmpeg_path: &Path,
    output_path: &Path,
    temp_dir: &Path,
) -> Result<String, String> {
    // 1. 下载音频（渲染层传来的可能是本地代理 URL，需要还原成上游直链）
    let audio_path = temp_dir.join("audio.bin");
    let upstream_audio = crate::commands::unwrap_proxy_url(core, &payload.audio_url);
    download_to_file(app, core, job, &upstream_audio, &audio_path).await?;

    // 2. 探测真实时长与音频编码（时间尺以实测音频长度为准）
    let (probe_duration, audio_codec) = probe_media(ffmpeg_path, &audio_path, job).await?;
    let duration = if probe_duration > 0.0 { probe_duration } else { payload.duration };
    if !(duration >= 1.0) {
        return Err("无法确定音频时长（探测失败且入参缺失），已中止导出".into());
    }
    let audio_args: Vec<String> = if audio_codec == "aac" {
        vec!["-c:a".into(), "copy".into()]
    } else {
        vec!["-c:a".into(), "aac".into(), "-b:a".into(), "192k".into()]
    };

    // 3. 音频可视化：开启且非无控件导出时先离线分析频谱；失败只降级为「无柱子」
    let visualizer_on = payload.visualizer && !payload.clean;
    let spectrum = if visualizer_on {
        build_stage_spectrum(app, ffmpeg_path, &audio_path, job).await?
    } else {
        None
    };

    // 4. 计算采样时间网格（可视化开启时加密到 1/30）
    let (base_step, base_max_frames) = smoothness_preset(&payload.smoothness);
    let (step, max_frames) = if spectrum.is_some() {
        (
            base_step.min(1.0 / ANALYSIS_HZ),
            base_max_frames.max(VISUALIZER_MAX_FRAMES),
        )
    } else {
        (base_step, base_max_frames)
    };
    let times = build_capture_times(&payload.lyrics, duration, step, max_frames);
    let cover_data_url = fetch_cover_data_url(ffmpeg_path, core, &payload.cover_url, temp_dir).await;

    // 5. 逐帧捕获 + 流式编码（编码器失败自动回退下一候选）
    encode_with_fallback(
        app,
        core,
        job,
        payload,
        &times,
        duration,
        ffmpeg_path,
        &audio_path,
        &audio_args,
        &cover_data_url,
        spectrum.as_ref(),
        output_path,
    )
    .await?;

    let file_path = output_path.to_string_lossy().to_string();
    emit_progress(
        app,
        json!({ "phase": "done", "percent": DONE_PERCENT, "filePath": file_path }),
    );
    Ok(file_path)
}

fn safe_file_name(title: &str) -> String {
    let mut s = String::new();
    for ch in title.chars() {
        if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            s.push('_');
        } else {
            s.push(ch);
        }
    }
    let trimmed = s.trim();
    if trimmed.is_empty() {
        "mv".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 流畅度档位（步长秒 / 最大采样帧数）
fn smoothness_preset(smoothness: &str) -> (f64, f64) {
    match smoothness {
        "快速" => (0.15, 3600.0),
        "标准" => (0.1, 4800.0),
        "流畅" => (0.05, 6000.0),
        "极致" => (0.03, 9000.0),
        _ => (0.1, 4800.0),
    }
}

/// 生成捕获时间点：固定网格 ∪ 歌词行起点，升序去重，首点恒为 0。
fn build_capture_times(lyrics: &[Lyric], duration: f64, step0: f64, max_frames: f64) -> Vec<f64> {
    let step = if max_frames > 0.0 { step0.max(duration / max_frames) } else { step0 };
    if !(step > 0.0) || !step.is_finite() {
        return vec![0.0];
    }
    let mut set: BTreeSet<i64> = BTreeSet::new();
    set.insert(0);
    let mut t = step;
    let mut guard: u64 = 0;
    while t < duration && guard < 5_000_000 {
        let ms = (t * 1000.0).round() as i64;
        set.insert(ms);
        t += step;
        guard += 1;
    }
    for l in lyrics {
        if l.time.is_finite() && l.time >= 0.0 && l.time < duration && !l.text.trim().is_empty() {
            set.insert((l.time * 1000.0).round() as i64);
        }
    }
    set.into_iter().map(|ms| ms as f64 / 1000.0).collect()
}

// ===== 下载音频 / 封面 =====

async fn download_to_file(
    app: &AppHandle,
    core: &Core,
    job: &Job,
    url: &str,
    file_path: &Path,
) -> Result<(), String> {
    let mut rb = core.http_long.get(url).header("User-Agent", BILI_UA);
    if url.starts_with("https://") {
        rb = rb.header("Referer", BILI_REFERER);
    }
    let ck = core.cookie_header();
    if !ck.is_empty() {
        rb = rb.header("Cookie", ck);
    }
    let resp = rb.send().await.map_err(|e| format!("下载失败: {}", e))?;
    let status = resp.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(format!("下载失败: HTTP {} {}", status.as_u16(), reason));
    }
    let total = resp.content_length().unwrap_or(0);
    let mut file = tokio::fs::File::create(file_path)
        .await
        .map_err(|e| format!("音频写入失败：{}", e))?;
    use futures_util::StreamExt;
    let mut stream = resp.bytes_stream();
    let mut received: u64 = 0;
    let mut last_percent: i64 = -1;
    loop {
        if job.is_cancelled() {
            return Err("已取消".into());
        }
        let next = tokio::select! {
            biased;
            _ = tokio::time::sleep(Duration::from_millis(40)) => { continue; }
            c = stream.next() => c,
        };
        let Some(chunk) = next else { break };
        let chunk = chunk.map_err(|e| format!("下载中断：{}", e))?;
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("音频写入失败：{}", e))?;
        received += chunk.len() as u64;
        if total > 0 {
            let p = ((received as f64 / total as f64) * 100.0).round();
            let percent = stage_percent("audio", p / 100.0);
            if percent as i64 != last_percent {
                last_percent = percent as i64;
                emit_progress(
                    app,
                    json!({ "phase": "audio", "percent": percent, "message": "下载音频" }),
                );
            }
        }
    }
    file.flush().await.map_err(|e| format!("音频写入失败：{}", e))?;
    if job.is_cancelled() {
        return Err("已取消".into());
    }
    Ok(())
}

/// 下载封面并由 ffmpeg 等比缩到长边 ≤800 后转 JPEG data URL（Electron: nativeImage → toJPEG(90)）。
async fn fetch_cover_data_url(ffmpeg_path: &Path, core: &Core, cover_url: &str, temp_dir: &Path) -> String {
    if cover_url.is_empty() {
        return String::new();
    }
    let result: Result<String, String> = async {
        let upstream = crate::commands::unwrap_proxy_url(core, cover_url);
        let resp = core
            .http
            .get(&upstream)
            .header("Referer", BILI_REFERER)
            .header("User-Agent", BILI_UA)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
        if bytes.is_empty() {
            return Err("empty cover".into());
        }
        let src = temp_dir.join("cover.src");
        tokio::fs::write(&src, &bytes).await.map_err(|e| e.to_string())?;
        let dst = temp_dir.join("cover.jpg");
        let mut cmd = base_ffmpeg(ffmpeg_path);
        cmd.args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
            .arg(&src)
            .args([
                "-vf",
                "scale=w='min(800,iw)':h='min(800,ih)':force_original_aspect_ratio=decrease",
                "-frames:v",
                "1",
                "-q:v",
                "3",
            ])
            .arg(&dst)
            .stderr(Stdio::piped());
        let out = cmd.output().await.map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(format!(
                "cover ffmpeg: {}",
                String::from_utf8_lossy(&out.stderr).chars().rev().take(200).collect::<String>()
            ));
        }
        let jpg = tokio::fs::read(&dst).await.map_err(|e| e.to_string())?;
        if jpg.is_empty() {
            return Err("empty jpg".into());
        }
        Ok(format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&jpg)
        ))
    }
    .await;
    match result {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[mvExport] cover fetch failed, use placeholder: {}", e);
            String::new()
        }
    }
}

// ===== ffmpeg 辅助 =====

fn base_ffmpeg(ffmpeg_path: &Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(ffmpeg_path);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

fn spawn_stderr_reader(stderr: Option<tokio::process::ChildStderr>, holder: Arc<Mutex<String>>) {
    let Some(mut stderr) = stderr else { return };
    tokio::spawn(async move {
        let mut buf = [0u8; 4096];
        loop {
            match stderr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let s = String::from_utf8_lossy(&buf[..n]);
                    let mut g = lock(&holder);
                    g.push_str(&s);
                    if g.len() > 64 * 1024 {
                        let cut = g.len() - 32 * 1024;
                        let mut idx = cut;
                        while idx < g.len() && !g.is_char_boundary(idx) {
                            idx += 1;
                        }
                        g.drain(..idx);
                    }
                }
            }
        }
    });
}

fn stderr_snapshot(holder: &Arc<Mutex<String>>) -> String {
    lock(holder).clone()
}

fn tail_chars(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= n {
        s.to_string()
    } else {
        chars[chars.len() - n..].iter().collect()
    }
}

fn exit_code_text(status: &std::process::ExitStatus) -> String {
    status
        .code()
        .map(|c| c.to_string())
        .unwrap_or_else(|| "None".to_string())
}

fn ffmpeg_exit_error(status: &std::process::ExitStatus, stderr: &str, tail_len: usize) -> String {
    format!(
        "ffmpeg 失败 (exit {}): {}",
        exit_code_text(status),
        tail_chars(stderr, tail_len)
    )
}

/// 轮询等待子进程退出；取消时 kill 并返回 "已取消"。
async fn wait_child(child: &mut tokio::process::Child, job: &Job) -> Result<std::process::ExitStatus, String> {
    loop {
        if job.is_cancelled() {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err("已取消".into());
        }
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => tokio::time::sleep(Duration::from_millis(15)).await,
            Err(e) => return Err(format!("等待 ffmpeg 退出失败：{}", e)),
        }
    }
}

/// 读媒体时长与音频编码（秒/编码名）；失败返回 0 与空串。
async fn probe_media(ffmpeg_path: &Path, file_path: &Path, job: &Job) -> Result<(f64, String), String> {
    let mut cmd = base_ffmpeg(ffmpeg_path);
    cmd.arg("-i")
        .arg(file_path)
        .args(["-t", "0.2", "-f", "null", "-"])
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return Ok((0.0, String::new())),
    };
    let stderr_buf = Arc::new(Mutex::new(String::new()));
    spawn_stderr_reader(child.stderr.take(), stderr_buf.clone());
    let _ = wait_child(&mut child, job).await?;
    let stderr = stderr_snapshot(&stderr_buf);
    Ok((parse_ffmpeg_duration(&stderr), parse_audio_codec(&stderr)))
}

fn parse_ffmpeg_duration(stderr: &str) -> f64 {
    let Some(idx) = stderr.find("Duration:") else { return 0.0 };
    let rest = &stderr[idx + "Duration:".len()..];
    let seg = rest.split(',').next().unwrap_or("").trim();
    let parts: Vec<&str> = seg.split(':').collect();
    if parts.len() != 3 {
        return 0.0;
    }
    let h = parts[0].trim().parse::<f64>().unwrap_or(-1.0);
    let m = parts[1].trim().parse::<f64>().unwrap_or(-1.0);
    let s = parts[2].trim().parse::<f64>().unwrap_or(-1.0);
    if h < 0.0 || m < 0.0 || s < 0.0 || !h.is_finite() || !m.is_finite() || !s.is_finite() {
        return 0.0;
    }
    h * 3600.0 + m * 60.0 + s
}

fn parse_audio_codec(stderr: &str) -> String {
    for line in stderr.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(idx) = lower.find("audio:") {
            let rest = line[idx + "audio:".len()..].trim_start();
            let codec: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect::<String>()
                .to_ascii_lowercase();
            if !codec.is_empty() {
                return codec;
            }
        }
    }
    String::new()
}

// ===== 音频解 PCM =====

/// 把已下载音频解成 44100Hz 单声道 16bit PCM（供离线频谱分析）；取消可中断。
async fn decode_pcm(ffmpeg_path: &Path, audio_path: &Path, job: &Job) -> Result<Vec<i16>, String> {
    let mut cmd = base_ffmpeg(ffmpeg_path);
    cmd.arg("-hide_banner")
        .arg("-nostats")
        .arg("-i")
        .arg(audio_path)
        .args([
            "-vn", "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", "44100", "-",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("ffmpeg 解音频失败: {}", e))?;
    let stderr_buf = Arc::new(Mutex::new(String::new()));
    spawn_stderr_reader(child.stderr.take(), stderr_buf.clone());
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "ffmpeg 解音频失败: stdout 不可用".to_string())?;

    let mut data: Vec<u8> = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        if job.is_cancelled() {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err("已取消".into());
        }
        let consumed = tokio::select! {
            biased;
            _ = tokio::time::sleep(Duration::from_millis(40)) => { continue; }
            r = stdout.read(&mut buf) => r,
        };
        match consumed {
            Ok(0) => break,
            Ok(n) => {
                data.extend_from_slice(&buf[..n]);
                if data.len() > PCM_MAX_BYTES {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    return Err("音频过长（超过 1 小时），已跳过可视化分析".into());
                }
            }
            Err(e) => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Err(format!("ffmpeg 解音频失败: {}", e));
            }
        }
    }
    let status = wait_child(&mut child, job).await?;
    if !status.success() {
        let stderr = stderr_snapshot(&stderr_buf);
        return Err(format!(
            "ffmpeg 解音频失败 (exit {}): {}",
            exit_code_text(&status),
            tail_chars(&stderr, 300)
        ));
    }
    if data.len() < 2 {
        return Err("ffmpeg 解音频未产出样本".into());
    }
    let usable = data.len() - (data.len() % 2);
    let mut pcm: Vec<i16> = Vec::with_capacity(usable / 2);
    for pair in data[..usable].chunks_exact(2) {
        pcm.push(i16::from_le_bytes([pair[0], pair[1]]));
    }
    Ok(pcm)
}

/// 生成频谱时间线（仅可视化开启时调用）。失败一律降级为 None（取消除外）。
async fn build_stage_spectrum(
    app: &AppHandle,
    ffmpeg_path: &Path,
    audio_path: &Path,
    job: &Job,
) -> Result<Option<StageSpectrum>, String> {
    let inner = async {
        let pcm = decode_pcm(ffmpeg_path, audio_path, job).await?;
        if job.is_cancelled() {
            return Err("已取消".to_string());
        }
        let timeline = build_spectrum_timeline_async(app, &pcm, job).await?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&timeline);
        Ok::<StageSpectrum, String>(StageSpectrum {
            base64: b64,
            hz: ANALYSIS_HZ,
            bars: BAR_COUNT,
        })
    }
    .await;
    match inner {
        Ok(s) => Ok(Some(s)),
        Err(e) => {
            if job.is_cancelled() {
                Err(e)
            } else {
                eprintln!("[mvExport] 频谱分析失败，导出将不含音频可视化: {}", e);
                Ok(None)
            }
        }
    }
}

// ===== 频谱算法（逐行移植 electron/spectrum.ts） =====

fn blackman_window(size: usize) -> Vec<f64> {
    let n = size.max(1);
    let mut win = vec![0.0f64; n];
    if n == 1 {
        win[0] = 1.0;
        return win;
    }
    for (i, w) in win.iter_mut().enumerate() {
        let x = (2.0 * std::f64::consts::PI * i as f64) / (n as f64 - 1.0);
        *w = 0.42 - 0.5 * x.cos() + 0.08 * (2.0 * x).cos();
    }
    win
}

/// 原地 radix-2 复数 FFT（迭代 Cooley-Tukey）。
fn fft_in_place(re: &mut [f64], im: &mut [f64]) {
    let n = re.len();
    if n <= 1 || im.len() != n {
        return;
    }
    if n & (n - 1) != 0 {
        return;
    }
    // 位反转置换
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    // 蝶形逐级合并
    let mut len = 2usize;
    while len <= n {
        let ang = -2.0 * std::f64::consts::PI / len as f64;
        let wr = ang.cos();
        let wi = ang.sin();
        let half = len >> 1;
        let mut i = 0usize;
        while i < n {
            let mut cr = 1.0f64;
            let mut ci = 0.0f64;
            for k in 0..half {
                let a = i + k;
                let b = a + half;
                let xr = re[b] * cr - im[b] * ci;
                let xi = re[b] * ci + im[b] * cr;
                re[b] = re[a] - xr;
                im[b] = im[a] - xi;
                re[a] += xr;
                im[a] += xi;
                let ncr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = ncr;
            }
            i += len;
        }
        len <<= 1;
    }
}

fn linear_magnitude_to_byte(magnitude: f64) -> u8 {
    if !magnitude.is_finite() || magnitude <= 0.0 {
        return 0;
    }
    let db = 20.0 * magnitude.log10();
    if !db.is_finite() || db <= MIN_DECIBELS {
        return 0;
    }
    if db >= MAX_DECIBELS {
        return 255;
    }
    let ratio = (db - MIN_DECIBELS) / (MAX_DECIBELS - MIN_DECIBELS);
    (ratio * 255.0).round().clamp(0.0, 255.0) as u8
}

fn compute_bars_from_bytes(freq_data: &[u8], bar_count: usize) -> Vec<f64> {
    let count = bar_count.max(1);
    let mut bars = vec![0.0f64; count];
    let len = freq_data.len();
    if len == 0 {
        return bars;
    }
    let usable = ((len as f64 * SPECTRUM_USABLE_RATIO).floor() as usize).max(1);
    for i in 0..count {
        let start = (i * usable) / count;
        let end = (((i + 1) * usable) / count).max(start + 1);
        let mut peak = 0u8;
        let upper = end.min(len);
        for j in start..upper {
            let v = freq_data[j];
            if v > peak {
                peak = v;
            }
        }
        let normalized = peak as f64 / 255.0;
        bars[i] = if normalized > 1.0 { 1.0 } else { normalized };
    }
    bars
}

struct FrameAnalyzer {
    fft_size: usize,
    bar_count: usize,
    analyser_smoothing: f64,
    display_smoothing: f64,
    window: Vec<f64>,
    re: Vec<f64>,
    im: Vec<f64>,
    freq_bytes: Vec<u8>,
    previous_magnitude: Vec<f64>,
    smoothed_bars: Vec<f64>,
}

impl FrameAnalyzer {
    fn new(fft_size: usize, bar_count: usize, analyser_smoothing: f64, display_smoothing: f64) -> Self {
        let bins = fft_size / 2;
        Self {
            fft_size,
            bar_count,
            analyser_smoothing,
            display_smoothing,
            window: blackman_window(fft_size),
            re: vec![0.0; fft_size],
            im: vec![0.0; fft_size],
            freq_bytes: vec![0; bins],
            previous_magnitude: vec![0.0; bins],
            smoothed_bars: vec![0.0; bar_count],
        }
    }

    fn analyze_frame(&mut self, pcm: &[i16], offset: usize) -> Vec<f64> {
        let n = self.fft_size;
        for i in 0..n {
            let idx = offset + i;
            let s = if idx < pcm.len() {
                pcm[idx] as f64 / 32768.0
            } else {
                0.0
            };
            self.re[i] = s * self.window[i];
            self.im[i] = 0.0;
        }
        fft_in_place(&mut self.re, &mut self.im);

        let bins = n / 2;
        for k in 0..bins {
            let mag = ((self.re[k] * self.re[k] + self.im[k] * self.im[k]).sqrt()) / n as f64;
            let prev = self.previous_magnitude[k];
            let smoothed = self.analyser_smoothing * prev + (1.0 - self.analyser_smoothing) * mag;
            self.previous_magnitude[k] = if smoothed.is_finite() { smoothed } else { 0.0 };
            self.freq_bytes[k] = linear_magnitude_to_byte(self.previous_magnitude[k]);
        }
        let bars = compute_bars_from_bytes(&self.freq_bytes, self.bar_count);
        for i in 0..self.bar_count {
            let target = if bars[i].is_finite() { bars[i] } else { 0.0 };
            let next = self.smoothed_bars[i] + (target - self.smoothed_bars[i]) * self.display_smoothing;
            self.smoothed_bars[i] = if next.is_finite() { next } else { 0.0 };
        }
        self.smoothed_bars.clone()
    }
}

async fn build_spectrum_timeline_async(app: &AppHandle, pcm: &[i16], job: &Job) -> Result<Vec<u8>, String> {
    let hop = HOP_SIZE.max(1);
    let bar_count = BAR_COUNT;
    let mut analyzer = FrameAnalyzer::new(FFT_SIZE, bar_count, ANALYSER_SMOOTHING, DISPLAY_SMOOTHING);
    let frames = (pcm.len() / hop + 1).max(1);
    let mut timeline = vec![0u8; frames * bar_count];
    for f in 0..frames {
        if job.is_cancelled() {
            return Err("已取消".into());
        }
        let bars = analyzer.analyze_frame(pcm, f * hop);
        for b in 0..bar_count {
            let v = if bars[b].is_finite() { bars[b] } else { 0.0 };
            let q = (v * 255.0).round().clamp(0.0, 255.0);
            timeline[f * bar_count + b] = q as u8;
        }
        let done = f + 1;
        if done % 60 == 0 || done == frames {
            let percent = stage_percent("analyze", done as f64 / frames as f64);
            emit_progress(
                app,
                json!({ "phase": "analyze", "percent": percent, "message": "分析音频" }),
            );
        }
        if done % 150 == 0 {
            tokio::task::yield_now().await;
        }
    }
    Ok(timeline)
}

// ===== 舞台窗口（WebView2 离屏取帧） =====

fn destroy_stage_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(STAGE_LABEL) {
        let _ = w.destroy();
    }
}

async fn wait_stage_window_gone(app: &AppHandle, timeout_ms: u64) {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if app.get_webview_window(STAGE_LABEL).is_none() {
            return;
        }
        if Instant::now() >= deadline {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// 通过 WebView2 ExecuteScript 执行脚本并等完成回调，返回脚本结果（JSON 字符串）。
#[cfg(target_os = "windows")]
async fn execute_script(win: &WebviewWindow, script: String) -> Result<String, String> {
    use webview2_com::ExecuteScriptCompletedHandler;
    use windows::core::HSTRING;

    let (tx, rx) = oneshot::channel::<Result<String, String>>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let tx_cb = tx.clone();
    let dispatched = win.with_webview(move |pw| {
        let core = match unsafe { pw.controller().CoreWebView2() } {
            Ok(c) => c,
            Err(e) => {
                if let Some(tx) = lock(&tx_cb).take() {
                    let _ = tx.send(Err(format!("获取 WebView2 失败：{}", e)));
                }
                return;
            }
        };
        let js = HSTRING::from(script.as_str());
        let tx_handler = tx_cb.clone();
        let handler = ExecuteScriptCompletedHandler::create(Box::new(move |res, out| {
            if let Some(tx) = lock(&tx_handler).take() {
                let _ = tx.send(match res {
                    Ok(()) => Ok(out),
                    Err(e) => Err(format!("脚本执行失败：{}", e)),
                });
            }
            Ok(())
        }));
        if let Err(e) = unsafe { core.ExecuteScript(&js, &handler) } {
            if let Some(tx) = lock(&tx_cb).take() {
                let _ = tx.send(Err(format!("脚本执行失败：{}", e)));
            }
        }
    });
    drop(tx);
    if let Err(e) = dispatched {
        return Err(format!("调用 WebView2 失败：{}", e));
    }
    match tokio::time::timeout(Duration::from_secs(15), rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("脚本执行通道已关闭".into()),
        Err(_) => Err("脚本执行超时".into()),
    }
}

#[cfg(not(target_os = "windows"))]
async fn execute_script(_win: &WebviewWindow, _script: String) -> Result<String, String> {
    Err("MV 导出目前仅支持 Windows（依赖 WebView2 取帧）".into())
}

/// WebView2 CapturePreview(PNG) → 内存 IStream → 字节。
#[cfg(target_os = "windows")]
async fn capture_preview_png(win: &WebviewWindow) -> Result<Vec<u8>, String> {
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{STREAM_SEEK_END, STREAM_SEEK_SET};

    let (tx, rx) = oneshot::channel::<Result<Vec<u8>, String>>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let tx_cb = tx.clone();
    let dispatched = win.with_webview(move |pw| {
        let core = match unsafe { pw.controller().CoreWebView2() } {
            Ok(c) => c,
            Err(e) => {
                if let Some(tx) = lock(&tx_cb).take() {
                    let _ = tx.send(Err(format!("获取 WebView2 失败：{}", e)));
                }
                return;
            }
        };
        let stream = match unsafe { CreateStreamOnHGlobal(HGLOBAL(std::ptr::null_mut()), true) } {
            Ok(s) => s,
            Err(e) => {
                if let Some(tx) = lock(&tx_cb).take() {
                    let _ = tx.send(Err(format!("创建内存流失败：{}", e)));
                }
                return;
            }
        };
        let stream_cb = stream.clone();
        let tx_handler = tx_cb.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |res| {
            let out: Result<Vec<u8>, String> = (|| {
                res.map_err(|e| format!("截图失败：{}", e))?;
                let mut end: u64 = 0;
                unsafe { stream_cb.Seek(0, STREAM_SEEK_END, Some(&mut end)) }
                    .map_err(|e| format!("读取截图失败：{}", e))?;
                unsafe { stream_cb.Seek(0, STREAM_SEEK_SET, None) }
                    .map_err(|e| format!("读取截图失败：{}", e))?;
                if end == 0 {
                    return Ok(Vec::new());
                }
                let len = end as usize;
                let mut buf = vec![0u8; len];
                let mut read: u32 = 0;
                unsafe {
                    stream_cb.Read(
                        buf.as_mut_ptr() as *mut core::ffi::c_void,
                        len as u32,
                        Some(&mut read),
                    )
                }
                .ok()
                .map_err(|e| format!("读取截图失败：{}", e))?;
                buf.truncate(read as usize);
                Ok(buf)
            })();
            if let Some(tx) = lock(&tx_handler).take() {
                let _ = tx.send(out);
            }
            Ok(())
        }));
        if let Err(e) =
            unsafe { core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler) }
        {
            if let Some(tx) = lock(&tx_cb).take() {
                let _ = tx.send(Err(format!("发起截图失败：{}", e)));
            }
        }
    });
    drop(tx);
    if let Err(e) = dispatched {
        return Err(format!("调用 WebView2 失败：{}", e));
    }
    match tokio::time::timeout(Duration::from_secs(20), rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("截图通道已关闭".into()),
        Err(_) => Err("截图超时".into()),
    }
}

#[cfg(not(target_os = "windows"))]
async fn capture_preview_png(_win: &WebviewWindow) -> Result<Vec<u8>, String> {
    Err("MV 导出目前仅支持 Windows（依赖 WebView2 取帧）".into())
}

fn decode_png_rgba(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let img = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map_err(|e| format!("解码捕获帧失败：{}", e))?;
    let rgba = img.to_rgba8();
    let (w, h) = (rgba.width(), rgba.height());
    if w == 0 || h == 0 {
        return Err("解码捕获帧失败：空图像".into());
    }
    Ok((w, h, rgba.into_raw()))
}

/// 步进时间并等待「双 rAF 已绘制」标记。返回 false 表示等待超时（该采样未产生新画面）。
async fn step_and_wait_paint(win: &WebviewWindow, t: f64, job: &Job) -> Result<bool, String> {
    if job.is_cancelled() {
        return Err("已取消".into());
    }
    let script = format!(
        "window.__mvPainted = 0; window.__mvSetTime({:.3}); requestAnimationFrame(function(){{requestAnimationFrame(function(){{window.__mvPainted = 1;}});}});",
        t
    );
    if let Err(e) = execute_script(win, script).await {
        if job.is_cancelled() {
            return Err("已取消".into());
        }
        return Err(e);
    }
    let deadline = Instant::now() + Duration::from_millis(PAINT_TIMEOUT_MS);
    loop {
        if job.is_cancelled() {
            return Err("已取消".into());
        }
        match execute_script(win, "window.__mvPainted === 1".to_string()).await {
            Ok(v) if v.trim() == "true" => return Ok(true),
            Ok(_) => {}
            Err(e) => {
                if job.is_cancelled() {
                    return Err("已取消".into());
                }
                return Err(e);
            }
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        tokio::time::sleep(Duration::from_millis(6)).await;
    }
}

/// 在某时刻取一帧（RGBA）。未产生新画面（等待超时）返回 None。
async fn capture_at(win: &WebviewWindow, t: f64, job: &Job) -> Result<Option<(u32, u32, Vec<u8>)>, String> {
    let painted = step_and_wait_paint(win, t, job).await?;
    if !painted {
        return Ok(None);
    }
    if job.is_cancelled() {
        return Err("已取消".into());
    }
    let png = match capture_preview_png(win).await {
        Ok(b) => b,
        Err(e) => {
            if job.is_cancelled() {
                return Err("已取消".into());
            }
            return Err(e);
        }
    };
    if png.is_empty() {
        return Ok(None);
    }
    let (w, h, data) = decode_png_rgba(&png)?;
    Ok(Some((w, h, data)))
}

/// 创建离屏舞台窗口、注入 shim、调用 __mvInit、等 __mvReady、捕获 t=0 首帧。
async fn open_stage(
    app: &AppHandle,
    core: &Core,
    job: &Job,
    payload: &MvPayload,
    duration: f64,
    cover_data_url: &str,
    spectrum: Option<&StageSpectrum>,
) -> Result<(WebviewWindow, Vec<u8>), String> {
    destroy_stage_window(app);
    wait_stage_window_gone(app, 2000).await;
    if job.is_cancelled() {
        return Err("已取消".into());
    }
    let data_dir = core.data_dir.join("webview-mv-stage");
    let _ = std::fs::create_dir_all(&data_dir);

    // 必须让舞台真正处于 visible 状态（不能隐藏/minimize），否则 WebView2 可能不产出画面；
    // 因此窗口放到屏幕外，并通过 browser args 关闭后台/遮挡节流，保证 rAF 正常触发。
    let win = WebviewWindowBuilder::new(app, STAGE_LABEL, WebviewUrl::App("index.html#/mv-export".into()))
        .title("BiliMusic MV Export")
        .inner_size(STAGE_WIDTH, STAGE_HEIGHT)
        .position(OFFSCREEN_X, OFFSCREEN_Y)
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .shadow(false)
        .focused(false)
        .visible(true)
        .zoom_hotkeys_enabled(false)
        .data_directory(data_dir)
        .additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion \
             --disable-background-timer-throttling --disable-renderer-backgrounding \
             --disable-backgrounding-occluded-windows",
        )
        .initialization_script(include_str!("shim.js"))
        .build()
        .map_err(|e| format!("创建导出舞台失败：{}", e))?;
    let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
        OFFSCREEN_X as i32,
        OFFSCREEN_Y as i32,
    )));

    let init: Result<Vec<u8>, String> = async {
        // 1) 等舞台模块加载（__mvInit / __mvSetTime 已挂上）
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if job.is_cancelled() {
                return Err("已取消".to_string());
            }
            if let Ok(v) = execute_script(
                &win,
                "(typeof window.__mvInit === 'function' && typeof window.__mvSetTime === 'function')"
                    .to_string(),
            )
            .await
            {
                if v.trim() == "true" {
                    break;
                }
            }
            if Instant::now() >= deadline {
                return Err("导出页面加载超时".to_string());
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }

        // 2) 组装舞台 payload（与 electron/mvExport.ts openStage 相同字段）
        let mut stage = serde_json::Map::new();
        stage.insert("title".into(), json!(payload.title));
        stage.insert("artist".into(), json!(payload.artist));
        stage.insert("cover".into(), json!(cover_data_url));
        stage.insert("duration".into(), json!(duration));
        stage.insert("startTime".into(), json!(0));
        stage.insert(
            "lyrics".into(),
            serde_json::to_value(&payload.lyrics).unwrap_or_else(|_| json!([])),
        );
        stage.insert("watermark".into(), json!(payload.watermark));
        stage.insert("clean".into(), json!(payload.clean));
        stage.insert("visualizer".into(), json!(payload.visualizer && !payload.clean));
        stage.insert("coverFit".into(), json!(payload.cover_fit));
        if let Some(sp) = spectrum {
            stage.insert("spectrum".into(), json!(sp.base64));
            stage.insert("spectrumHz".into(), json!(sp.hz));
            stage.insert("spectrumBars".into(), json!(sp.bars));
        }
        let stage_json = serde_json::to_string(&Value::Object(stage))
            .map_err(|e| format!("序列化舞台参数失败：{}", e))?;
        let init_script = format!(
            "window.__mvInit({})",
            serde_json::to_string(&stage_json).map_err(|e| format!("序列化舞台参数失败：{}", e))?
        );
        if let Err(e) = execute_script(&win, init_script).await {
            if job.is_cancelled() {
                return Err("已取消".to_string());
            }
            return Err(format!("注入舞台参数失败：{}", e));
        }

        // 3) 等字体/封面就绪（舞台置 __mvReady = true）
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if job.is_cancelled() {
                return Err("已取消".to_string());
            }
            if let Ok(v) = execute_script(&win, "window.__mvReady === true".to_string()).await {
                if v.trim() == "true" {
                    break;
                }
            }
            if Instant::now() >= deadline {
                return Err("导出页面加载超时".to_string());
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }

        // 4) 捕获 t=0 首帧：先步进（把初始状态渲染出来），再取 PNG；失败重试一次
        let _ = step_and_wait_paint(&win, 0.0, job).await?;
        let mut png: Vec<u8> = Vec::new();
        match capture_preview_png(&win).await {
            Ok(b) => png = b,
            Err(e) => {
                if job.is_cancelled() {
                    return Err("已取消".to_string());
                }
                eprintln!("[mvExport] 首帧截图失败，重试: {}", e);
            }
        }
        if png.is_empty() {
            tokio::time::sleep(Duration::from_millis(200)).await;
            if job.is_cancelled() {
                return Err("已取消".to_string());
            }
            png = capture_preview_png(&win).await.map_err(|e| {
                if job.is_cancelled() {
                    "已取消".to_string()
                } else {
                    e
                }
            })?;
        }
        if png.is_empty() {
            return Err("首帧未产生（舞台未渲染）".into());
        }
        Ok(png)
    }
    .await;

    match init {
        Ok(png) => Ok((win, png)),
        Err(e) => {
            destroy_stage_window(app);
            Err(e)
        }
    }
}

// ===== 捕获 + 流式编码 =====

enum WriteFailure {
    Cancelled,
    Io(std::io::Error),
}

async fn write_with_cancel(
    stdin: &mut tokio::process::ChildStdin,
    data: &[u8],
    job: &Job,
) -> Result<(), WriteFailure> {
    let mut off = 0usize;
    while off < data.len() {
        if job.is_cancelled() {
            return Err(WriteFailure::Cancelled);
        }
        let res = tokio::select! {
            biased;
            r = stdin.write(&data[off..]) => Some(r),
            _ = tokio::time::sleep(Duration::from_millis(30)) => None,
        };
        match res {
            None => continue,
            Some(Ok(0)) => {
                return Err(WriteFailure::Io(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "写入 stdin 失败",
                )))
            }
            Some(Ok(n)) => off += n,
            Some(Err(e)) => {
                if job.is_cancelled() {
                    return Err(WriteFailure::Cancelled);
                }
                return Err(WriteFailure::Io(e));
            }
        }
    }
    Ok(())
}

fn encoder_label(candidate: &EncoderCandidate) -> String {
    if candidate.codec == "libx264" {
        "合成视频".to_string()
    } else {
        format!(
            "合成视频（{}）",
            candidate
                .codec
                .replace("h264_", "")
                .to_ascii_uppercase()
        )
    }
}

#[allow(clippy::too_many_arguments)]
async fn capture_and_encode_inner(
    app: &AppHandle,
    job: &Job,
    win: &WebviewWindow,
    times: &[f64],
    duration: f64,
    ffmpeg_path: &Path,
    audio_path: &Path,
    audio_args: &[String],
    first_png: Vec<u8>,
    output_path: &Path,
    candidate: &EncoderCandidate,
) -> Result<(), String> {
    let frame_at = |t: f64| -> i64 { (t * FPS).round() as i64 };
    let total_frames = frame_at(duration).max(1);
    let mut plan: Vec<(f64, usize)> = Vec::new();
    for i in 0..times.len() {
        let start = frame_at(times[i]);
        let end = if i + 1 < times.len() { frame_at(times[i + 1]) } else { total_frames };
        let copies = end - start;
        if copies > 0 {
            plan.push((times[i], copies as usize));
        }
    }
    if plan.is_empty() {
        return Err("捕获时间轴为空".into());
    }

    // 先解码首帧确定真实像素尺寸（DPI 缩放后可能与 1280x720 不同）
    let (mut width, mut height, first_rgba) = decode_png_rgba(&first_png)?;
    let mut last_rgba: Option<Vec<u8>> = Some(first_rgba);
    if plan[0].0 > 0.0 {
        match capture_at(win, plan[0].0, job).await? {
            Some((w, h, data)) => {
                width = w;
                height = h;
                last_rgba = Some(data);
            }
            None => return Err("首帧未产生（舞台未渲染）".into()),
        }
    }
    let expect_bytes = width as usize * height as usize * 4;
    if last_rgba.as_ref().map(|b| b.len()).unwrap_or(0) != expect_bytes {
        return Err("首帧未产生（舞台未渲染）".into());
    }

    // 组装 ffmpeg 参数（RGBA rawvideo 直送 stdin）
    let mut args: Vec<String> = Vec::new();
    for a in ["-y", "-hide_banner", "-nostats", "-f", "rawvideo", "-pix_fmt", "rgba", "-s"] {
        args.push(a.to_string());
    }
    args.push(format!("{}x{}", width, height));
    for a in ["-r", "60", "-i", "-", "-i"] {
        args.push(a.to_string());
    }
    args.push(audio_path.to_string_lossy().to_string());
    for a in [
        "-vf",
        &format!("scale={}:{}:flags=lanczos,format=yuv420p", OUT_WIDTH, OUT_HEIGHT),
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-c:v",
    ] {
        args.push(a.to_string());
    }
    args.push(candidate.codec.clone());
    for a in &candidate.quality_args {
        args.push(a.clone());
    }
    for a in audio_args {
        args.push(a.clone());
    }
    args.push("-t".into());
    args.push(format!("{:.3}", duration));
    for a in ["-movflags", "+faststart", "-progress", "pipe:1"] {
        args.push(a.to_string());
    }
    args.push(output_path.to_string_lossy().to_string());

    let mut cmd = base_ffmpeg(ffmpeg_path);
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("ffmpeg 启动失败: {}. ffmpegPath={}", e, ffmpeg_path.display()))?;
    let stderr_buf = Arc::new(Mutex::new(String::new()));
    spawn_stderr_reader(child.stderr.take(), stderr_buf.clone());
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "ffmpeg 启动失败: stdin 不可用".to_string())?;

    let mut written: usize = 0;
    let mut failure: Option<std::io::Error> = None;
    for (i, (time, copies)) in plan.iter().enumerate() {
        if job.is_cancelled() {
            drop(stdin);
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err("已取消".into());
        }
        if i > 0 {
            match capture_at(win, *time, job).await? {
                Some((_w, _h, data)) => {
                    if data.len() != expect_bytes {
                        drop(stdin);
                        let _ = child.start_kill();
                        let _ = child.wait().await;
                        return Err(format!(
                            "帧尺寸不一致：位图 {} 字节，期望 {}（{}×{}）",
                            data.len(),
                            expect_bytes,
                            width,
                            height
                        ));
                    }
                    last_rgba = Some(data);
                }
                None => {
                    // 该采样没有产生新画面（等待超时），沿用上一帧
                }
            }
        }
        let Some(rgba) = last_rgba.as_ref() else {
            drop(stdin);
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err("未捕获到任何可用的帧".into());
        };
        let mut write_err: Option<std::io::Error> = None;
        let mut cancelled = false;
        for _ in 0..*copies {
            match write_with_cancel(&mut stdin, rgba, job).await {
                Ok(()) => {}
                Err(WriteFailure::Cancelled) => {
                    cancelled = true;
                    break;
                }
                Err(WriteFailure::Io(e)) => {
                    write_err = Some(e);
                    break;
                }
            }
        }
        if cancelled {
            drop(stdin);
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err("已取消".into());
        }
        if let Some(e) = write_err {
            failure = Some(e);
            break;
        }
        written += *copies;
        if written % 5 == 0 || written >= total_frames as usize {
            let percent = stage_percent("render", written as f64 / total_frames as f64);
            emit_progress(
                app,
                json!({
                    "phase": "render",
                    "percent": percent,
                    "message": format!("渲染播放页 {}/{} 帧", written, total_frames)
                }),
            );
        }
    }

    drop(stdin);

    if let Some(io_err) = failure {
        // 管道已断：稍等子进程退出以拿到真实错误（最多 2 秒）
        let started = Instant::now();
        let mut exited: Option<std::process::ExitStatus> = None;
        loop {
            if job.is_cancelled() {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Err("已取消".into());
            }
            match child.try_wait() {
                Ok(Some(st)) => {
                    exited = Some(st);
                    break;
                }
                Ok(None) => {}
                Err(_) => break,
            }
            if started.elapsed() > Duration::from_millis(2000) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        return match exited {
            Some(st) => {
                if st.success() {
                    Err(format!("ffmpeg 管道写入失败: {}", io_err))
                } else {
                    let stderr = stderr_snapshot(&stderr_buf);
                    Err(ffmpeg_exit_error(&st, &stderr, 500))
                }
            }
            None => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                Err(format!("ffmpeg 管道写入失败: {}", io_err))
            }
        };
    }

    let label = encoder_label(candidate);
    emit_progress(
        app,
        json!({ "phase": "compose", "percent": COMPOSE_PERCENT, "message": label }),
    );
    let status = wait_child(&mut child, job).await?;
    if !status.success() {
        let stderr = stderr_snapshot(&stderr_buf);
        return Err(ffmpeg_exit_error(&status, &stderr, 500));
    }
    Ok(())
}

/// 打开舞台 → 逐帧捕获并流式编码 → 销毁窗口（失败/取消也回收）。
#[allow(clippy::too_many_arguments)]
async fn capture_and_encode(
    app: &AppHandle,
    core: &Core,
    job: &Job,
    payload: &MvPayload,
    times: &[f64],
    duration: f64,
    ffmpeg_path: &Path,
    audio_path: &Path,
    audio_args: &[String],
    cover_data_url: &str,
    spectrum: Option<&StageSpectrum>,
    output_path: &Path,
    candidate: &EncoderCandidate,
) -> Result<(), String> {
    let (win, first_png) = match open_stage(app, core, job, payload, duration, cover_data_url, spectrum).await {
        Ok(v) => v,
        Err(e) => {
            destroy_stage_window(app);
            wait_stage_window_gone(app, 2000).await;
            return Err(e);
        }
    };
    let res = capture_and_encode_inner(
        app,
        job,
        &win,
        times,
        duration,
        ffmpeg_path,
        audio_path,
        audio_args,
        first_png,
        output_path,
        candidate,
    )
    .await;
    destroy_stage_window(app);
    wait_stage_window_gone(app, 2000).await;
    res
}

// ===== 编码器候选 / 失败归类（encoders.ts） =====

fn gpu_vendor_from_text(s: &str) -> Option<&'static str> {
    let s = s.to_ascii_lowercase();
    if s.contains("nvidia") || s.contains("geforce") || s.contains("quadro") {
        Some("nvidia")
    } else if s.contains("intel") {
        Some("intel")
    } else if s.contains("amd") || s.contains("radeon") || s.contains("advanced micro devices") {
        Some("amd")
    } else if s.contains("apple") {
        Some("apple")
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn detect_gpu_vendors() -> Vec<String> {
    use winreg::enums::HKEY_LOCAL_MACHINE;
    use winreg::RegKey;
    let mut vendors: Vec<String> = Vec::new();
    let path = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
    let Ok(root) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(path) else {
        return vendors;
    };
    for name in root.enum_keys().flatten() {
        let Ok(sub) = root.open_subkey(&name) else { continue };
        let desc: String = sub.get_value("DriverDesc").unwrap_or_default();
        let provider: String = sub.get_value("ProviderName").unwrap_or_default();
        let s = format!("{} {}", desc, provider);
        if let Some(v) = gpu_vendor_from_text(&s) {
            if !vendors.iter().any(|x| x == v) {
                vendors.push(v.to_string());
            }
        }
    }
    vendors
}

#[cfg(not(target_os = "windows"))]
fn detect_gpu_vendors() -> Vec<String> {
    Vec::new()
}

fn encoder_by_vendor(vendor: &str) -> EncoderCandidate {
    match vendor {
        "nvidia" => EncoderCandidate::new("h264_nvenc", &["-preset", "p4", "-cq", "23"]),
        "amd" => EncoderCandidate::new("h264_amf", &["-quality", "balanced"]),
        "intel" => EncoderCandidate::new("h264_qsv", &["-global_quality", "23"]),
        "apple" => EncoderCandidate::new("h264_videotoolbox", &["-b:v", "5M"]),
        _ => EncoderCandidate::new("libx264", &["-preset", "veryfast", "-crf", "20"]),
    }
}

fn cpu_fallback() -> EncoderCandidate {
    EncoderCandidate::new("libx264", &["-preset", "veryfast", "-crf", "20"])
}

/// GPU 厂商排序（nvidia → amd → intel → apple），libx264 恒为保底。
fn order_encoders_for(vendors: &[String], platform: &str) -> Vec<EncoderCandidate> {
    let known: Vec<&str> = ["nvidia", "amd", "intel", "apple"]
        .iter()
        .copied()
        .filter(|v| vendors.iter().any(|x| x == v))
        .collect();
    if known.is_empty() {
        if platform == "darwin" {
            return vec![encoder_by_vendor("apple"), cpu_fallback()];
        }
        return vec![
            encoder_by_vendor("nvidia"),
            encoder_by_vendor("intel"),
            encoder_by_vendor("amd"),
            cpu_fallback(),
        ];
    }
    let mut list: Vec<EncoderCandidate> = known.into_iter().map(encoder_by_vendor).collect();
    list.push(cpu_fallback());
    list
}

fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    }
}

fn resolve_encoder_candidates() -> Vec<EncoderCandidate> {
    order_encoders_for(&detect_gpu_vendors(), platform_name())
}

/// ffmpeg 失败归类：fatal（输入/输出侧不可恢复）/ encoder（编码器自身）/ unknown。
fn classify_ffmpeg_failure(message: &str) -> &'static str {
    if message.is_empty() {
        return "unknown";
    }
    let lower = message.to_ascii_lowercase();
    const FATAL: [&str; 8] = [
        "no space left on device",
        "permission denied",
        "read-only file system",
        "matches no streams",
        "invalid data found when processing input",
        "could not find codec parameters",
        "no such file or directory",
        "is a directory",
    ];
    if FATAL.iter().any(|p| lower.contains(p)) {
        return "fatal";
    }
    const ENCODER: [&str; 11] = [
        "error while opening encoder",
        "error initializing output stream",
        "cannot load",
        "device failed",
        "unknown encoder",
        "function not implemented",
        "no capable devices",
        "openencodesessionex failed",
        "encode not supported",
        "epipe",
        "err_stream",
    ];
    if ENCODER.iter().any(|p| lower.contains(p)) {
        return "encoder";
    }
    // /encoder .{0,40}not found/i
    if let Some(idx) = lower.find("encoder") {
        let tail: String = lower[idx + "encoder".len()..].chars().take(48).collect();
        if tail.contains("not found") {
            return "encoder";
        }
    }
    // /not supported by .{0,20}encoder/i
    if let Some(idx) = lower.find("not supported by") {
        let tail: String = lower[idx + "not supported by".len()..].chars().take(26).collect();
        if tail.contains("encoder") {
            return "encoder";
        }
    }
    "unknown"
}

#[allow(clippy::too_many_arguments)]
async fn encode_with_fallback(
    app: &AppHandle,
    core: &Core,
    job: &Job,
    payload: &MvPayload,
    times: &[f64],
    duration: f64,
    ffmpeg_path: &Path,
    audio_path: &Path,
    audio_args: &[String],
    cover_data_url: &str,
    spectrum: Option<&StageSpectrum>,
    output_path: &Path,
) -> Result<(), String> {
    let all = resolve_encoder_candidates();
    let candidates: Vec<EncoderCandidate> = {
        let failed = lock(failed_encoders());
        all.into_iter().filter(|c| !failed.contains(&c.codec)).collect()
    };
    if candidates.is_empty() {
        return Err("没有可用编码器（本次会话内候选均已失败），请重启应用后重试".into());
    }
    let mut last_error = String::new();
    for candidate in candidates {
        if job.is_cancelled() {
            return Err("已取消".into());
        }
        let codec = candidate.codec.clone();
        match capture_and_encode(
            app,
            core,
            job,
            payload,
            times,
            duration,
            ffmpeg_path,
            audio_path,
            audio_args,
            cover_data_url,
            spectrum,
            output_path,
            &candidate,
        )
        .await
        {
            Ok(()) => return Ok(()),
            Err(e) => {
                if job.is_cancelled() {
                    return Err("已取消".into());
                }
                last_error = e;
                let kind = classify_ffmpeg_failure(&last_error);
                let from_encoder = last_error.starts_with("ffmpeg") || kind == "encoder";
                if !from_encoder {
                    return Err(last_error);
                }
                if kind == "fatal" {
                    return Err(last_error);
                }
                if kind == "encoder" {
                    lock(failed_encoders()).insert(codec.clone());
                    eprintln!(
                        "[mvExport] encoder {} unavailable, falling back: {}",
                        codec, last_error
                    );
                } else {
                    eprintln!(
                        "[mvExport] encoder {} failed (unclassified), retry next: {}",
                        codec, last_error
                    );
                }
            }
        }
    }
    Err(format!("视频合成失败（已尝试全部编码器）：{}", last_error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage_percent_matches_electron_windows() {
        assert_eq!(stage_percent("audio", 0.0), 0);
        assert_eq!(stage_percent("audio", 1.0), 9);
        assert_eq!(stage_percent("analyze", 0.0), 10);
        assert_eq!(stage_percent("analyze", 1.0), 24);
        assert_eq!(stage_percent("render", 0.0), 25);
        assert_eq!(stage_percent("render", 1.0), 98);
    }

    #[test]
    fn capture_times_include_lyrics_and_grid() {
        let lyrics = vec![
            Lyric { time: 0.0, text: "a".into() },
            Lyric { time: 0.35, text: "b".into() },
            Lyric { time: 2.0, text: "".into() },
        ];
        let times = build_capture_times(&lyrics, 1.0, 0.5, 100.0);
        assert_eq!(times[0], 0.0);
        assert!(times.contains(&0.35));
        assert!(times.contains(&0.5));
        assert!(!times.contains(&2.0));
    }

    #[test]
    fn silence_produces_zero_bars() {
        let pcm = vec![0i16; 4410];
        let mut analyzer = FrameAnalyzer::new(FFT_SIZE, BAR_COUNT, ANALYSER_SMOOTHING, DISPLAY_SMOOTHING);
        let bars = analyzer.analyze_frame(&pcm, 0);
        assert_eq!(bars.len(), BAR_COUNT);
        assert!(bars.iter().all(|v| *v == 0.0));
    }

    #[test]
    fn classify_flags_encoder_and_fatal() {
        assert_eq!(classify_ffmpeg_failure("ffmpeg 失败: device failed -17"), "encoder");
        assert_eq!(classify_ffmpeg_failure("ffmpeg 失败: No space left on device"), "fatal");
        assert_eq!(classify_ffmpeg_failure("ffmpeg 失败: something odd"), "unknown");
    }

    #[test]
    fn filename_sanitize() {
        assert_eq!(safe_file_name("a/b:c*?"), "a_b_c__");
        assert_eq!(safe_file_name("   "), "mv");
    }
}
