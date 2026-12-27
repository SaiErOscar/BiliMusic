//! 系统字体枚举、全局取色器、全局媒体键（参考 electron/systemFonts.ts、fontUtils.ts、colorPicker.ts、mediaKeys.ts）
//!
//! - `system-fonts:list`：Windows 读 HKLM/HKCU 的 Fonts 注册表键（winreg 直接读 UTF-16 值，无 GBK 乱码），
//!   按 fontUtils.ts 的 parseRegFonts 规则清洗，与 BUILTIN_FONTS 合并去重排序。
//! - `color-picker:open`：Rust 侧 GDI 抓取光标所在显示器画面 → PNG；在 127.0.0.1 随机端口起一个极小的
//!   axum 服务提供覆盖层页面（/picker、/shot、/submit、/cancel），取色窗口加载该页面。页面与 Rust 之间
//!   用同源 fetch 通信（不依赖 Tauri IPC 的 remote 来源限制）；全屏置顶覆盖层显示屏幕快照，鼠标移动放大镜
//!   取色、左键点击确定、右键 / Esc 取消，右下角面板也可手动输入 HEX。
//! - `mediaKeys:set-enabled` / `mediaKeys:get-enabled`：tauri-plugin-global-shortcut 注册媒体键
//!   （MediaPlayPause / MediaTrackNext / MediaTrackPrevious / MediaStop → `mediaKeys:command` 事件）。
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::state::Core;

// ============================================================================
// 通用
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
        Some(Value::String(s)) => s == "true" || s == "1",
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
        _ => false,
    }
}

pub async fn handle(app: &AppHandle, core: &Core, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match channel {
        "system-fonts:list" => Some(Ok(json!(collect_system_fonts()))),

        "color-picker:open" => {
            let initial = match args.first() {
                Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
                _ => None,
            };
            Some(open_picker(app, initial).await)
        }
        // 兼容 Electron 内部通道名：取当前屏幕快照 data URL / 提交 / 取消
        "color-picker:screen" => Some(Ok(picker_screen_data_url())),
        "color-picker:submit" => {
            if let Some(hex) = arg_str(args, 0).and_then(|s| normalize_hex(&s)) {
                settle_picker(Some(hex));
            }
            Some(Ok(Value::Null))
        }
        "color-picker:cancel" => {
            settle_picker(None);
            Some(Ok(Value::Null))
        }
        "color-picker:pick" | "color-picker:pick-point" | "color-picker:pick-cancel" => Some(Ok(Value::Null)),

        "mediaKeys:set-enabled" => {
            let enabled = arg_bool(args, 0);
            Some(Ok(media_keys_set_enabled(app, core, enabled)))
        }
        "mediaKeys:get-enabled" => {
            let any = !registered_media_keys().lock().unwrap().is_empty();
            Some(Ok(json!(any)))
        }
        "mediaKeys:get-feature" => {
            let any = !registered_media_keys().lock().unwrap().is_empty();
            Some(Ok(json!(if any { "hardware-keys" } else { "media-session" })))
        }

        _ => None,
    }
}

// ============================================================================
// 系统字体
// ============================================================================

/// 内置保底字体（与 electron/systemFonts.ts 的 BUILTIN_FONTS 一致）
const BUILTIN_FONTS: &[&str] = &[
    "system-ui",
    "Microsoft YaHei",
    "SimHei",
    "SimSun",
    "KaiTi",
    "FangSong",
    "PingFang SC",
    "Hiragino Sans GB",
    "Heiti SC",
    "Arial",
    "Segoe UI",
    "Consolas",
];

static FONTS_CACHE: OnceLock<Vec<String>> = OnceLock::new();

fn push_unique(out: &mut Vec<String>, seen: &mut std::collections::HashSet<String>, name: &str) {
    let v = name.trim();
    if !v.is_empty() && seen.insert(v.to_string()) {
        out.push(v.to_string());
    }
}

fn is_font_file(file: &str) -> bool {
    let f = file.trim().trim_matches('"').to_ascii_lowercase();
    f.ends_with(".ttf") || f.ends_with(".otf") || f.ends_with(".ttc")
}

/// 对应 fontUtils.ts 的 parseRegFonts 清洗规则：
/// 去掉尾部 ` (TrueType)` / ` (OpenType)`，再去掉尾部 ` Regular`，去空白后非空才收。
fn parse_font_value_name(value_name: &str) -> Option<String> {
    let mut display = value_name.trim();
    let lower = display.to_ascii_lowercase();
    for suffix in ["(truetype)", "(opentype)"] {
        if lower.ends_with(suffix) {
            let cut = display.len() - suffix.len();
            display = display[..cut].trim_end();
            break;
        }
    }
    let lower = display.to_ascii_lowercase();
    if lower.ends_with(" regular") {
        display = display[..display.len() - " regular".len()].trim_end();
    }
    let v = display.trim();
    if v.is_empty() {
        None
    } else {
        Some(v.to_string())
    }
}

#[cfg(windows)]
fn reg_value_utf16(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    let s = String::from_utf16_lossy(&units);
    s.trim_end_matches('\0').to_string()
}

#[cfg(windows)]
fn list_windows_fonts() -> Vec<String> {
    use winreg::enums::{RegType, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    let mut out: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        let hk = RegKey::predef(root);
        let Ok(key) = hk.open_subkey("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts") else {
            continue;
        };
        for (name, val) in key.enum_values().flatten() {
            if val.vtype != RegType::REG_SZ && val.vtype != RegType::REG_EXPAND_SZ {
                continue;
            }
            let file = reg_value_utf16(&val.bytes);
            if !is_font_file(&file) {
                continue;
            }
            if let Some(display) = parse_font_value_name(&name) {
                push_unique(&mut out, &mut seen, &display);
            }
        }
    }
    out
}

#[cfg(not(windows))]
fn list_windows_fonts() -> Vec<String> {
    Vec::new()
}

/// 近似 `localeCompare(b, 'en', { numeric: true })`：英文/数字在前、中文等非 ASCII 在后；
/// 同段内忽略大小写、连续数字按数值比较。
fn font_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let ca: Vec<char> = a.chars().collect();
    let cb: Vec<char> = b.chars().collect();
    let (mut i, mut j) = (0usize, 0usize);
    while i < ca.len() && j < cb.len() {
        let x = ca[i];
        let y = cb[j];
        let xa = x.is_ascii();
        let ya = y.is_ascii();
        if xa != ya {
            return if xa { Ordering::Less } else { Ordering::Greater };
        }
        if x.is_ascii_digit() && y.is_ascii_digit() {
            let si = i;
            while i < ca.len() && ca[i].is_ascii_digit() {
                i += 1;
            }
            let sj = j;
            while j < cb.len() && cb[j].is_ascii_digit() {
                j += 1;
            }
            let na: String = ca[si..i].iter().collect();
            let nb: String = cb[sj..j].iter().collect();
            let ta = na.trim_start_matches('0');
            let tb = nb.trim_start_matches('0');
            let ord = ta
                .len()
                .cmp(&tb.len())
                .then_with(|| ta.cmp(tb))
                .then_with(|| na.len().cmp(&nb.len()));
            if ord != Ordering::Equal {
                return ord;
            }
            continue;
        }
        let lx = x.to_ascii_lowercase();
        let ly = y.to_ascii_lowercase();
        if lx != ly {
            return lx.cmp(&ly);
        }
        i += 1;
        j += 1;
    }
    ca.len().cmp(&cb.len()).then_with(|| a.cmp(b))
}

fn collect_system_fonts() -> Vec<String> {
    FONTS_CACHE
        .get_or_init(|| {
            let mut out: Vec<String> = Vec::new();
            let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
            for name in BUILTIN_FONTS {
                push_unique(&mut out, &mut seen, name);
            }
            for name in list_windows_fonts() {
                push_unique(&mut out, &mut seen, &name);
            }
            out.sort_by(|a, b| font_cmp(a, b));
            out
        })
        .clone()
}

// ============================================================================
// 全局取色器
// ============================================================================

struct Shot {
    png: Vec<u8>,
}

struct PickerState {
    /// 当前等待结果的请求：(session, sender)
    pending: Option<(u64, tokio::sync::oneshot::Sender<Option<String>>)>,
    shot: Option<Shot>,
    session: u64,
}

static PICKER_STATE: OnceLock<Mutex<PickerState>> = OnceLock::new();

fn picker_state() -> &'static Mutex<PickerState> {
    PICKER_STATE.get_or_init(|| {
        Mutex::new(PickerState {
            pending: None,
            shot: None,
            session: 0,
        })
    })
}

fn settle_picker(hex: Option<String>) {
    let tx = picker_state().lock().unwrap().pending.take();
    if let Some((_sid, tx)) = tx {
        let _ = tx.send(hex);
    }
}

fn normalize_hex(input: &str) -> Option<String> {
    let mut s = input.trim().to_ascii_lowercase();
    if !s.starts_with('#') {
        s.insert(0, '#');
    }
    let body = &s[1..];
    let full = if body.len() == 3 && body.chars().all(|c| c.is_ascii_hexdigit()) {
        body.chars().flat_map(|c| [c, c]).collect::<String>()
    } else if body.len() == 6 && body.chars().all(|c| c.is_ascii_hexdigit()) {
        body.to_string()
    } else {
        return None;
    };
    Some(format!("#{}", full))
}

fn picker_screen_data_url() -> Value {
    use base64::Engine as _;
    let png = picker_state().lock().unwrap().shot.as_ref().map(|s| s.png.clone());
    match png {
        Some(p) => Value::String(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(p)
        )),
        None => Value::Null,
    }
}

/// 光标所在显示器（物理像素矩形 + DPI 缩放）；取不到时回落到主显示器 / 1080p 默认值。
fn target_monitor(app: &AppHandle) -> (i32, i32, u32, u32, f64) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    match monitor {
        Some(m) => {
            let pos = m.position();
            let size = m.size();
            (pos.x, pos.y, size.width.max(1), size.height.max(1), m.scale_factor())
        }
        None => (0, 0, 1920, 1080, 1.0),
    }
}

struct CapturedScreen {
    png: Vec<u8>,
}

/// 用 GDI 截取指定屏幕矩形（物理像素），BGRA → RGBA 后编码 PNG。
#[cfg(windows)]
fn capture_rect_png(x: i32, y: i32, w: i32, h: i32) -> Option<CapturedScreen> {
    use image::ImageEncoder;
    use windows_sys::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC,
        SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, SRCCOPY,
    };
    if w <= 0 || h <= 0 {
        return None;
    }
    unsafe {
        let hdc_screen = GetDC(std::ptr::null_mut());
        if hdc_screen.is_null() {
            return None;
        }
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        let hbm = if hdc_mem.is_null() {
            std::ptr::null_mut()
        } else {
            CreateCompatibleBitmap(hdc_screen, w, h)
        };
        if hdc_mem.is_null() || hbm.is_null() {
            if !hbm.is_null() {
                DeleteObject(hbm);
            }
            if !hdc_mem.is_null() {
                DeleteDC(hdc_mem);
            }
            ReleaseDC(std::ptr::null_mut(), hdc_screen);
            return None;
        }
        let old = SelectObject(hdc_mem, hbm);
        let ok = BitBlt(hdc_mem, 0, 0, w, h, hdc_screen, x, y, SRCCOPY | CAPTUREBLT);
        // GetDIBits 要求位图未选入任何 DC：先还原旧的位图句柄
        SelectObject(hdc_mem, old);

        let mut bi: BITMAPINFO = std::mem::zeroed();
        bi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bi.bmiHeader.biWidth = w;
        bi.bmiHeader.biHeight = -h; // 负数 = top-down，行序与屏幕一致
        bi.bmiHeader.biPlanes = 1;
        bi.bmiHeader.biBitCount = 32;
        bi.bmiHeader.biCompression = BI_RGB;
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        let lines = if ok != 0 {
            GetDIBits(
                hdc_mem,
                hbm,
                0,
                h as u32,
                buf.as_mut_ptr() as *mut core::ffi::c_void,
                &mut bi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };
        DeleteObject(hbm);
        DeleteDC(hdc_mem);
        ReleaseDC(std::ptr::null_mut(), hdc_screen);
        if lines == 0 {
            return None;
        }

        // BGRA → RGBA
        let mut rgba = vec![0u8; buf.len()];
        for (i, px) in buf.chunks_exact(4).enumerate() {
            rgba[i * 4] = px[2];
            rgba[i * 4 + 1] = px[1];
            rgba[i * 4 + 2] = px[0];
            rgba[i * 4 + 3] = 255;
        }
        let mut png: Vec<u8> = Vec::new();
        let encoder = image::codecs::png::PngEncoder::new(&mut png);
        encoder
            .write_image(&rgba, w as u32, h as u32, image::ExtendedColorType::Rgba8)
            .ok()?;
        Some(CapturedScreen { png })
    }
}

#[cfg(not(windows))]
fn capture_rect_png(_x: i32, _y: i32, _w: i32, _h: i32) -> Option<CapturedScreen> {
    None
}

static PICKER_SERVER: tokio::sync::OnceCell<u16> = tokio::sync::OnceCell::const_new();

async fn ensure_picker_server() -> Result<u16, String> {
    let port = *PICKER_SERVER
        .get_or_try_init(|| async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|e| format!("取色器本地服务启动失败：{}", e))?;
            let port = listener.local_addr().map_err(|e| e.to_string())?.port();
            let router = axum::Router::new()
                .route("/picker", axum::routing::get(picker_page))
                .route("/shot", axum::routing::get(picker_shot))
                .route("/submit", axum::routing::get(picker_submit))
                .route("/cancel", axum::routing::get(picker_cancel));
            tauri::async_runtime::spawn(async move {
                if let Err(e) = axum::serve(listener, router).await {
                    eprintln!("[color-picker] 本地服务退出：{}", e);
                }
            });
            Ok::<u16, String>(port)
        })
        .await?;
    Ok(port)
}

async fn picker_page() -> axum::response::Html<&'static str> {
    axum::response::Html(PICKER_HTML)
}

async fn picker_shot() -> axum::response::Response {
    use axum::body::Body;
    use axum::http::{header, StatusCode};
    use axum::response::{IntoResponse, Response};
    let png = picker_state().lock().unwrap().shot.as_ref().map(|s| s.png.clone());
    match png {
        Some(png) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(png))
            .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "err").into_response()),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::empty())
            .unwrap_or_else(|_| (StatusCode::NOT_FOUND, "").into_response()),
    }
}

#[derive(serde::Deserialize)]
struct PickerQuery {
    session: Option<String>,
    hex: Option<String>,
}

fn session_matches(session: Option<&str>) -> bool {
    let st = picker_state().lock().unwrap();
    match (&st.pending, session) {
        (Some((sid, _)), Some(s)) => s.parse::<u64>().map(|v| v == *sid).unwrap_or(false),
        (Some(_), None) => true,
        _ => false,
    }
}

async fn picker_submit(axum::extract::Query(q): axum::extract::Query<PickerQuery>) -> axum::response::Response {
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    let Some(hex) = q.hex.as_deref().and_then(normalize_hex) else {
        return (StatusCode::BAD_REQUEST, "invalid hex").into_response();
    };
    if !session_matches(q.session.as_deref()) {
        return (StatusCode::CONFLICT, "no pending picker").into_response();
    }
    settle_picker(Some(hex));
    (StatusCode::NO_CONTENT, "").into_response()
}

async fn picker_cancel(axum::extract::Query(q): axum::extract::Query<PickerQuery>) -> axum::response::Response {
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    if !session_matches(q.session.as_deref()) {
        return (StatusCode::CONFLICT, "no pending picker").into_response();
    }
    settle_picker(None);
    (StatusCode::NO_CONTENT, "").into_response()
}

async fn open_picker(app: &AppHandle, initial_hex: Option<String>) -> Result<Value, String> {
    // 已有取色窗口：先以取消结束上一次请求，等旧窗口销毁后再创建（避免 label 冲突）
    if app.get_webview_window("color-picker").is_some() {
        settle_picker(None);
        for _ in 0..80 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if app.get_webview_window("color-picker").is_none() {
                break;
            }
        }
        if let Some(w) = app.get_webview_window("color-picker") {
            let _ = w.destroy();
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    }

    let initial = initial_hex
        .as_deref()
        .and_then(normalize_hex)
        .unwrap_or_else(|| "#ff375f".to_string());
    let port = ensure_picker_server().await?;

    // 先截屏（此时取色窗口尚未创建，不会把自己截进去）
    let (mx, my, mw, mh, scale) = target_monitor(app);
    let captured = capture_rect_png(mx, my, mw as i32, mh as i32);

    let (tx, mut rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let session = {
        let mut st = picker_state().lock().unwrap();
        st.session = st.session.wrapping_add(1);
        let s = st.session;
        st.shot = captured.map(|c| Shot { png: c.png });
        st.pending = Some((s, tx));
        s
    };

    let url = format!(
        "http://127.0.0.1:{}/picker?session={}&initial={}",
        port,
        session,
        urlencoding::encode(&initial)
    );
    let parsed = url
        .parse()
        .map_err(|e| format!("取色器地址无效：{}", e))?;

    let scale = if scale.is_finite() && scale > 0.1 { scale } else { 1.0 };
    let builder = WebviewWindowBuilder::new(app, "color-picker", WebviewUrl::External(parsed))
        .title("取色器")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .focused(true)
        .visible(false)
        .position(mx as f64 / scale, my as f64 / scale)
        .inner_size(mw as f64 / scale, mh as f64 / scale);

    let win = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            let mut st = picker_state().lock().unwrap();
            if st.pending.as_ref().map(|(s, _)| *s) == Some(session) {
                st.pending = None;
            }
            st.shot = None;
            return Err(format!("打开取色器失败：{}", e));
        }
    };
    let _ = win.show();
    let _ = win.set_fullscreen(true);
    let _ = win.set_focus();

    // 等待结果：页面提交 / 取消 / 窗口被外部关闭
    let result: Option<String> = loop {
        tokio::select! {
            r = &mut rx => {
                break r.ok().flatten();
            }
            _ = tokio::time::sleep(Duration::from_millis(120)) => {
                if app.get_webview_window("color-picker").is_none() {
                    let mut st = picker_state().lock().unwrap();
                    if st.pending.as_ref().map(|(s, _)| *s) == Some(session) {
                        st.pending = None;
                    }
                    break None;
                }
            }
        }
    };

    // 关闭窗口并清理本次会话状态
    if let Some(w) = app.get_webview_window("color-picker") {
        let _ = w.destroy();
    }
    {
        let mut st = picker_state().lock().unwrap();
        if st.pending.as_ref().map(|(s, _)| *s) == Some(session) {
            st.pending = None;
        }
        if st.session == session {
            st.shot = None;
        }
    }

    Ok(match result {
        Some(hex) => Value::String(hex),
        None => Value::Null,
    })
}

/// 全屏取色覆盖层页面（同源 fetch 与 Rust 通信：/shot 拿截图，/submit 或 /cancel 回传结果）
const PICKER_HTML: &str = r##"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>取色器</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  html, body { width:100%; height:100%; overflow:hidden; background:#1b1b1f; color:#eee; cursor:crosshair;
    user-select:none; -webkit-user-select:none; font-family:'Microsoft YaHei', system-ui, sans-serif; }
  #shot { position:fixed; left:0; top:0; width:100vw; height:100vh; display:block; cursor:crosshair; }
  body.no-shot #shot { display:none; }
  body.no-shot { cursor:default; }
  #hint { position:fixed; left:50%; top:18px; transform:translateX(-50%); background:rgba(20,20,24,.88);
    border:1px solid rgba(255,255,255,.16); border-radius:18px; padding:7px 16px; font-size:13px;
    color:#fff; white-space:nowrap; pointer-events:none; z-index:20; }
  #cross { position:fixed; display:none; pointer-events:none; z-index:15; }
  #cross .h { position:absolute; left:-80px; top:0; width:160px; height:1px; background:#ff375f; box-shadow:0 0 1px rgba(0,0,0,.9); }
  #cross .v { position:absolute; top:-80px; left:0; width:1px; height:160px; background:#ff375f; box-shadow:0 0 1px rgba(0,0,0,.9); }
  #cross .box { position:absolute; left:-6px; top:-6px; width:11px; height:11px; border:1px solid #fff;
    box-shadow:0 0 0 1px rgba(0,0,0,.6), inset 0 0 0 1px rgba(0,0,0,.4); }
  #loupe { position:fixed; display:none; width:156px; height:156px; border-radius:10px; overflow:hidden;
    border:1px solid rgba(255,255,255,.35); box-shadow:0 6px 24px rgba(0,0,0,.5); pointer-events:none; z-index:25;
    background:rgba(20,20,24,.92); }
  #loupe canvas { width:150px; height:150px; display:block; image-rendering:pixelated; margin:2px; }
  #preview { position:fixed; display:none; z-index:26; pointer-events:none; background:rgba(20,20,24,.92);
    border:1px solid rgba(255,255,255,.2); border-radius:8px; padding:6px 10px; white-space:nowrap; }
  #preview .sw { display:inline-block; width:20px; height:20px; border-radius:4px; border:1px solid rgba(255,255,255,.35);
    vertical-align:middle; margin-right:8px; }
  #preview .hex { font-family:Consolas, monospace; font-size:13px; vertical-align:middle; }
  #panel { position:fixed; right:20px; bottom:20px; z-index:30; width:240px; background:rgba(34,34,38,.96);
    border:1px solid rgba(255,255,255,.14); border-radius:12px; padding:12px; box-shadow:0 10px 32px rgba(0,0,0,.45);
    cursor:default; }
  #panel .row { display:flex; align-items:center; gap:8px; margin-top:8px; }
  #panel .row:first-child { margin-top:0; }
  #panel .swatch { width:34px; height:34px; border-radius:6px; border:1px solid rgba(255,255,255,.25); flex:0 0 auto; }
  #panel input[type=text] { flex:1; min-width:0; background:#1a1a1d; border:1px solid #444; border-radius:6px; color:#eee;
    padding:6px 8px; font-size:13px; font-family:Consolas, monospace; outline:none; }
  #panel input[type=text]:focus { border-color:#ff375f; }
  #panel .btn { flex:1; height:30px; border:none; border-radius:6px; font-size:13px; cursor:pointer; }
  #panel .btn.ok { background:#ff375f; color:#fff; }
  #panel .btn.cancel { background:#444; color:#eee; }
  #panel .btn:hover { filter:brightness(1.1); }
  #panel .tip { font-size:11px; color:#9a9aa2; margin-top:8px; line-height:1.5; }
</style>
</head>
<body class="no-shot">
<canvas id="shot" width="0" height="0"></canvas>
<div id="hint">移动鼠标取色 · 左键点击确定 · 右键 / Esc 取消</div>
<div id="cross"><div class="h"></div><div class="v"></div><div class="box"></div></div>
<div id="loupe"><canvas id="loupeCv" width="150" height="150"></canvas></div>
<div id="preview"><span class="sw" id="pvSw"></span><span class="hex" id="pvHex"></span></div>
<div id="panel">
  <div class="row"><div class="swatch" id="panelSw"></div><input id="hexInput" type="text" maxlength="7" spellcheck="false" autocomplete="off" /></div>
  <div class="row"><button class="btn ok" id="okBtn">确定</button><button class="btn cancel" id="cancelBtn">取消</button></div>
  <div class="tip" id="panelTip">点击屏幕任意位置直接拾取该点颜色；也可以在此手动输入 HEX 后点确定。</div>
</div>
<script>
(function () {
  var q = new URLSearchParams(location.search);
  var session = q.get('session') || '';
  var initial = q.get('initial') || '#ff375f';
  var shotCv = document.getElementById('shot');
  var shotCtx = shotCv.getContext('2d', { willReadFrequently: true });
  var loupe = document.getElementById('loupe');
  var loupeCv = document.getElementById('loupeCv');
  var loupeCtx = loupeCv.getContext('2d');
  var cross = document.getElementById('cross');
  var preview = document.getElementById('preview');
  var pvSw = document.getElementById('pvSw');
  var pvHex = document.getElementById('pvHex');
  var panelSw = document.getElementById('panelSw');
  var hexInput = document.getElementById('hexInput');
  var hint = document.getElementById('hint');
  var panelTip = document.getElementById('panelTip');
  var hasShot = false, W = 0, H = 0, done = false;

  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function normHex(s) {
    s = String(s || '').trim();
    if (s.charAt(0) !== '#') s = '#' + s;
    if (/^#[0-9a-fA-F]{3}$/.test(s)) {
      s = '#' + s.charAt(1) + s.charAt(1) + s.charAt(2) + s.charAt(2) + s.charAt(3) + s.charAt(3);
    }
    return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : null;
  }
  function setPanel(hex) {
    panelSw.style.background = hex;
    hexInput.value = hex.toUpperCase();
    pvSw.style.background = hex;
    pvHex.textContent = hex.toUpperCase();
  }
  setPanel(normHex(initial) || '#ff375f');
  hexInput.blur();

  // 屏幕快照由主进程在打开本窗口前抓取（不含本窗口自身）
  fetch('/shot', { cache: 'no-store' }).then(function (r) {
    if (!r.ok) throw new Error('no shot');
    return r.blob();
  }).then(function (blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob);
      var im = new Image();
      im.onload = function () { URL.revokeObjectURL(url); resolve(im); };
      im.onerror = function () { URL.revokeObjectURL(url); reject(new Error('decode failed')); };
      im.src = url;
    });
  }).then(function (im) {
    W = im.naturalWidth;
    H = im.naturalHeight;
    shotCv.width = W;
    shotCv.height = H;
    shotCtx.drawImage(im, 0, 0);
    hasShot = true;
    document.body.classList.remove('no-shot');
  }).catch(function () {
    hint.style.display = 'none';
    panelTip.textContent = '未能截取屏幕画面，可在此手动输入 HEX 颜色后点确定。';
  });

  function sampleAt(clientX, clientY) {
    if (!hasShot || !W || !H) return null;
    var px = clamp(Math.floor(clientX / window.innerWidth * W), 0, W - 1);
    var py = clamp(Math.floor(clientY / window.innerHeight * H), 0, H - 1);
    var d = shotCtx.getImageData(px, py, 1, 1).data;
    return '#' + [d[0], d[1], d[2]].map(function (x) { return x.toString(16).padStart(2, '0'); }).join('');
  }

  function drawLoupe(clientX, clientY) {
    if (!hasShot) return;
    var n = 15, cell = 10, half = (n - 1) / 2;
    var px = clamp(Math.floor(clientX / window.innerWidth * W), 0, W - 1);
    var py = clamp(Math.floor(clientY / window.innerHeight * H), 0, H - 1);
    var sx = clamp(px - half, 0, Math.max(0, W - n));
    var sy = clamp(py - half, 0, Math.max(0, H - n));
    loupeCtx.imageSmoothingEnabled = false;
    loupeCtx.clearRect(0, 0, 150, 150);
    loupeCtx.drawImage(shotCv, sx, sy, n, n, 0, 0, n * cell, n * cell);
    loupeCtx.strokeStyle = '#ffffff';
    loupeCtx.lineWidth = 2;
    loupeCtx.strokeRect((px - sx) * cell - 1, (py - sy) * cell - 1, cell + 2, cell + 2);
    loupeCtx.strokeStyle = 'rgba(0,0,0,.75)';
    loupeCtx.lineWidth = 1;
    loupeCtx.strokeRect((px - sx) * cell - 2.5, (py - sy) * cell - 2.5, cell + 5, cell + 5);
  }

  function placeLoupe(clientX, clientY) {
    var lw = 156, lh = 156;
    var lx = clientX + 24, ly = clientY + 24;
    if (lx + lw > window.innerWidth) lx = clientX - lw - 24;
    if (ly + lh > window.innerHeight) ly = clientY - lh - 24;
    loupe.style.left = Math.max(4, lx) + 'px';
    loupe.style.top = Math.max(4, ly) + 'px';
  }

  function hideOverlay() {
    cross.style.display = 'none';
    preview.style.display = 'none';
    loupe.style.display = 'none';
  }

  function overPanel(e) {
    return !!(e.target && e.target.closest && e.target.closest('#panel'));
  }

  window.addEventListener('mousemove', function (e) {
    if (!hasShot || overPanel(e)) { hideOverlay(); return; }
    cross.style.display = 'block';
    cross.style.left = e.clientX + 'px';
    cross.style.top = e.clientY + 'px';
    var hex = sampleAt(e.clientX, e.clientY);
    if (!hex) return;
    setPanel(hex);
    preview.style.display = 'block';
    loupe.style.display = 'block';
    drawLoupe(e.clientX, e.clientY);
    placeLoupe(e.clientX, e.clientY);
    var lx = e.clientX + 20, ly = e.clientY + 20;
    if (lx + 110 > window.innerWidth) lx = e.clientX - 130;
    if (ly + 40 > window.innerHeight) ly = e.clientY - 48;
    preview.style.left = lx + 'px';
    preview.style.top = ly + 'px';
  });

  window.addEventListener('mousedown', function (e) {
    if (overPanel(e)) return;
    if (e.button === 0) {
      if (hasShot) {
        var hex = sampleAt(e.clientX, e.clientY);
        if (hex) { submit(hex); return; }
      }
    } else if (e.button === 2) {
      cancel();
    }
  });
  window.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { cancel(); }
    else if (e.key === 'Enter' && document.activeElement === hexInput) { tryManual(); }
  });
  document.getElementById('okBtn').addEventListener('click', tryManual);
  document.getElementById('cancelBtn').addEventListener('click', cancel);
  hexInput.addEventListener('input', function () {
    var h = normHex(hexInput.value);
    if (h) { panelSw.style.background = h; }
  });
  hexInput.addEventListener('focus', function () { hexInput.select(); hideOverlay(); });

  function tryManual() {
    var h = normHex(hexInput.value);
    if (!h) { hexInput.style.borderColor = '#ff375f'; hexInput.focus(); return; }
    submit(h);
  }
  function submit(hex) {
    if (done) return;
    done = true;
    hexInput.value = hex.toUpperCase();
    fetch('/submit?session=' + encodeURIComponent(session) + '&hex=' + encodeURIComponent(hex), { cache: 'no-store' }).catch(function () {});
  }
  function cancel() {
    if (done) return;
    done = true;
    fetch('/cancel?session=' + encodeURIComponent(session), { cache: 'no-store' }).catch(function () {});
  }
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('drop', function (e) { e.preventDefault(); });
  window.focus();
})();
</script>
</body>
</html>
"##;

// ============================================================================
// 全局媒体键
// ============================================================================

static REGISTERED_MEDIA_KEYS: OnceLock<Mutex<Vec<&'static str>>> = OnceLock::new();

fn registered_media_keys() -> &'static Mutex<Vec<&'static str>> {
    REGISTERED_MEDIA_KEYS.get_or_init(|| Mutex::new(Vec::new()))
}

/// (Electron accelerator 名 → 回传给渲染层的 failedKeys 用，插件媒体键 Code，渲染层命令)
fn media_key_defs() -> [(&'static str, tauri_plugin_global_shortcut::Code, &'static str); 4] {
    use tauri_plugin_global_shortcut::Code;
    [
        ("MediaPlayPause", Code::MediaPlayPause, "toggle-play"),
        ("MediaNextTrack", Code::MediaTrackNext, "next"),
        ("MediaPreviousTrack", Code::MediaTrackPrevious, "prev"),
        ("MediaStop", Code::MediaStop, "stop"),
    ]
}

/// 与 Electron 对齐：把开关键位意图镜像到 data_dir/media-keys-preference.json
fn write_media_keys_preference(core: &Core, enabled: bool) {
    let _ = std::fs::create_dir_all(&core.data_dir);
    let path = core.data_dir.join("media-keys-preference.json");
    if let Ok(s) = serde_json::to_string_pretty(&json!({ "globalMediaKeys": enabled })) {
        let _ = std::fs::write(path, s);
    }
}

fn media_keys_set_enabled(app: &AppHandle, core: &Core, enabled: bool) -> Value {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

    write_media_keys_preference(core, enabled);

    let gs = app.global_shortcut();

    if !enabled {
        let keys: Vec<&'static str> = {
            let mut g = registered_media_keys().lock().unwrap();
            std::mem::take(&mut *g)
        };
        for name in keys {
            if let Some((_, code, _)) = media_key_defs().into_iter().find(|(n, _, _)| *n == name) {
                let _ = gs.unregister(Shortcut::new(None, code));
            }
        }
        return json!({ "ok": true, "failedKeys": [] });
    }

    let mut failed: Vec<String> = Vec::new();
    for (electron_name, code, command) in media_key_defs() {
        {
            let g = registered_media_keys().lock().unwrap();
            if g.iter().any(|k| *k == electron_name) {
                continue;
            }
        }
        let shortcut = Shortcut::new(None, code);
        let res = gs.on_shortcut(shortcut, move |app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                let _ = app.emit("mediaKeys:command", command);
            }
        });
        match res {
            Ok(()) => {
                registered_media_keys().lock().unwrap().push(electron_name);
            }
            Err(e) => {
                eprintln!("[mediaKeys] 注册 {} 失败：{}", electron_name, e);
                failed.push(electron_name.to_string());
            }
        }
    }

    if failed.is_empty() {
        json!({ "ok": true, "failedKeys": [] })
    } else {
        let any_ok = !registered_media_keys().lock().unwrap().is_empty();
        json!({
            "ok": false,
            "reason": if any_ok { "partial" } else { "occupied" },
            "failedKeys": failed
        })
    }
}
