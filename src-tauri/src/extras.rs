//! 扩展能力：AI 配置、用户画像、WebDAV、备份文件、歌单 M3U、开机自启（参考 electron/ai.ts 等）
//!
//! 存储与加密口径：
//! - 密钥/密码落盘在 `core.data_dir`（= Electron 的 userData），文件名与 Electron 完全一致：
//!   `ai.json` / `webdav.json` / `user-profile.md` / `ai-learned.json`。
//! - Windows 上用 DPAPI（`CryptProtectData` / `CryptUnprotectData`，当前用户作用域、无额外熵）加密，
//!   密文以 `enc:` 前缀 + 标准 base64 存盘，与 Electron safeStorage（Windows 上同样是 DPAPI）同形；
//!   解不开时按 Electron 口径返回空密钥/空密码，绝不降级明文（WebDAV 在加密不可用时沿用 Electron 的 `plain:` 兜底）。
//! - 明文只在内存里短暂存在。

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::state::Core;

const AI_CONFIG_FILE: &str = "ai.json";
const WEBDAV_CONFIG_FILE: &str = "webdav.json";
const PROFILE_FILE: &str = "user-profile.md";
const LEARNED_FILE: &str = "ai-learned.json";
/// 画像文件大小上限（与 electron/profile.ts 的 PROFILE_MAX_BYTES 一致）
const PROFILE_MAX_BYTES: usize = 8 * 1024;
/// 自动学习小节的标题；追加时据此判断是否已存在
const LEARNED_SECTION: &str = "## AI 记录（自动生成，勿手改）";
const SYNC_DIR: &str = "bilimusic";
const AUTOSTART_TASK_NAME: &str = "BiliMusic";
/// v1.5.3：Linux XDG autostart 的 .desktop 文件名（$XDG_CONFIG_HOME/autostart/bilimusic.desktop）
#[cfg(target_os = "linux")]
const AUTOSTART_DESKTOP_FILE: &str = "bilimusic.desktop";

/// 用户画像首次创建时的注释头（与 electron/profile.ts 的 PROFILE_HEADER 逐字一致）
const PROFILE_HEADER: &str = "# 用户画像\n\n<!--\n  这份文件用于让 AI 更懂你的口味，内容会随每次 AI 请求发送给你所配置的 AI 服务商。\n  只存本地，不上传开发者。\n\n  写什么都行：喜欢的曲风、常听的场景、不想听到的类型、讨厌的编曲……\n  例：喜欢安静的女声和钢琴；写代码时不想听人声；讨厌过于吵闹的电子乐。\n-->\n\n";

pub async fn handle(app: &AppHandle, core: &Core, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match channel {
        // ===== AI 配置 =====
        "ai:get-config" => Some(Ok(ai_get_config(core))),
        "ai:set-config" => Some(ai_set_config(core, args)),

        // ===== 用户画像 =====
        "profile:read" => Some(Ok(profile_read(core))),
        "profile:open" => Some(Ok(profile_open(app, core))),
        "profile:reveal" => Some(Ok(profile_reveal(app, core))),
        "profile:get-learned" => Some(Ok(read_learned(core))),
        "profile:apply-learned" => Some(Ok(profile_apply_learned(core))),
        "profile:clear-learned" => Some(Ok(profile_clear_learned(core))),
        "profile:record" => Some(Ok(profile_record(core, args))),
        "profile:record-playlist" => Some(Ok(profile_record_playlist(core, args))),
        "profile:write-text" => Some(Ok(profile_write_text(core, args))),
        "profile:set-learned" => Some(Ok(profile_set_learned(core, args))),

        // ===== WebDAV =====
        "webdav:configure" => Some(Ok(webdav_configure(core, args))),
        "webdav:get-config" => Some(Ok(webdav_get_config(core))),
        "webdav:test" => Some(Ok(webdav_test(core).await)),
        "webdav:get" => Some(Ok(webdav_get(core, args).await)),
        "webdav:put" => Some(Ok(webdav_put(core, args).await)),
        "webdav:delete" => Some(Ok(webdav_delete(core, args).await)),
        "webdav:clear" => Some(Ok(webdav_clear(core))),

        // ===== 备份文件 =====
        "backup:saveFile" => Some(Ok(backup_save_file(app, args).await)),
        "backup:openFile" => Some(Ok(backup_open_file(app).await)),
        "backup:deleteFile" => Some(Ok(backup_delete_file(args))),

        // ===== 歌单 M3U =====
        "playlist:exportM3u" => Some(Ok(playlist_export_m3u(app, args).await)),
        "playlist:importM3u" => Some(Ok(playlist_import_m3u(app).await)),

        // ===== 开机自启 =====
        "autostart:get" => Some(Ok(autostart_get().await)),
        "autostart:set" => Some(Ok(autostart_set(args).await)),

        _ => None,
    }
}

// ============================================================================
// 通用小工具
// ============================================================================

fn arg_str(args: &[Value], i: usize) -> Option<String> {
    match args.get(i) {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        _ => None,
    }
}

fn arg_bool(args: &[Value], i: usize) -> bool {
    match args.get(i) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => s == "true",
        Some(Value::Number(n)) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        _ => false,
    }
}

/// 近似 JS `String(v || '')`：字符串原样、数字/布尔转文本、其余为空串。
fn js_string(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

/// 把 f64 写成 JSON 数字：整数写整数（与 JS 数字序列化一致），否则写浮点。
fn json_num_f64(n: f64) -> Value {
    if !n.is_finite() {
        return json!(0);
    }
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        json!(n as i64)
    } else {
        serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(json!(0))
    }
}

fn fmt_js_num(n: f64) -> String {
    if !n.is_finite() {
        return "0".to_string();
    }
    if n.fract() == 0.0 && n.abs() < 9e15 {
        (n as i64).to_string()
    } else {
        format!("{}", n)
    }
}

fn now_unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 公历日期（Howard Hinnant 的 civil_from_days 算法）：days 为 1970-01-01 起的天数。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as i64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `new Date().toISOString()` 同形：`YYYY-MM-DDTHH:mm:ss.sssZ`（UTC）
fn iso_now() -> String {
    let ms = now_unix_ms();
    let secs = (ms / 1000) as i64;
    let millis = (ms % 1000) as u32;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        millis
    )
}

fn tmp_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(".tmp");
    PathBuf::from(s)
}

/// 临时文件 + rename 的原子写入（与 Electron 的 tmp + rename 一致）
fn atomic_write(path: &Path, content: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = tmp_path(path);
    std::fs::write(&tmp, content.as_bytes())?;
    std::fs::rename(&tmp, path)
}

// ============================================================================
// DPAPI（Windows 当前用户作用域；密文 = enc: + base64(DPAPI blob)）
// ============================================================================

#[cfg(windows)]
pub(crate) mod dpapi {
    use std::ffi::c_void;

    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };

    // LocalFree 在 windows-sys 里属于 Win32_System_Memory（Cargo.toml 未启用该 feature），
    // 直接声明 kernel32 导入，避免新增 feature/依赖。
    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(hmem: *mut c_void) -> *mut c_void;
    }

    pub fn protect(plain: &[u8]) -> Option<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: plain.len() as u32,
            pbData: plain.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        // 与 Electron safeStorage（Windows 上直接调 DPAPI）一致：无额外熵、禁止 UI 提示
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let out = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            LocalFree(output.pbData as *mut c_void);
        }
        Some(out)
    }

    pub fn unprotect(blob: &[u8]) -> Option<Vec<u8>> {
        if blob.is_empty() {
            return None;
        }
        let input = CRYPT_INTEGER_BLOB {
            cbData: blob.len() as u32,
            pbData: blob.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let out = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            LocalFree(output.pbData as *mut c_void);
        }
        Some(out)
    }
}

#[cfg(not(windows))]
pub(crate) mod dpapi {
    pub fn protect(_plain: &[u8]) -> Option<Vec<u8>> {
        None
    }
    pub fn unprotect(_blob: &[u8]) -> Option<Vec<u8>> {
        None
    }
}

/// 加密为 `enc:` + base64(DPAPI blob)；DPAPI 不可用/失败时返回 None（调用方决定拒绝或丢弃）。
fn encrypt_secret(plain: &str) -> Option<String> {
    let blob = dpapi::protect(plain.as_bytes())?;
    Some(format!("enc:{}", base64::engine::general_purpose::STANDARD.encode(blob)))
}

/// 解出 `enc:` 密文；解不开返回空串（与 Electron readConfig 的降级口径一致）。
fn decrypt_secret(stored: &str) -> String {
    if let Some(b64) = stored.strip_prefix("enc:") {
        if let Ok(blob) = base64::engine::general_purpose::STANDARD.decode(b64) {
            if let Some(plain) = dpapi::unprotect(&blob) {
                return String::from_utf8_lossy(&plain).into_owned();
            }
        }
        return String::new();
    }
    stored.to_string()
}

// ============================================================================
// 1. AI 配置（electron/ai.ts）
// ============================================================================

fn ai_config_path(core: &Core) -> PathBuf {
    core.data_dir.join(AI_CONFIG_FILE)
}

fn ai_default_settings() -> Value {
    json!({
        "baseUrl": "",
        "model": "",
        "apiKey": "",
        "proxyMode": "system",
        "proxyUrl": "",
        "recommendMode": "click",
        "userProfile": { "text": "", "updatedAt": "" },
        "persona": ""
    })
}

/// 读取配置。密文解不开（换机器/DPAPI 失效）时返回空密钥而非报错。
fn ai_get_config(core: &Core) -> Value {
    let Ok(text) = std::fs::read_to_string(ai_config_path(core)) else {
        return ai_default_settings();
    };
    let Ok(raw) = serde_json::from_str::<Value>(&text) else {
        return ai_default_settings();
    };
    if !raw.is_object() {
        return ai_default_settings();
    }
    let gs = |k: &str| raw.get(k).and_then(|v| v.as_str()).map(|s| s.to_string()).unwrap_or_default();

    let raw_key = gs("apiKey");
    let api_key = if raw_key.starts_with("enc:") {
        decrypt_secret(&raw_key)
    } else {
        raw_key
    };

    let saved_apis: Vec<Value> = raw
        .get("savedApis")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let o = item.as_object()?;
                    let s = |k: &str| o.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let base_url = s("baseUrl");
                    if base_url.is_empty() {
                        return None;
                    }
                    let raw_item_key = o.get("apiKey").and_then(|v| v.as_str()).unwrap_or("");
                    let key = if raw_item_key.starts_with("enc:") {
                        decrypt_secret(raw_item_key)
                    } else {
                        raw_item_key.to_string()
                    };
                    let used_at = o.get("usedAt").and_then(|v| v.as_f64()).map(json_num_f64).unwrap_or(json!(0));
                    Some(json!({
                        "id": s("id"),
                        "label": s("label"),
                        "baseUrl": base_url,
                        "model": s("model"),
                        "apiKey": key,
                        "usedAt": used_at
                    }))
                })
                .collect()
        })
        .unwrap_or_default();

    let proxy_mode = if gs("proxyMode") == "manual" { "manual" } else { "system" };
    let recommend_mode = match gs("recommendMode").as_str() {
        "auto" => "auto",
        "off" => "off",
        _ => "click",
    };
    let source = if gs("source") == "workbuddy" { "workbuddy" } else { "provider" };
    let wb_region = if gs("wbRegion") == "global" { "global" } else { "cn" };
    let up_text = raw
        .get("userProfile")
        .and_then(|u| u.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let up_updated = raw
        .get("userProfile")
        .and_then(|u| u.get("updatedAt"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    json!({
        "baseUrl": gs("baseUrl"),
        "model": gs("model"),
        "apiKey": api_key,
        "proxyMode": proxy_mode,
        "proxyUrl": gs("proxyUrl"),
        "recommendMode": recommend_mode,
        "userProfile": { "text": up_text, "updatedAt": up_updated },
        "persona": gs("persona"),
        "source": source,
        "wbRegion": wb_region,
        "wbModel": gs("wbModel"),
        "savedApis": saved_apis
    })
}

/// 写配置。加密不可用时直接报错——宁可存不进去，也不落明文。
fn ai_set_config(core: &Core, args: &[Value]) -> Result<Value, String> {
    let cfg = args.first().cloned().unwrap_or(Value::Null);
    let gs = |k: &str| cfg.get(k).and_then(|v| v.as_str()).map(|s| s.to_string()).unwrap_or_default();

    let base_url = gs("baseUrl").trim().to_string();
    let model = gs("model").trim().to_string();
    let api_key = gs("apiKey");
    let proxy_mode = if gs("proxyMode") == "manual" { "manual" } else { "system" };
    let proxy_url = gs("proxyUrl").trim().to_string();
    let recommend_mode = match gs("recommendMode").as_str() {
        "auto" => "auto",
        "off" => "off",
        _ => "click",
    };
    let up = cfg.get("userProfile");
    let up_text = up.and_then(|u| u.get("text")).and_then(|v| v.as_str()).unwrap_or("");
    let up_updated = up.and_then(|u| u.get("updatedAt")).and_then(|v| v.as_str()).unwrap_or("");
    let persona = gs("persona");
    let source = if gs("source") == "workbuddy" { "workbuddy" } else { "provider" };
    let wb_region = if gs("wbRegion") == "global" { "global" } else { "cn" };
    let wb_model = gs("wbModel");

    // API 记忆：逐条加密后再写盘；加密不可用时丢掉该条密钥（不落明文）
    let saved_apis: Vec<Value> = cfg
        .get("savedApis")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|item| {
                    let o = item.as_object();
                    let f = |k: &str| o.and_then(|m| m.get(k)).and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let key_plain = o.and_then(|m| m.get("apiKey")).and_then(|v| v.as_str()).unwrap_or("");
                    let key_stored = if key_plain.is_empty() {
                        String::new()
                    } else {
                        encrypt_secret(key_plain).unwrap_or_default()
                    };
                    let used_at = o
                        .and_then(|m| m.get("usedAt"))
                        .and_then(|v| v.as_f64())
                        .map(json_num_f64)
                        .unwrap_or(json!(0));
                    json!({
                        "id": f("id"),
                        "label": f("label"),
                        "baseUrl": f("baseUrl"),
                        "model": f("model"),
                        "apiKey": key_stored,
                        "usedAt": used_at
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let stored_key = if api_key.is_empty() {
        String::new()
    } else {
        match encrypt_secret(&api_key) {
            Some(v) => v,
            None => return Err("系统加密不可用，已拒绝以明文保存 API 密钥".to_string()),
        }
    };

    let payload = json!({
        "baseUrl": base_url,
        "model": model,
        "apiKey": stored_key,
        "proxyMode": proxy_mode,
        "proxyUrl": proxy_url,
        "recommendMode": recommend_mode,
        "userProfile": { "text": up_text, "updatedAt": up_updated },
        "persona": persona,
        "source": source,
        "wbRegion": wb_region,
        "wbModel": wb_model,
        "savedApis": saved_apis
    });

    std::fs::create_dir_all(&core.data_dir).map_err(|e| format!("创建数据目录失败：{}", e))?;
    let text = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    std::fs::write(ai_config_path(core), text.as_bytes()).map_err(|e| format!("写入 AI 配置失败：{}", e))?;

    // 注：Electron 这里还会 session.setProxy 下发代理；Tauri/WebView2 没有等价的运行时 per-session 代理接口，
    // proxyMode / proxyUrl 仍按原样持久化与回传，由渲染层/系统代理设置决定实际出口。
    Ok(json!({ "ok": true }))
}

// ============================================================================
// 2. 用户画像（electron/profile.ts）
// ============================================================================

fn profile_path(core: &Core) -> PathBuf {
    core.data_dir.join(PROFILE_FILE)
}

fn learned_path(core: &Core) -> PathBuf {
    core.data_dir.join(LEARNED_FILE)
}

/// 读画像：不存在按空处理，超限截断，剥 BOM
fn read_profile(core: &Core) -> String {
    match std::fs::read(profile_path(core)) {
        Ok(buf) => {
            let slice = if buf.len() > PROFILE_MAX_BYTES { &buf[..PROFILE_MAX_BYTES] } else { &buf[..] };
            let text = String::from_utf8_lossy(slice);
            let s: &str = &text;
            let s = s.strip_prefix('\u{FEFF}').unwrap_or(s);
            s.trim().to_string()
        }
        Err(_) => String::new(),
    }
}

/// 首次创建画像文件（含注释头）。已存在则不动——绝不清空用户内容。
fn ensure_profile_file(core: &Core) -> std::io::Result<PathBuf> {
    let target = profile_path(core);
    if target.exists() {
        return Ok(target);
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = tmp_path(&target);
    std::fs::write(&tmp, PROFILE_HEADER.as_bytes())?;
    std::fs::rename(&tmp, &target)?;
    Ok(target)
}

fn empty_learned() -> Value {
    json!({
        "played": {},
        "skipped": {},
        "liked": {},
        "disliked": {},
        "playlistSaved": { "times": 0, "tracks": 0 },
        "lyricReverted": 0,
        "updatedAt": ""
    })
}

fn normalize_map(v: Option<&Value>) -> Value {
    Value::Object(v.and_then(|x| x.as_object()).cloned().unwrap_or_default())
}

/// 读学习信号：逐字段兜底，缺新字段时历史数据原样保留。
fn read_learned(core: &Core) -> Value {
    let raw: Option<Value> = std::fs::read_to_string(learned_path(core))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let Some(raw) = raw.filter(|v| v.is_object()) else {
        return empty_learned();
    };
    let ps = raw.get("playlistSaved").and_then(|v| v.as_object());
    let times = ps.and_then(|o| o.get("times")).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let tracks = ps.and_then(|o| o.get("tracks")).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let lyric_reverted = raw.get("lyricReverted").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let updated_at = raw.get("updatedAt").and_then(|v| v.as_str()).unwrap_or("").to_string();
    json!({
        "played": normalize_map(raw.get("played")),
        "skipped": normalize_map(raw.get("skipped")),
        "liked": normalize_map(raw.get("liked")),
        "disliked": normalize_map(raw.get("disliked")),
        "playlistSaved": { "times": json_num_f64(times), "tracks": json_num_f64(tracks) },
        "lyricReverted": json_num_f64(lyric_reverted),
        "updatedAt": updated_at
    })
}

fn write_learned(core: &Core, signals: &mut Value) -> std::io::Result<()> {
    if let Some(obj) = signals.as_object_mut() {
        obj.insert("updatedAt".to_string(), Value::String(iso_now()));
    }
    std::fs::create_dir_all(&core.data_dir)?;
    let text = serde_json::to_string_pretty(signals)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
    std::fs::write(learned_path(core), text.as_bytes())
}

/// 把学习信号渲染成给模型的紧凑文本；无信号返回空串（与 profile.ts 的 renderLearned 同口径）
fn render_learned(signals: &Value, limit: usize) -> String {
    let top = |field: &str| -> Vec<String> {
        let mut items: Vec<(String, f64)> = signals
            .get(field)
            .and_then(|v| v.as_object())
            .map(|o| {
                o.iter()
                    .filter_map(|(k, v)| v.as_f64().map(|n| (k.clone(), n)))
                    .collect()
            })
            .unwrap_or_default();
        items.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        items.truncate(limit);
        items
            .into_iter()
            .map(|(k, n)| format!("{} ×{}", k, fmt_js_num(n)))
            .collect()
    };

    let mut lines: Vec<String> = Vec::new();
    let played = top("played");
    if !played.is_empty() {
        lines.push(format!("常被播放：{}", played.join("、")));
    }
    let skipped = top("skipped");
    if !skipped.is_empty() {
        lines.push(format!("常被跳过：{}", skipped.join("、")));
    }
    let liked = top("liked");
    if !liked.is_empty() {
        lines.push(format!("明确喜欢：{}", liked.join("、")));
    }
    let disliked = top("disliked");
    if !disliked.is_empty() {
        lines.push(format!("明确不感兴趣：{}", disliked.join("、")));
    }
    let ps = signals.get("playlistSaved");
    let times = ps.and_then(|v| v.get("times")).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let tracks = ps.and_then(|v| v.get("tracks")).and_then(|v| v.as_f64()).unwrap_or(0.0);
    if times > 0.0 {
        lines.push(format!(
            "AI 歌单被保存 {} 次，累计 {} 首",
            fmt_js_num(times),
            fmt_js_num(tracks)
        ));
    }
    let reverted = signals.get("lyricReverted").and_then(|v| v.as_f64()).unwrap_or(0.0);
    if reverted > 0.0 {
        lines.push(format!("歌词增强被还原 {} 次", fmt_js_num(reverted)));
    }
    lines.join("\n")
}

fn profile_read(core: &Core) -> Value {
    json!({
        "text": read_profile(core),
        "path": profile_path(core).to_string_lossy().to_string()
    })
}

fn profile_open(app: &AppHandle, core: &Core) -> Value {
    let target = match ensure_profile_file(core) {
        Ok(t) => t,
        Err(e) => return json!({ "ok": false, "message": e.to_string() }),
    };
    let target_str = target.to_string_lossy().to_string();
    use tauri_plugin_opener::OpenerExt;
    match app.opener().open_path(target_str.clone(), None::<&str>) {
        Ok(_) => json!({ "ok": true, "path": target_str }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

fn profile_reveal(app: &AppHandle, core: &Core) -> Value {
    let target = match ensure_profile_file(core) {
        Ok(t) => t,
        Err(e) => return json!({ "ok": false, "message": e.to_string() }),
    };
    let target_str = target.to_string_lossy().to_string();
    use tauri_plugin_opener::OpenerExt;
    let _ = app.opener().reveal_item_in_dir(&target);
    json!({ "ok": true, "path": target_str })
}

/// 把学习结果写入画像文件末尾的自动小节；小节已存在则替换其内容
fn profile_apply_learned(core: &Core) -> Value {
    let signals = read_learned(core);
    let body = render_learned(&signals, 8);
    if body.is_empty() {
        return json!({ "ok": false, "message": "还没有可应用的学习结果" });
    }
    let target = match ensure_profile_file(core) {
        Ok(t) => t,
        Err(e) => return json!({ "ok": false, "message": e.to_string() }),
    };
    let current = read_profile(core);
    let section = format!("{}\n\n{}\n", LEARNED_SECTION, body);
    let next = match current.find(LEARNED_SECTION) {
        Some(idx) => format!("{}\n\n{}", current[..idx].trim_end(), section),
        None => format!("{}\n\n{}", current.trim_end(), section),
    };
    match atomic_write(&target, &next) {
        Ok(_) => json!({ "ok": true, "message": "已写入画像文件末尾的自动小节" }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

fn profile_clear_learned(core: &Core) -> Value {
    let mut s = empty_learned();
    match write_learned(core, &mut s) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

fn inc_map(signals: &mut Value, field: &str, key: &str) {
    let cur = signals
        .get(field)
        .and_then(|m| m.get(key))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    if let Some(map) = signals.get_mut(field).and_then(|v| v.as_object_mut()) {
        map.insert(key.to_string(), json_num_f64(cur + 1.0));
    }
}

fn remove_map(signals: &mut Value, field: &str, key: &str) {
    if let Some(map) = signals.get_mut(field).and_then(|v| v.as_object_mut()) {
        map.remove(key);
    }
}

fn profile_record(core: &Core, args: &[Value]) -> Value {
    let kind = arg_str(args, 0).unwrap_or_default();
    let key = arg_str(args, 1).unwrap_or_default();
    let mut s = read_learned(core);
    match kind.as_str() {
        "played" if !key.is_empty() => inc_map(&mut s, "played", &key),
        "skipped" if !key.is_empty() => inc_map(&mut s, "skipped", &key),
        "liked" if !key.is_empty() => {
            // 显式表态互斥：清零对侧再累加
            remove_map(&mut s, "disliked", &key);
            inc_map(&mut s, "liked", &key);
        }
        "disliked" if !key.is_empty() => {
            remove_map(&mut s, "liked", &key);
            inc_map(&mut s, "disliked", &key);
        }
        "lyricReverted" => {
            let n = s.get("lyricReverted").and_then(|v| v.as_f64()).unwrap_or(0.0) + 1.0;
            if let Some(obj) = s.as_object_mut() {
                obj.insert("lyricReverted".to_string(), json_num_f64(n));
            }
        }
        _ => {}
    }
    match write_learned(core, &mut s) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

fn profile_record_playlist(core: &Core, args: &[Value]) -> Value {
    let raw_tracks = match args.first() {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::Array(a)) => a.len() as f64,
        Some(Value::String(s)) => s.parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    };
    let add = if raw_tracks.is_finite() && raw_tracks > 0.0 {
        raw_tracks
    } else {
        0.0
    };
    let mut s = read_learned(core);
    let times = s
        .get("playlistSaved")
        .and_then(|v| v.get("times"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0)
        + 1.0;
    let total = s
        .get("playlistSaved")
        .and_then(|v| v.get("tracks"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0)
        + add;
    if let Some(ps) = s.get_mut("playlistSaved").and_then(|v| v.as_object_mut()) {
        ps.insert("times".to_string(), json_num_f64(times));
        ps.insert("tracks".to_string(), json_num_f64(total));
    }
    match write_learned(core, &mut s) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

fn profile_write_text(core: &Core, args: &[Value]) -> Value {
    let text = js_string(args.first());
    match atomic_write(&profile_path(core), &text) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

fn profile_set_learned(core: &Core, args: &[Value]) -> Value {
    let s = args.first().cloned().unwrap_or(Value::Null);
    let ps = s.get("playlistSaved").and_then(|v| v.as_object());
    let times = ps.and_then(|o| o.get("times")).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let tracks = ps.and_then(|o| o.get("tracks")).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let reverted = s.get("lyricReverted").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let mut out = json!({
        "played": normalize_map(s.get("played")),
        "skipped": normalize_map(s.get("skipped")),
        "liked": normalize_map(s.get("liked")),
        "disliked": normalize_map(s.get("disliked")),
        "playlistSaved": { "times": json_num_f64(times), "tracks": json_num_f64(tracks) },
        "lyricReverted": json_num_f64(reverted),
        "updatedAt": ""
    });
    match write_learned(core, &mut out) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

// ============================================================================
// 3. WebDAV（electron/webdav.ts）
// ============================================================================

#[derive(Clone)]
struct WebdavConfig {
    url: String,
    username: String,
    password: String,
}

fn webdav_config_path(core: &Core) -> PathBuf {
    core.data_dir.join(WEBDAV_CONFIG_FILE)
}

/// 读取并解密 WebDAV 配置；文件不存在/损坏/密文解不开 → None（与 Electron loadConfig 一致）
fn load_webdav_config(core: &Core) -> Option<WebdavConfig> {
    let text = std::fs::read_to_string(webdav_config_path(core)).ok()?;
    let raw: Value = serde_json::from_str(&text).ok()?;
    let url = raw.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let username = raw.get("username").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let stored = raw.get("password").and_then(|v| v.as_str()).unwrap_or("");
    let password = if let Some(b64) = stored.strip_prefix("enc:") {
        let blob = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
        let plain = dpapi::unprotect(&blob)?;
        String::from_utf8(plain).ok()?
    } else if let Some(b64) = stored.strip_prefix("plain:") {
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
        String::from_utf8(bytes).ok()?
    } else {
        String::new()
    };
    Some(WebdavConfig {
        url,
        username,
        password,
    })
}

/// 落盘：能加密用 `enc:`（DPAPI），否则沿用 Electron 的 `plain:` base64 兜底
fn persist_webdav_config(core: &Core, cfg: &WebdavConfig) -> std::io::Result<()> {
    let stored = match encrypt_secret(&cfg.password) {
        Some(v) => v,
        None => format!(
            "plain:{}",
            base64::engine::general_purpose::STANDARD.encode(cfg.password.as_bytes())
        ),
    };
    let payload = json!({
        "url": cfg.url,
        "username": cfg.username,
        "password": stored
    });
    std::fs::create_dir_all(&core.data_dir)?;
    let text = serde_json::to_string_pretty(&payload)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
    std::fs::write(webdav_config_path(core), text.as_bytes())
}

fn webdav_configure(core: &Core, args: &[Value]) -> Value {
    let cfg = args.first().cloned().unwrap_or(Value::Null);
    let existing = load_webdav_config(core);
    // 密码留空表示沿用已保存的密码
    let input_pw = js_string(cfg.get("password"));
    let password = if !input_pw.is_empty() {
        input_pw
    } else {
        existing.map(|c| c.password).unwrap_or_default()
    };
    let next = WebdavConfig {
        url: js_string(cfg.get("url")).trim().to_string(),
        username: js_string(cfg.get("username")),
        password,
    };
    match persist_webdav_config(core, &next) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

fn webdav_get_config(core: &Core) -> Value {
    match load_webdav_config(core) {
        Some(c) if !c.url.is_empty() => json!({
            "url": c.url,
            "username": c.username,
            "configured": true
        }),
        _ => json!({ "url": "", "username": "", "configured": false }),
    }
}

fn dav_join(base: &str, parts: &[&str]) -> String {
    let mut out = base.trim_end_matches('/').to_string();
    for p in parts {
        out.push('/');
        out.push_str(p.trim_start_matches('/').trim_end_matches('/'));
    }
    out
}

fn dav_auth(cfg: &WebdavConfig) -> String {
    let raw = format!("{}:{}", cfg.username, cfg.password);
    format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(raw.as_bytes()))
}

fn dav_method(method: &str) -> reqwest::Method {
    reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET)
}

async fn dav_send(
    core: &Core,
    cfg: &WebdavConfig,
    method: &str,
    url: &str,
    headers: &[(&str, &str)],
    body: Option<String>,
) -> Result<reqwest::Response, reqwest::Error> {
    let mut rb = core
        .http_long
        .request(dav_method(method), url)
        .header("Authorization", dav_auth(cfg));
    for (k, v) in headers {
        rb = rb.header(*k, *v);
    }
    if let Some(b) = body {
        rb = rb.body(b);
    }
    rb.send().await
}

fn header_string(resp: &reqwest::Response, name: &str) -> Value {
    match resp.headers().get(name).and_then(|v| v.to_str().ok()) {
        Some(v) => Value::String(v.to_string()),
        None => Value::Null,
    }
}

fn wd_err(status: u16, message: impl Into<String>) -> Value {
    json!({
        "ok": false,
        "status": status,
        "etag": Value::Null,
        "content": Value::Null,
        "message": message.into()
    })
}

fn wd_ok(status: u16, etag: Value, content: Value) -> Value {
    json!({
        "ok": true,
        "status": status,
        "etag": etag,
        "content": content
    })
}

async fn webdav_test(core: &Core) -> Value {
    let Some(cfg) = load_webdav_config(core) else {
        return json!({ "ok": false, "message": "未配置" });
    };
    if cfg.url.is_empty() || cfg.username.is_empty() {
        return json!({ "ok": false, "message": "未配置" });
    }
    // 首选 PROPFIND（Depth: 0）探测；个别服务不支持时退回 GET（与 Electron 的 testConnection 一致）
    match dav_send(core, &cfg, "PROPFIND", &cfg.url, &[("Depth", "0")], None).await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if status == 401 {
                return json!({ "ok": false, "message": "认证失败：账号或密码错误" });
            }
            if status == 400 || status == 405 || status == 501 {
                match dav_send(core, &cfg, "GET", &cfg.url, &[], None).await {
                    Ok(r2) => {
                        if r2.status().as_u16() == 401 {
                            return json!({ "ok": false, "message": "认证失败：账号或密码错误" });
                        }
                        return json!({ "ok": true, "message": "连接成功" });
                    }
                    Err(e) => return json!({ "ok": false, "message": e.to_string() }),
                }
            }
            json!({ "ok": true, "message": "连接成功" })
        }
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

async fn webdav_get(core: &Core, args: &[Value]) -> Value {
    let rel_path = arg_str(args, 0).unwrap_or_default();
    let Some(cfg) = load_webdav_config(core) else {
        return wd_err(0, "未配置");
    };
    let url = dav_join(&cfg.url, &[SYNC_DIR, &rel_path]);
    match dav_send(core, &cfg, "GET", &url, &[], None).await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if status == 404 {
                return wd_ok(404, Value::Null, Value::Null); // 远端尚无文件
            }
            if status == 401 {
                return wd_err(401, "认证失败");
            }
            if (200..300).contains(&status) {
                let etag = header_string(&resp, "etag");
                return match resp.text().await {
                    Ok(text) => json!({
                        "ok": true,
                        "status": status,
                        "etag": etag,
                        "content": text
                    }),
                    Err(e) => wd_err(0, e.to_string()),
                };
            }
            wd_err(status, format!("HTTP {}", status))
        }
        Err(e) => wd_err(0, e.to_string()),
    }
}

async fn webdav_put(core: &Core, args: &[Value]) -> Value {
    let rel_path = arg_str(args, 0).unwrap_or_default();
    let content = arg_str(args, 1).unwrap_or_default();
    let etag = arg_str(args, 2).unwrap_or_default();
    let Some(cfg) = load_webdav_config(core) else {
        return wd_err(0, "未配置");
    };
    // PUT 不会自动创建父集合（WebDAV 返回 409），故先 MKCOL；已存在(405)/已建(201) 均视为成功
    let dir_url = format!("{}/", dav_join(&cfg.url, &[SYNC_DIR]));
    let _ = dav_send(core, &cfg, "MKCOL", &dir_url, &[], None).await;

    let url = dav_join(&cfg.url, &[SYNC_DIR, &rel_path]);
    let mut headers: Vec<(&str, &str)> = vec![("Content-Type", "application/json; charset=utf-8")];
    if !etag.is_empty() {
        headers.push(("If-Match", etag.as_str())); // 乐观并发：远端被他端改过则 412
    }
    match dav_send(core, &cfg, "PUT", &url, &headers, Some(content)).await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if status == 412 {
                return wd_err(412, "远端已变更，需重新合并");
            }
            if (200..300).contains(&status) {
                let et = header_string(&resp, "etag");
                return json!({
                    "ok": true,
                    "status": status,
                    "etag": et,
                    "content": Value::Null
                });
            }
            wd_err(status, format!("HTTP {}", status))
        }
        Err(e) => wd_err(0, e.to_string()),
    }
}

async fn webdav_delete(core: &Core, args: &[Value]) -> Value {
    let rel_path = arg_str(args, 0).unwrap_or_default();
    let Some(cfg) = load_webdav_config(core) else {
        return wd_err(0, "未配置");
    };
    let url = dav_join(&cfg.url, &[SYNC_DIR, &rel_path]);
    match dav_send(core, &cfg, "DELETE", &url, &[], None).await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if status == 404 {
                return wd_ok(404, Value::Null, Value::Null); // 已不存在视为删除成功
            }
            if status == 401 {
                return wd_err(401, "认证失败");
            }
            if (200..300).contains(&status) {
                return wd_ok(status, Value::Null, Value::Null);
            }
            wd_err(status, format!("HTTP {}", status))
        }
        Err(e) => wd_err(0, e.to_string()),
    }
}

fn webdav_clear(core: &Core) -> Value {
    let _ = std::fs::remove_file(webdav_config_path(core));
    json!({ "ok": true })
}

// ============================================================================
// 文件对话框辅助（tauri-plugin-dialog；在阻塞线程池里调用，避免占用 tokio worker）
// ============================================================================

fn save_dialog(app: &AppHandle, title: &str, default_name: &str, filter_name: &str, exts: &[&str]) -> Option<PathBuf> {
    use tauri::Manager;
    use tauri_plugin_dialog::DialogExt;
    let mut dlg = app
        .dialog()
        .file()
        .set_title(title)
        .set_file_name(default_name)
        .add_filter(filter_name, exts);
    if let Some(w) = app.get_webview_window("main") {
        dlg = dlg.set_parent(&w);
    }
    dlg.blocking_save_file().and_then(|fp| fp.into_path().ok())
}

fn open_dialog(app: &AppHandle, title: &str, filters: &[(&str, &[&str])]) -> Option<PathBuf> {
    use tauri::Manager;
    use tauri_plugin_dialog::DialogExt;
    let mut dlg = app.dialog().file().set_title(title);
    for (name, exts) in filters {
        dlg = dlg.add_filter(*name, exts);
    }
    if let Some(w) = app.get_webview_window("main") {
        dlg = dlg.set_parent(&w);
    }
    dlg.blocking_pick_file().and_then(|fp| fp.into_path().ok())
}

// ============================================================================
// 4. 备份文件（electron/backup.ts）
// ============================================================================

/// `new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-').replace(/-\d\d$/, '')`
fn backup_stamp() -> String {
    let iso = iso_now();
    let s: String = iso
        .chars()
        .take(19)
        .map(|c| if c == ':' || c == 'T' { '-' } else { c })
        .collect();
    if s.len() > 3 {
        s[..s.len() - 3].to_string()
    } else {
        s
    }
}

fn backup_save_file_sync(app: &AppHandle, content: String) -> Value {
    let default_name = format!("bilimusic-backup-{}.bmback", backup_stamp());
    let Some(picked) = save_dialog(app, "导出备份文件", &default_name, "BiliMusic 备份", &["bmback"]) else {
        return json!({ "ok": false, "canceled": true });
    };
    let mut target = picked.to_string_lossy().to_string();
    if !target.to_lowercase().ends_with(".bmback") {
        target.push_str(".bmback");
    }
    match std::fs::write(&target, content.as_bytes()) {
        Ok(_) => json!({ "ok": true, "path": target }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

fn backup_open_file_sync(app: &AppHandle) -> Value {
    let Some(picked) = open_dialog(app, "选择备份文件", &[("BiliMusic 备份", &["bmback"][..])]) else {
        return json!({ "ok": false, "canceled": true });
    };
    let path = picked.to_string_lossy().to_string();
    match std::fs::read_to_string(&picked) {
        Ok(content) => json!({ "ok": true, "path": path, "content": content }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

/// 仅允许删除 .bmback 文件，并做绝对路径 / `..` / NUL 校验
fn backup_delete_file(args: &[Value]) -> Value {
    let file_path = match args.first() {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => return json!({ "ok": false, "message": "无效的文件路径" }),
    };
    if !file_path.to_lowercase().ends_with(".bmback") {
        return json!({ "ok": false, "message": "仅允许删除 .bmback 备份文件" });
    }
    let path = Path::new(&file_path);
    if file_path.contains('\0')
        || !path.is_absolute()
        || file_path.split(['/', '\\']).any(|seg| seg == "..")
    {
        return json!({ "ok": false, "message": "无效的文件路径" });
    }
    match std::fs::remove_file(path) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

async fn backup_save_file(app: &AppHandle, args: &[Value]) -> Value {
    let content = js_string(args.first());
    let app2 = app.clone();
    match tokio::task::spawn_blocking(move || backup_save_file_sync(&app2, content)).await {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "message": format!("对话框调用失败：{}", e) }),
    }
}

async fn backup_open_file(app: &AppHandle) -> Value {
    let app2 = app.clone();
    match tokio::task::spawn_blocking(move || backup_open_file_sync(&app2)).await {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "message": format!("对话框调用失败：{}", e) }),
    }
}

// ============================================================================
// 5. 歌单 M3U（electron/playlistFile.ts）
// ============================================================================

/// 歌单名 -> 安全的默认文件名主体（不含扩展名）。逐条对应 Electron 的 sanitizeM3uFileName。
fn sanitize_m3u_file_name(name: &str) -> String {
    // 1) 控制字符（< 0x20）→ '_'
    let mapped: String = name.chars().map(|c| if (c as u32) < 0x20 { '_' } else { c }).collect();
    // 2) Windows 保留字符 → '_'
    let replaced: String = mapped
        .chars()
        .map(|c| {
            if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    // 3) 连续空白折叠为单个空格
    let mut collapsed = String::new();
    let mut in_ws = false;
    for c in replaced.chars() {
        if c.is_whitespace() {
            if !in_ws {
                collapsed.push(' ');
                in_ws = true;
            }
        } else {
            collapsed.push(c);
            in_ws = false;
        }
    }
    // 4) trim + 去掉结尾的 '.' 与 ' '
    let mut base = collapsed.trim().to_string();
    while base.ends_with('.') || base.ends_with(' ') {
        base.pop();
    }
    if base.is_empty() {
        base = "playlist".to_string();
    }
    // 5) Windows 设备名
    let lower = base.to_ascii_lowercase();
    let reserved = matches!(
        lower.as_str(),
        "con" | "prn" | "aux" | "nul"
            | "com1" | "com2" | "com3" | "com4" | "com5" | "com6" | "com7" | "com8" | "com9"
            | "lpt1" | "lpt2" | "lpt3" | "lpt4" | "lpt5" | "lpt6" | "lpt7" | "lpt8" | "lpt9"
    );
    if reserved {
        base.push('_');
    }
    // 6) 长度上限 80（按 UTF-16 码元，不拆代理对）
    if base.encode_utf16().count() > 80 {
        let mut cut = String::new();
        let mut len = 0usize;
        for c in base.chars() {
            let w = c.len_utf16();
            if len + w > 80 {
                break;
            }
            cut.push(c);
            len += w;
        }
        while cut.ends_with('.') || cut.ends_with(' ') {
            cut.pop();
        }
        base = cut;
    }
    if base.is_empty() {
        "playlist".to_string()
    } else {
        base
    }
}

/// 确保导出路径带 m3u/m3u8 扩展名（用户可能手动删掉）
fn ensure_m3u_ext(file_path: &str) -> String {
    let lower = file_path.to_lowercase();
    if lower.ends_with(".m3u") || lower.ends_with(".m3u8") {
        file_path.to_string()
    } else {
        format!("{}.m3u8", file_path)
    }
}

fn playlist_export_m3u_sync(app: &AppHandle, payload: &Value) -> Value {
    let name = payload.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let content = payload.get("content").and_then(|v| v.as_str()).unwrap_or("");
    if content.is_empty() {
        return json!({ "ok": false, "message": "歌单内容为空，没有可导出的曲目" });
    }
    let default_name = format!("{}.m3u8", sanitize_m3u_file_name(name));
    let Some(picked) = save_dialog(
        app,
        "导出歌单为 M3U",
        &default_name,
        "M3U 播放列表",
        &["m3u", "m3u8"],
    ) else {
        return json!({ "ok": false, "canceled": true });
    };
    let target = ensure_m3u_ext(&picked.to_string_lossy());
    match std::fs::write(&target, content.as_bytes()) {
        Ok(_) => json!({ "ok": true, "path": target }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

fn playlist_import_m3u_sync(app: &AppHandle) -> Value {
    let Some(picked) = open_dialog(
        app,
        "导入 M3U 歌单",
        &[
            ("M3U 播放列表", &["m3u", "m3u8"][..]),
            ("所有文件", &["*"][..]),
        ],
    ) else {
        return json!({ "ok": false, "canceled": true });
    };
    let path = picked.to_string_lossy().to_string();
    match std::fs::read_to_string(&picked) {
        Ok(content) => json!({ "ok": true, "path": path, "content": content }),
        Err(e) => json!({ "ok": false, "message": e.to_string() }),
    }
}

async fn playlist_export_m3u(app: &AppHandle, args: &[Value]) -> Value {
    let payload = args.first().cloned().unwrap_or(Value::Null);
    let app2 = app.clone();
    match tokio::task::spawn_blocking(move || playlist_export_m3u_sync(&app2, &payload)).await {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "message": format!("对话框调用失败：{}", e) }),
    }
}

async fn playlist_import_m3u(app: &AppHandle) -> Value {
    let app2 = app.clone();
    match tokio::task::spawn_blocking(move || playlist_import_m3u_sync(&app2)).await {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "message": format!("对话框调用失败：{}", e) }),
    }
}

// ============================================================================
// 6. 开机自启（electron/autostart.ts：Windows 任务计划 COM，经 PowerShell -EncodedCommand）
// ============================================================================

#[cfg(not(target_os = "linux"))]
#[derive(Debug, Clone)]
struct WinTaskResult {
    ok: bool,
    enabled: bool,
    code: Option<String>,
}

#[cfg(windows)]
const WIN_TASK_SCRIPT: &str = r#"$ErrorActionPreference = 'Stop'
$action = $env:BILIMUSIC_AUTOSTART_ACTION
$taskName = $env:BILIMUSIC_AUTOSTART_TASK
function Emit([string]$status, [string]$enabled, [string]$code) { Write-Output ('RESULT=' + $status + ';ENABLED=' + $enabled + ';CODE=' + $code) }
try {
  $svc = New-Object -ComObject Schedule.Service
  $svc.Connect()
  $root = $svc.GetFolder('\')
} catch {
  Emit 'ERR' '0' 'SERVICE_UNAVAILABLE'
  exit 0
}
if ($action -eq 'get') {
  try {
    $t = $root.GetTask($taskName)
    if ([bool]$t.Enabled) { Emit 'OK' '1' '' } else { Emit 'OK' '0' '' }
  } catch {
    Emit 'OK' '0' ''
  }
  exit 0
}
if ($action -eq 'disable') {
  try { $root.DeleteTask($taskName, 0) } catch { }
  Emit 'OK' '0' ''
  exit 0
}
if ($action -ne 'enable') { Emit 'ERR' '0' 'BAD_ACTION'; exit 0 }
$exe = $env:BILIMUSIC_AUTOSTART_EXE
$argLine = $env:BILIMUSIC_AUTOSTART_ARGS
$workDir = $env:BILIMUSIC_AUTOSTART_CWD
if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { Emit 'ERR' '0' 'EXE_MISSING'; exit 0 }
try {
  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $def = $svc.NewTask(0)
  $def.RegistrationInfo.Description = 'BiliMusic autostart at user logon'
  $def.RegistrationInfo.Author = $user
  $def.Settings.Enabled = $true
  $def.Settings.DisallowStartIfOnBatteries = $false
  $def.Settings.StopIfGoingOnBatteries = $false
  $def.Settings.ExecutionTimeLimit = 'PT0S'
  $def.Settings.MultipleInstances = 2
  $trigger = $def.Triggers.Create(9)
  $trigger.Enabled = $true
  $trigger.UserId = $user
  $trigger.Delay = 'PT2S'
  $actionObj = $def.Actions.Create(0)
  $actionObj.Path = $exe
  if ($argLine) { $actionObj.Arguments = $argLine }
  if ($workDir) { $actionObj.WorkingDirectory = $workDir }
  $def.Principal.UserId = $user
  $def.Principal.LogonType = 3
  $def.Principal.RunLevel = 0
  $root.RegisterTaskDefinition($taskName, $def, 6, $user, $null, 3) | Out-Null
  $t = $root.GetTask($taskName)
  if ([bool]$t.Enabled) { Emit 'OK' '1' '' } else { Emit 'ERR' '0' 'NOT_ENABLED' }
} catch {
  $hr = ''
  try { $hr = ('0x{0:X8}' -f $_.Exception.HResult) } catch { }
  Emit 'ERR' '0' ('HRESULT_' + $hr)
}
exit 0"#;

/// 解析脚本输出的 ASCII 协议行：`RESULT=OK|ERR;ENABLED=0|1;CODE=<错误码>`
#[cfg(not(target_os = "linux"))]
fn parse_win_task_result(stdout: &str, killed: bool) -> WinTaskResult {
    let no_result = |killed: bool| WinTaskResult {
        ok: false,
        enabled: false,
        code: Some(if killed { "TIMEOUT".to_string() } else { "NO_RESULT".to_string() }),
    };
    let Some(pos) = stdout.find("RESULT=") else {
        return no_result(killed);
    };
    let rest = &stdout[pos + "RESULT=".len()..];
    let (ok, rest) = if let Some(r) = rest.strip_prefix("OK;") {
        (true, r)
    } else if let Some(r) = rest.strip_prefix("ERR;") {
        (false, r)
    } else {
        return no_result(killed);
    };
    let Some(rest) = rest.strip_prefix("ENABLED=") else {
        return no_result(killed);
    };
    let mut chars = rest.chars();
    let enabled = match chars.next() {
        Some('1') => true,
        Some('0') => false,
        _ => return no_result(killed),
    };
    let rest = chars.as_str();
    let Some(rest) = rest.strip_prefix(";CODE=") else {
        return no_result(killed);
    };
    let code: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    WinTaskResult {
        ok,
        enabled,
        code: if code.is_empty() { None } else { Some(code) },
    }
}

#[cfg(not(target_os = "linux"))]
fn describe_win_task_error(code: Option<&str>) -> String {
    match code {
        Some("TIMEOUT") => "任务计划服务响应超时，请稍后重试".to_string(),
        Some("SERVICE_UNAVAILABLE") => "无法连接 Windows 任务计划服务".to_string(),
        Some("EXE_MISSING") => "找不到 BiliMusic 程序路径，无法创建开机自启".to_string(),
        Some("NOT_ENABLED") => "计划任务已创建但未启用".to_string(),
        Some("NO_RESULT") => "任务计划服务未返回结果".to_string(),
        Some(c) if c.starts_with("HRESULT_") => {
            let hr = &c["HRESULT_".len()..];
            if hr.eq_ignore_ascii_case("0X80070005") {
                "系统拒绝访问（权限不足），无法创建当前用户的登录计划任务".to_string()
            } else if !hr.is_empty() {
                format!("创建计划任务失败（{}）", hr)
            } else {
                "设置开机自启失败，请稍后重试".to_string()
            }
        }
        _ => "设置开机自启失败，请稍后重试".to_string(),
    }
}

#[cfg(windows)]
fn run_win_task(action: &str, extra_env: &[(&str, String)]) -> WinTaskResult {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    let bytes: Vec<u8> = WIN_TASK_SCRIPT.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let system_root = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("WINDIR"))
        .unwrap_or_else(|_| "C:\\Windows".to_string());
    let ps_exe = Path::new(&system_root)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");

    let mut cmd = Command::new(&ps_exe);
    cmd.arg("-NoProfile")
        .arg("-NonInteractive")
        .arg("-ExecutionPolicy")
        .arg("Bypass")
        .arg("-EncodedCommand")
        .arg(&encoded)
        .env("BILIMUSIC_AUTOSTART_ACTION", action)
        .env("BILIMUSIC_AUTOSTART_TASK", AUTOSTART_TASK_NAME)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return parse_win_task_result("", false),
    };

    let start = std::time::Instant::now();
    let mut killed = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if start.elapsed() >= std::time::Duration::from_secs(20) {
                    let _ = child.kill();
                    let _ = child.wait();
                    killed = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(_) => break,
        }
    }

    let mut stdout = String::new();
    if let Some(mut out) = child.stdout.take() {
        let mut buf = Vec::new();
        let _ = out.read_to_end(&mut buf);
        stdout = String::from_utf8_lossy(&buf).into_owned();
    }
    parse_win_task_result(&stdout, killed)
}

#[cfg(not(any(windows, target_os = "linux")))]
fn run_win_task(_action: &str, _extra_env: &[(&str, String)]) -> WinTaskResult {
    WinTaskResult {
        ok: false,
        enabled: false,
        code: Some("SERVICE_UNAVAILABLE".to_string()),
    }
}

#[cfg(not(target_os = "linux"))]
struct AutoStartTarget {
    exe: String,
    args: String,
    cwd: String,
}

/// 计划任务要执行的目标：当前运行的可执行文件（打包环境即 BiliMusic.exe）
#[cfg(not(target_os = "linux"))]
fn build_autostart_target() -> AutoStartTarget {
    let exe_path = std::env::current_exe().unwrap_or_default();
    let exe = exe_path.to_string_lossy().to_string();
    let cwd = exe_path
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    AutoStartTarget {
        exe,
        args: String::new(),
        cwd,
    }
}

#[cfg(not(target_os = "linux"))]
fn is_autostart_enabled() -> bool {
    let r = run_win_task("get", &[]);
    r.ok && r.enabled
}

#[cfg(not(target_os = "linux"))]
fn autostart_set_sync(enabled: bool) -> Value {
    if !enabled {
        let r = run_win_task("disable", &[]);
        let now = is_autostart_enabled();
        if !now {
            return json!({ "ok": true, "enabled": false });
        }
        return json!({
            "ok": false,
            "enabled": now,
            "error": describe_win_task_error(r.code.as_deref())
        });
    }
    let target = build_autostart_target();
    let r = run_win_task(
        "enable",
        &[
            ("BILIMUSIC_AUTOSTART_EXE", target.exe),
            ("BILIMUSIC_AUTOSTART_ARGS", target.args),
            ("BILIMUSIC_AUTOSTART_CWD", target.cwd),
        ],
    );
    let now = if r.ok && r.enabled { true } else { is_autostart_enabled() };
    if r.ok && now {
        return json!({ "ok": true, "enabled": true });
    }
    json!({
        "ok": false,
        "enabled": now,
        "error": describe_win_task_error(r.code.as_deref())
    })
}

// ============================================================================
// v1.5.3：Linux 开机自启（XDG autostart：~/.config/autostart/bilimusic.desktop）
// ============================================================================
//
// 遵循 XDG Desktop Entry 规范的桌面会话（GNOME / KDE / XFCE 等）在登录时读取
// $XDG_CONFIG_HOME/autostart（缺省 ~/.config/autostart）下的 .desktop 文件并启动 Exec。
// - 开启：写入 bilimusic.desktop，Exec 指向当前可执行文件，Hidden=false /
//   NoDisplay=false / X-GNOME-Autostart-enabled=true；
// - 关闭：直接删除该文件（不写 Hidden=true，避免残留文件与「未启用」二义）；
// - 读取：文件存在且 [Desktop Entry] 段里 Hidden 非 true、X-GNOME-Autostart-enabled 非 false。

/// XDG autostart 目录：$XDG_CONFIG_HOME/autostart（为空时回落 ~/.config/autostart）。
#[cfg(target_os = "linux")]
fn linux_autostart_dir() -> Option<PathBuf> {
    if let Some(x) = std::env::var_os("XDG_CONFIG_HOME") {
        let p = PathBuf::from(x);
        if !p.as_os_str().is_empty() {
            return Some(p.join("autostart"));
        }
    }
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config").join("autostart"))
}

/// Desktop Entry 的 Exec 参数转义：含空白或保留字符时用双引号包裹，
/// 引号内转义 `"` / ``` / `$` / `\`；`%` 一律写成 `%%`（否则会被当作字段码展开）。
#[cfg(target_os = "linux")]
fn linux_desktop_exec_arg(path: &str) -> String {
    let escaped = path.replace('%', "%%");
    let needs_quote = escaped.chars().any(|c| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '\\' | '>' | '<' | '~' | '|' | '&' | ';' | '$' | '*' | '?' | '#' | '(' | ')' | '`'
            )
    });
    if !needs_quote {
        return escaped;
    }
    let mut out = String::with_capacity(escaped.len() + 2);
    out.push('"');
    for ch in escaped.chars() {
        if matches!(ch, '"' | '`' | '$' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

/// 生成 bilimusic.desktop 内容（Exec 指向当前可执行文件）。
#[cfg(target_os = "linux")]
fn linux_autostart_entry(exe: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=BiliMusic\nComment=BiliMusic - 基于 Bilibili 的桌面音乐播放器\nExec={}\nTerminal=false\nHidden=false\nNoDisplay=false\nX-GNOME-Autostart-enabled=true\n",
        linux_desktop_exec_arg(exe)
    )
}

/// 解析 .desktop 是否处于启用状态：只认 `[Desktop Entry]` 段；
/// `Hidden=true` 或 `X-GNOME-Autostart-enabled=false` 视为禁用。
#[cfg(target_os = "linux")]
fn linux_desktop_is_enabled(raw: &str) -> bool {
    let mut in_entry = false;
    let mut saw_entry = false;
    let mut hidden = false;
    let mut enabled = true;
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_entry = line.eq_ignore_ascii_case("[Desktop Entry]");
            if in_entry {
                saw_entry = true;
            }
            continue;
        }
        if !in_entry {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let (k, v) = (k.trim(), v.trim());
        if k.eq_ignore_ascii_case("Hidden") {
            hidden = v.eq_ignore_ascii_case("true");
        } else if k.eq_ignore_ascii_case("X-GNOME-Autostart-enabled") {
            enabled = !v.eq_ignore_ascii_case("false");
        }
    }
    // 没有 [Desktop Entry] 段（空文件 / 损坏文件）不算启用
    saw_entry && !hidden && enabled
}

/// 在指定 autostart 目录写入 bilimusic.desktop（先写临时文件再原子替换）。
#[cfg(target_os = "linux")]
fn linux_autostart_write(dir: &Path, exe: &str) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("创建自启目录失败：{}", e))?;
    let target = dir.join(AUTOSTART_DESKTOP_FILE);
    let tmp = dir.join(format!("{}.tmp", AUTOSTART_DESKTOP_FILE));
    std::fs::write(&tmp, linux_autostart_entry(exe)).map_err(|e| format!("写入自启文件失败：{}", e))?;
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("写入自启文件失败：{}", e)
    })
}

/// 在指定 autostart 目录删除 bilimusic.desktop（文件不存在视为成功，幂等）。
#[cfg(target_os = "linux")]
fn linux_autostart_remove(dir: &Path) -> Result<(), String> {
    let target = dir.join(AUTOSTART_DESKTOP_FILE);
    if !target.is_file() {
        return Ok(());
    }
    std::fs::remove_file(&target).map_err(|e| format!("删除自启文件失败：{}", e))
}

#[cfg(target_os = "linux")]
fn is_autostart_enabled() -> bool {
    let Some(dir) = linux_autostart_dir() else { return false };
    match std::fs::read_to_string(dir.join(AUTOSTART_DESKTOP_FILE)) {
        Ok(raw) => linux_desktop_is_enabled(&raw),
        Err(_) => false,
    }
}

#[cfg(target_os = "linux")]
fn autostart_set_sync(enabled: bool) -> Value {
    let Some(dir) = linux_autostart_dir() else {
        return json!({
            "ok": false,
            "enabled": false,
            "error": "无法确定自启目录（HOME 与 XDG_CONFIG_HOME 均未设置）"
        });
    };
    if !enabled {
        if let Err(e) = linux_autostart_remove(&dir) {
            return json!({ "ok": false, "enabled": is_autostart_enabled(), "error": e });
        }
        return json!({ "ok": true, "enabled": false });
    }
    let exe_path = std::env::current_exe().unwrap_or_default();
    let exe = exe_path.to_string_lossy().to_string();
    if exe.is_empty() || !exe_path.is_file() {
        return json!({
            "ok": false,
            "enabled": is_autostart_enabled(),
            "error": "找不到 BiliMusic 程序路径，无法创建开机自启"
        });
    }
    match linux_autostart_write(&dir, &exe) {
        Ok(_) => {
            let now = is_autostart_enabled();
            json!({ "ok": now, "enabled": now })
        }
        Err(e) => json!({ "ok": false, "enabled": is_autostart_enabled(), "error": e }),
    }
}

async fn autostart_get() -> Value {
    match tokio::task::spawn_blocking(is_autostart_enabled).await {
        Ok(enabled) => json!({ "enabled": enabled, "taskName": AUTOSTART_TASK_NAME }),
        Err(_) => json!({ "enabled": false, "taskName": AUTOSTART_TASK_NAME }),
    }
}

async fn autostart_set(args: &[Value]) -> Value {
    let enabled = arg_bool(args, 0);
    match tokio::task::spawn_blocking(move || autostart_set_sync(enabled)).await {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "enabled": false, "error": e.to_string() }),
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_autostart_tests {
    use super::*;

    #[test]
    fn entry_has_required_keys_and_quoted_exec() {
        let entry = linux_autostart_entry("/opt/Bili Music/bilimusic");
        assert!(entry.starts_with("[Desktop Entry]\n"));
        assert!(entry.contains("Type=Application\n"));
        assert!(entry.contains("Name=BiliMusic\n"));
        assert!(entry.contains("Comment=BiliMusic"));
        assert!(entry.contains("Exec=\"/opt/Bili Music/bilimusic\"\n"));
        assert!(entry.contains("Terminal=false\n"));
        assert!(entry.contains("Hidden=false\n"));
        assert!(entry.contains("NoDisplay=false\n"));
        assert!(entry.contains("X-GNOME-Autostart-enabled=true\n"));
    }

    #[test]
    fn exec_arg_escapes_special_chars() {
        assert_eq!(linux_desktop_exec_arg("/usr/bin/bilimusic"), "/usr/bin/bilimusic");
        assert_eq!(linux_desktop_exec_arg("/a b/c"), "\"/a b/c\"");
        assert_eq!(linux_desktop_exec_arg("/a\"b"), "\"/a\\\"b\"");
        assert_eq!(linux_desktop_exec_arg("/a$b"), "\"/a\\$b\"");
        assert_eq!(linux_desktop_exec_arg("/a%b"), "/a%%b");
    }

    #[test]
    fn enabled_parsing_respects_hidden_and_gnome_key() {
        let entry = linux_autostart_entry("/usr/bin/bilimusic");
        assert!(linux_desktop_is_enabled(&entry));
        assert!(!linux_desktop_is_enabled(&entry.replace("Hidden=false", "Hidden=true")));
        assert!(!linux_desktop_is_enabled(
            &entry.replace("X-GNOME-Autostart-enabled=true", "X-GNOME-Autostart-enabled=false")
        ));
        assert!(!linux_desktop_is_enabled(""));
        // 只认 [Desktop Entry] 段：其它段的 Hidden=true 不影响结果
        let with_other = format!("{}\n[Desktop Action other]\nHidden=true\n", entry);
        assert!(linux_desktop_is_enabled(&with_other));
    }

    #[test]
    fn write_and_remove_roundtrip_in_temp_dir() {
        let dir = std::env::temp_dir().join(format!("bilimusic-autostart-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        linux_autostart_write(&dir, "/tmp/BiliMusic Test/bilimusic").expect("write");
        let raw = std::fs::read_to_string(dir.join(AUTOSTART_DESKTOP_FILE)).expect("read");
        assert!(linux_desktop_is_enabled(&raw));
        assert!(raw.contains("Exec=\"/tmp/BiliMusic Test/bilimusic\""));
        linux_autostart_remove(&dir).expect("remove");
        assert!(!dir.join(AUTOSTART_DESKTOP_FILE).exists());
        // 再次删除不报错（幂等）
        linux_autostart_remove(&dir).expect("remove again");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
