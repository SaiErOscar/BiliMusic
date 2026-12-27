//! B 站音频 / 视频下载（参考 electron/biliApi.ts 的 downloadAudio / downloadVideo）
use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

use crate::commands::unwrap_proxy_url;
use crate::ffmpeg;
use crate::state::{Core, BILI_REFERER, BILI_UA};

fn arg_str(args: &[Value], i: usize) -> String {
    match args.get(i) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn sanitize_filename(filename: &str) -> String {
    let mut s = filename.replace("..", "_");
    for ch in ['\\', '/', ':', '*', '?', '"', '<', '>', '|'] {
        s = s.replace(ch, "_");
    }
    let collapsed: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.trim().to_string()
}

async fn hide_windows(p: &Path) {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = tokio::process::Command::new("attrib");
        cmd.arg("+h").arg(p);
        cmd.stdout(Stdio::null()).stderr(Stdio::null()).stdin(Stdio::null());
        let _ = cmd.status().await;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = p;
    }
}

async fn mark_folder_purpose(app: &AppHandle, dir: &str, kind: &str) {
    use tauri::Manager;
    let default_dir = app
        .path()
        .audio_dir()
        .map(|d| d.join("BiliMusic"))
        .unwrap_or_default();
    let dir_path = Path::new(dir);
    if dir_path == default_dir {
        return;
    }
    if !dir_path.is_absolute() || dir.contains('\0') || dir.split(['/', '\\']).any(|s| s == "..") {
        return;
    }
    let entries = match tokio::fs::read_dir(dir_path).await {
        Ok(mut rd) => {
            let mut names = vec![];
            while let Ok(Some(e)) = rd.next_entry().await {
                names.push(e.file_name().to_string_lossy().to_string());
            }
            names
        }
        Err(_) => return,
    };
    if entries.iter().any(|e| e == ".bilimusic-video" || e == ".bilimusic-audio") {
        return;
    }
    let meaningful: Vec<_> = entries
        .iter()
        .filter(|e| e.as_str() != ".tmp" && !e.starts_with(".bilimusic-"))
        .collect();
    if !meaningful.is_empty() {
        return;
    }
    let marker = dir_path.join(if kind == "video" { ".bilimusic-video" } else { ".bilimusic-audio" });
    if tokio::fs::write(&marker, b"").await.is_ok() {
        hide_windows(&marker).await;
    }
}

async fn download_stream_to_file(
    app: &AppHandle,
    core: &Core,
    url: &str,
    file_path: &Path,
    filename: &str,
) -> Result<u64, String> {
    let mut rb = core
        .http_long
        .get(url)
        .header("Referer", BILI_REFERER)
        .header("User-Agent", BILI_UA);
    let ck = core.cookie_header();
    if !ck.is_empty() {
        rb = rb.header("Cookie", ck);
    }
    let resp = rb.send().await.map_err(|e| format!("下载失败：{}", e))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败: HTTP {}", resp.status().as_u16()));
    }
    let total = resp.content_length().unwrap_or(0);
    let mut file = tokio::fs::File::create(file_path)
        .await
        .map_err(|e| format!("创建文件失败：{}", e))?;
    use futures_util::StreamExt;
    let mut stream = resp.bytes_stream();
    let mut received: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("下载中断：{}", e))?;
        file.write_all(&chunk).await.map_err(|e| format!("写入失败：{}", e))?;
        received += chunk.len() as u64;
        if total > 0 && last_emit.elapsed().as_millis() >= 200 {
            let _ = app.emit(
                "bili:download-progress",
                json!({
                    "filename": filename,
                    "received": received,
                    "total": total,
                    "percent": ((received as f64 / total as f64) * 100.0).round() as u32
                }),
            );
            last_emit = std::time::Instant::now();
        }
    }
    file.flush().await.ok();
    Ok(received)
}

async fn run_ffmpeg(ffmpeg_path: &Path, args: &[String]) -> Result<(), String> {
    let mut cmd = tokio::process::Command::new(ffmpeg_path);
    cmd.args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().await.map_err(|e| format!("ffmpeg 启动失败: {}. ffmpegPath={}", e, ffmpeg_path.display()))?;
    if out.status.success() {
        Ok(())
    } else {
        let err = String::from_utf8_lossy(&out.stderr);
        let tail: String = err.chars().rev().take(500).collect::<String>().chars().rev().collect();
        Err(format!("ffmpeg 失败 (exit {:?}): {}", out.status.code(), tail))
    }
}

fn meta_args(options: &Value) -> Vec<String> {
    let mut args = vec![];
    if let Some(a) = options.get("artist").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        args.push("-metadata".to_string());
        args.push(format!("artist={}", a));
    }
    if let Some(t) = options.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        args.push("-metadata".to_string());
        args.push(format!("title={}", t));
    }
    args
}

pub async fn download_audio(app: &AppHandle, core: &Core, args: &[Value]) -> Result<Value, String> {
    let audio_url = unwrap_proxy_url(core, &arg_str(args, 0));
    let filename = sanitize_filename(&arg_str(args, 1));
    let custom_dir = args.get(2).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let options = args.get(3).cloned().unwrap_or(Value::Null);
    let dir = custom_dir.unwrap_or_else(|| core.data_dir.join("downloads").to_string_lossy().to_string());
    tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
    let file_path = Path::new(&dir).join(&filename);
    mark_folder_purpose(app, &dir, "audio").await;

    let received = download_stream_to_file(app, core, &audio_url, &file_path, &filename).await?;

    // 元数据嵌入（失败不影响下载结果）
    let artist = options.get("artist").and_then(|v| v.as_str()).unwrap_or("");
    let title = options.get("title").and_then(|v| v.as_str()).unwrap_or("");
    if !artist.is_empty() || !title.is_empty() {
        if let Ok(res_dir) = {
            use tauri::Manager;
            app.path().resource_dir()
        } {
            if let Ok(ff) = ffmpeg::ensure(core, &res_dir).await {
                let tmp_path = PathBuf::from(format!("{}.tmp_meta", file_path.to_string_lossy()));
                if tokio::fs::rename(&file_path, &tmp_path).await.is_ok() {
                    let mut ff_args: Vec<String> = vec![
                        "-i".into(), tmp_path.to_string_lossy().to_string(),
                        "-c:a".into(), "copy".into(),
                    ];
                    ff_args.extend(meta_args(&options));
                    ff_args.push("-y".into());
                    ff_args.push(file_path.to_string_lossy().to_string());
                    if run_ffmpeg(&ff, &ff_args).await.is_ok() {
                        let _ = tokio::fs::remove_file(&tmp_path).await;
                    } else {
                        let _ = tokio::fs::rename(&tmp_path, &file_path).await;
                    }
                }
            }
        }
    }

    // 歌词文件
    if let Some(lyric) = options.get("lyricContent").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        let lyric_path = file_path.with_extension("lrc");
        let _ = tokio::fs::write(&lyric_path, lyric).await;
    }

    Ok(json!({ "filePath": file_path.to_string_lossy(), "size": received }))
}

pub async fn download_video(app: &AppHandle, core: &Core, args: &[Value]) -> Result<Value, String> {
    use tauri::Manager;
    let video_url = unwrap_proxy_url(core, &arg_str(args, 0));
    let audio_url = unwrap_proxy_url(core, &arg_str(args, 1));
    let filename = sanitize_filename(&arg_str(args, 2));
    let custom_dir = args.get(3).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let options = args.get(4).cloned().unwrap_or(Value::Null);
    let dir = custom_dir.unwrap_or_else(|| core.data_dir.join("downloads").to_string_lossy().to_string());
    tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
    let output_name = if filename.ends_with(".mp4") { filename.clone() } else { format!("{}.mp4", filename) };
    let output_path = Path::new(&dir).join(&output_name);

    let res_dir = app.path().resource_dir().unwrap_or_else(|_| core.data_dir.clone());
    let ff = ffmpeg::ensure(core, &res_dir).await?;

    let tmp_dir = Path::new(&dir).join(".tmp");
    tokio::fs::create_dir_all(&tmp_dir).await.map_err(|e| e.to_string())?;
    hide_windows(&tmp_dir).await;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let tmp_video = tmp_dir.join(format!("{}_video.m4s", ts));
    let tmp_audio = tmp_dir.join(format!("{}_audio.m4s", ts));
    mark_folder_purpose(app, &dir, "video").await;

    let result: Result<u64, String> = async {
        // 方案 A：流式下载音视频到临时文件 → ffmpeg 合并
        let (vr, ar) = tokio::join!(
            download_stream_to_file(app, core, &video_url, &tmp_video, &output_name),
            download_stream_to_file(app, core, &audio_url, &tmp_audio, &output_name)
        );
        let _ = vr?;
        let _ = ar?;
        let mut ff_args: Vec<String> = vec![
            "-i".into(), tmp_video.to_string_lossy().to_string(),
            "-i".into(), tmp_audio.to_string_lossy().to_string(),
            "-c:v".into(), "copy".into(),
            "-c:a".into(), "copy".into(),
        ];
        ff_args.extend(meta_args(&options));
        ff_args.push("-y".into());
        ff_args.push(output_path.to_string_lossy().to_string());
        run_ffmpeg(&ff, &ff_args).await?;
        let size = tokio::fs::metadata(&output_path).await.map(|m| m.len()).unwrap_or(0);
        Ok(size)
    }
    .await;

    let final_result = match result {
        Ok(size) => Ok(size),
        Err(e1) => {
            // 方案 B：ffmpeg 直接从 URL 拉取并合并
            let headers = format!("Referer: {}\r\nUser-Agent: {}\r\n", BILI_REFERER, BILI_UA);
            let mut ff_args: Vec<String> = vec![
                "-headers".into(), headers,
                "-i".into(), video_url.clone(),
                "-i".into(), audio_url.clone(),
                "-c:v".into(), "copy".into(),
                "-c:a".into(), "copy".into(),
            ];
            ff_args.extend(meta_args(&options));
            ff_args.push("-y".into());
            ff_args.push(output_path.to_string_lossy().to_string());
            match run_ffmpeg(&ff, &ff_args).await {
                Ok(()) => {
                    let size = tokio::fs::metadata(&output_path).await.map(|m| m.len()).unwrap_or(0);
                    Ok(size)
                }
                Err(e2) => Err(format!("视频下载失败。主方案: {}; 备用方案: {}", e1, e2)),
            }
        }
    };
    let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
    let size = final_result?;

    if let Some(lyric) = options.get("lyricContent").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        let lyric_path = output_path.with_extension("lrc");
        let _ = tokio::fs::write(&lyric_path, lyric).await;
    }
    Ok(json!({ "filePath": output_path.to_string_lossy(), "size": size }))
}

