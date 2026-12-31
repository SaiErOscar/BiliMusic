//! 托盘弹窗（330×342 无边框透明卡片）+ 主题化图标（主窗口 / 托盘）。
//!
//! 参考 Electron `electron/main.ts` 的：
//! - `getTrayHtml()` / `createTrayWindow()` / `showTrayWindowAt()` / `toggleTrayWindow()`（托盘弹窗）
//! - `loadThemedIcon()` / `applyThemedIcons()` / `createTrayIcon()`（主题化图标）
//!
//! 页面由本地代理 `http://127.0.0.1:<port>/tray` 提供（`proxy.rs` 的 `/tray` 路由），
//! 页面 JS 用 `window.__TAURI__.event.listen('tray:state', ...)` 收状态、
//! `window.__TAURI__.core.invoke('ipc_call', { channel: 'tray:command', args: [cmd] })` 发命令；
//! 状态与命令都复用 `mini.rs` 已实现的 `tray:get-state` / `tray:player-state` / `tray:command` 通道。

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::image::Image;
use tauri::{AppHandle, Manager, PhysicalPosition, Rect, WebviewUrl, WebviewWindowBuilder};

/// 托盘弹窗逻辑尺寸（与 Electron 一致）
const POPUP_W: f64 = 330.0;
const POPUP_H: f64 = 342.0;
/// 弹窗与屏幕边缘的安全边距
const EDGE_MARGIN: f64 = 8.0;
/// 弹窗与托盘图标之间的间隙
const ANCHOR_GAP: f64 = 10.0;
const POPUP_LABEL: &str = "tray-popup";

/// 最近一次「失焦隐藏」的时刻。
///
/// 点击托盘图标时系统可能先让弹窗失焦（弹窗自动隐藏），随后才把托盘点击事件派发过来；
/// 若不做这层保护，右键的「显示 / 隐藏」会先隐藏再被立刻重新打开。
static LAST_BLUR_HIDE: Mutex<Option<Instant>> = Mutex::new(None);

// ===== 主题化图标（icon-<theme>-<mode>.png / tray-<theme>-<mode>.png） =====

/// 主题图标集（由 `electron/icons/` 复制到 `icons/themed/`，编译期静态打入二进制）。
const THEMED_ICONS: &[(&str, &[u8])] = &[
    ("icon-default-dark", include_bytes!("../icons/themed/icon-default-dark.png")),
    ("icon-default-light", include_bytes!("../icons/themed/icon-default-light.png")),
    ("icon-forest-dark", include_bytes!("../icons/themed/icon-forest-dark.png")),
    ("icon-forest-light", include_bytes!("../icons/themed/icon-forest-light.png")),
    ("icon-graphite-dark", include_bytes!("../icons/themed/icon-graphite-dark.png")),
    ("icon-graphite-light", include_bytes!("../icons/themed/icon-graphite-light.png")),
    ("icon-ocean-dark", include_bytes!("../icons/themed/icon-ocean-dark.png")),
    ("icon-ocean-light", include_bytes!("../icons/themed/icon-ocean-light.png")),
    ("icon-twilight-dark", include_bytes!("../icons/themed/icon-twilight-dark.png")),
    ("icon-twilight-light", include_bytes!("../icons/themed/icon-twilight-light.png")),
    ("tray-default-dark", include_bytes!("../icons/themed/tray-default-dark.png")),
    ("tray-default-light", include_bytes!("../icons/themed/tray-default-light.png")),
    ("tray-forest-dark", include_bytes!("../icons/themed/tray-forest-dark.png")),
    ("tray-forest-light", include_bytes!("../icons/themed/tray-forest-light.png")),
    ("tray-graphite-dark", include_bytes!("../icons/themed/tray-graphite-dark.png")),
    ("tray-graphite-light", include_bytes!("../icons/themed/tray-graphite-light.png")),
    ("tray-ocean-dark", include_bytes!("../icons/themed/tray-ocean-dark.png")),
    ("tray-ocean-light", include_bytes!("../icons/themed/tray-ocean-light.png")),
    ("tray-twilight-dark", include_bytes!("../icons/themed/tray-twilight-dark.png")),
    ("tray-twilight-light", include_bytes!("../icons/themed/tray-twilight-light.png")),
];

fn norm_mode(mode: &str) -> &'static str {
    if mode == "light" {
        "light"
    } else {
        "dark"
    }
}

fn decode_png(bytes: &[u8]) -> Option<image::RgbaImage> {
    image::load_from_memory(bytes).ok().map(|img| img.to_rgba8())
}

fn find_themed(name: &str) -> Option<image::RgbaImage> {
    THEMED_ICONS
        .iter()
        .find(|(n, _)| *n == name)
        .and_then(|(_, bytes)| decode_png(bytes))
}

/// 取主题图标；找不到对应主题时回落默认主题，再回落旧的 icon.png / tray.png。
fn themed_rgba(kind: &str, theme_id: &str, mode: &str) -> Option<image::RgbaImage> {
    let mode = norm_mode(mode);
    let theme = theme_id.trim();
    if !theme.is_empty() && theme != "default" {
        if let Some(img) = find_themed(&format!("{}-{}-{}", kind, theme, mode)) {
            return Some(img);
        }
    }
    if let Some(img) = find_themed(&format!("{}-default-{}", kind, mode)) {
        return Some(img);
    }
    let fallback: &[u8] = if kind == "tray" {
        include_bytes!("../icons/tray.png")
    } else {
        include_bytes!("../icons/icon.png")
    };
    decode_png(fallback)
}

fn rgba_to_tauri(img: image::RgbaImage) -> Image<'static> {
    let (w, h) = (img.width(), img.height());
    Image::new_owned(img.into_raw(), w, h)
}

/// 主窗口图标（256px 主题化成品；托盘/任务栏由系统从多尺寸资源挑选）。
pub fn window_icon(theme_id: &str, mode: &str) -> Option<Image<'static>> {
    themed_rgba("icon", theme_id, mode).map(rgba_to_tauri)
}

/// 托盘图标：主题化成品缩到 32×32（与 Electron `createTrayIcon()` 的 resize({32,32}) 一致）。
///
/// 注意：旧 `icons/tray.png` 是纯白单色语义（Electron 侧会重着色），Tauri 下直接使用会「发白」，
/// 所以托盘一律优先走 `tray-<theme>-<mode>.png` 彩色成品。
pub fn tray_icon(theme_id: &str, mode: &str) -> Option<Image<'static>> {
    let img = themed_rgba("tray", theme_id, mode)?;
    let small = image::imageops::resize(&img, 32, 32, image::imageops::FilterType::Lanczos3);
    Some(rgba_to_tauri(small))
}

fn push_window_icon(app: &AppHandle, theme_id: &str, mode: &str) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        if let Some(img) = window_icon(theme_id, mode) {
            return win.set_icon(img).is_ok();
        }
    }
    false
}

fn push_tray_icon(app: &AppHandle, theme_id: &str, mode: &str) -> bool {
    if let Some(tray) = app.tray_by_id("main-tray") {
        if let Some(img) = tray_icon(theme_id, mode) {
            return tray.set_icon(Some(img)).is_ok();
        }
    }
    false
}

/// `theme:apply-icon` 的实现：按主题 + 明暗更新主窗口与托盘图标。
///
/// Windows 对已显示窗口的任务栏 / 标题栏图标有强缓存，单次 set_icon 可能被吞掉，
/// 因此与 Electron `applyThemedIcons()` 一样做延迟补写（80ms / 300ms 各再写一次）。
pub fn apply_themed_icons(app: &AppHandle, theme_id: &str, mode: &str) -> Value {
    let theme_id = {
        let t = theme_id.trim();
        if t.is_empty() {
            "default"
        } else {
            t
        }
    };
    let mode = norm_mode(mode);
    let win_ok = push_window_icon(app, theme_id, mode);
    let tray_ok = push_tray_icon(app, theme_id, mode);

    let app2 = app.clone();
    let theme_owned = theme_id.to_string();
    let mode_owned = mode.to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = push_window_icon(&app2, &theme_owned, &mode_owned);
        tokio::time::sleep(Duration::from_millis(220)).await;
        let _ = push_window_icon(&app2, &theme_owned, &mode_owned);
    });

    json!({ "ok": true, "themeId": theme_id, "mode": mode, "window": win_ok, "tray": tray_ok })
}

/// 启动时的主题图标：优先读持久化存储里的主题设置，读不到用 Electron 的默认值（default / dark）。
pub fn startup_theme(core: &crate::state::Core) -> (String, String) {
    let store = core.read_store();
    let mut theme_id = "default".to_string();
    let mut mode = "dark".to_string();
    if let Some(raw) = store.get("bilimusic_settings") {
        if let Ok(v) = serde_json::from_str::<Value>(raw) {
            if let Some(id) = v.get("themeId").and_then(|x| x.as_str()) {
                if !id.is_empty() {
                    theme_id = id.to_string();
                }
            }
            if let Some(m) = v.get("mode").and_then(|x| x.as_str()) {
                if m == "light" || m == "dark" {
                    mode = m.to_string();
                }
            }
        }
    }
    if let Some(m) = store.get("theme-mode").map(|s| s.as_str()) {
        if m == "light" || m == "dark" {
            mode = m.to_string();
        }
    }
    (theme_id, mode)
}

// ===== 托盘弹窗窗口 =====

fn popup_url(app: &AppHandle) -> Option<tauri::Url> {
    let core: crate::state::Core = app.state::<crate::state::Core>().inner().clone();
    core.proxy_page_url("/tray").parse().ok()
}

/// 创建（或取回）托盘弹窗窗口。窗口常驻隐藏，右键时定位显示、失焦隐藏。
pub fn ensure_popup(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(w) = app.get_webview_window(POPUP_LABEL) {
        return Some(w);
    }
    let url = popup_url(app)?;
    let built = WebviewWindowBuilder::new(app, POPUP_LABEL, WebviewUrl::External(url))
        .title("BiliMusic")
        .inner_size(POPUP_W, POPUP_H)
        .min_inner_size(POPUP_W, POPUP_H)
        .max_inner_size(POPUP_W, POPUP_H)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .closable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .visible(false)
        .focused(false)
        .build();
    match built {
        Ok(w) => Some(w),
        Err(e) => {
            eprintln!("[tray] 创建托盘弹窗失败: {}", e);
            None
        }
    }
}

/// 启动时预创建隐藏的托盘弹窗（与 Electron `createTrayWindow()` 在启动阶段创建一致），
/// 这样第一次右键就是秒开。
pub fn prewarm(app: &AppHandle) {
    let _ = ensure_popup(app);
}

pub fn hide_tray_popup(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(POPUP_LABEL) {
        let _ = w.hide();
    }
}

/// 托盘弹窗失焦（点击外部 / 切走）时隐藏。
pub fn on_popup_blur(app: &AppHandle) {
    if let Ok(mut g) = LAST_BLUR_HIDE.lock() {
        *g = Some(Instant::now());
    }
    hide_tray_popup(app);
}

/// 按托盘图标矩形计算弹窗位置：水平居中于图标，优先放在图标上方，空间不足放下方，并按屏幕工作区收敛。
fn popup_position(app: &AppHandle, rect: Rect) -> Option<(f64, f64)> {
    let probe = rect.position.to_physical::<f64>(1.0);
    let monitor = app
        .monitor_from_point(probe.x, probe.y)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let sf = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let pos = rect.position.to_physical::<f64>(sf);
    let size = rect.size.to_physical::<f64>(sf);

    let w = POPUP_W * sf;
    let h = POPUP_H * sf;
    let margin = EDGE_MARGIN * sf;
    let gap = ANCHOR_GAP * sf;

    let (wa_x, wa_y, wa_w, wa_h) = match &monitor {
        Some(m) => {
            let wa = m.work_area();
            (
                wa.position.x as f64,
                wa.position.y as f64,
                wa.size.width as f64,
                wa.size.height as f64,
            )
        }
        None => {
            // 拿不到显示器信息时不做边界收敛，直接贴在图标上方
            let x = pos.x + size.width / 2.0 - w / 2.0;
            let y = pos.y - h - gap;
            return Some((x.round(), y.round()));
        }
    };

    let center_x = pos.x + size.width / 2.0;
    let mut x = center_x - w / 2.0;
    let min_x = wa_x + margin;
    let max_x = wa_x + wa_w - w - margin;
    if max_x >= min_x {
        x = x.clamp(min_x, max_x);
    } else {
        x = wa_x;
    }

    let above_y = pos.y - h - gap;
    let below_y = pos.y + size.height + gap;
    let max_y = (wa_y + wa_h - h - margin).max(wa_y);
    let y = if above_y >= wa_y {
        above_y
    } else if below_y <= max_y {
        below_y
    } else {
        max_y
    };

    Some((x.round(), y.round()))
}

/// 在托盘图标附近显示弹窗并聚焦。
pub fn show_tray_popup(app: &AppHandle, rect: Rect) {
    let Some(win) = ensure_popup(app) else { return };
    if let Some((x, y)) = popup_position(app, rect) {
        let _ = win.set_position(PhysicalPosition::new(x as i32, y as i32));
    }
    let _ = win.show();
    let _ = win.set_focus();
}

/// v1.5.2：按主显示器工作区**右上角**定位弹窗（Linux 的 ksni 后端拿不到托盘图标矩形，
/// `rect()` 恒为 `None`，只能贴屏幕角落）。
fn corner_position(app: &AppHandle) -> Option<(f64, f64)> {
    let monitor = app.primary_monitor().ok().flatten()?;
    let sf = monitor.scale_factor();
    let wa = monitor.work_area();
    let w = POPUP_W * sf;
    let margin = EDGE_MARGIN * sf;
    let min_x = wa.position.x as f64;
    let x = (wa.position.x as f64 + wa.size.width as f64 - w - margin).max(min_x);
    let y = wa.position.y as f64 + margin;
    Some((x.round(), y.round()))
}

/// v1.5.2：在屏幕工作区右上角显示托盘弹窗并聚焦（Linux 统一弹窗 / 菜单首项「打开托盘面板…」用）。
pub fn show_tray_popup_at_corner(app: &AppHandle) {
    let Some(win) = ensure_popup(app) else { return };
    if let Some((x, y)) = corner_position(app) {
        let _ = win.set_position(PhysicalPosition::new(x as i32, y as i32));
    }
    let _ = win.show();
    let _ = win.set_focus();
}

/// 失焦隐藏后的短暂窗口内把下一次点击视为「关闭」，返回 true 表示不再弹回。
fn recently_blur_hidden() -> bool {
    if let Ok(mut g) = LAST_BLUR_HIDE.lock() {
        if let Some(t) = *g {
            if t.elapsed() < Duration::from_millis(250) {
                *g = None;
                return true;
            }
        }
        *g = None;
    }
    false
}

/// 右键托盘图标：显示 / 隐藏弹窗（与 Electron `toggleTrayWindow()` 一致）。
pub fn toggle_tray_popup(app: &AppHandle, rect: Rect) {
    if let Some(w) = app.get_webview_window(POPUP_LABEL) {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
            return;
        }
    }
    // 刚才是因为点击托盘图标而失焦隐藏的：本次点击视为「关闭」，不再弹回
    if recently_blur_hidden() {
        return;
    }
    show_tray_popup(app, rect);
}

/// v1.5.2：托盘图标左键（Linux 统一弹窗）/ 中键：切换工作区右上角的托盘弹窗。
pub fn toggle_tray_popup_at_corner(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(POPUP_LABEL) {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
            return;
        }
    }
    if recently_blur_hidden() {
        return;
    }
    show_tray_popup_at_corner(app);
}

/// v1.5.2：当前是否为「统一弹窗」托盘样式（读 Core 里持久化的 tray_style，缺省 unified）。
pub fn is_unified_style(app: &AppHandle) -> bool {
    match app.try_state::<crate::state::Core>() {
        Some(core) => core.tray_style() == "unified",
        None => true,
    }
}

/// 托盘弹窗页面（`http://127.0.0.1:<port>/tray`）。
///
/// 移植自 Electron `getTrayHtml()`：HTML / CSS 原样保留，仅把 `window.trayAPI` 桥接
/// 替换为 `window.__TAURI__`（event.listen + core.invoke('ipc_call')）。
pub const TRAY_HTML: &str = r####"<!doctype html>
<html>
<head>
  <meta charset="UTF-8" />
  <style>
    /* 深色为默认，body.light 切换为浅色，跟随 app 主题 */
    :root {
      --tray-menu-bg: linear-gradient(180deg, rgba(38, 38, 42, .94), rgba(18, 18, 20, .96)), rgba(24, 24, 26, .96);
      --tray-menu-border: rgba(255, 255, 255, .12);
      --tray-menu-shadow: 0 28px 80px rgba(0, 0, 0, .44), inset 0 1px rgba(255, 255, 255, .12);
      --tray-text: #f7f7f8;
      --tray-now-bg: rgba(255, 255, 255, .075);
      --tray-now-border: rgba(255, 255, 255, .08);
      --tray-cover-fallback: rgba(255, 255, 255, .62);
      --tray-meta-sub: rgba(255, 255, 255, .48);
      --tray-status: rgba(255, 255, 255, .44);
      --tray-btn-bg: rgba(255, 255, 255, .1);
      --tray-btn-bg-hover: rgba(255, 255, 255, .16);
      --tray-btn-text: #fff;
      --tray-actions-border: rgba(255, 255, 255, .1);
      --tray-row-text: rgba(255, 255, 255, .82);
      --tray-row-hover: rgba(255, 255, 255, .1);
      --tray-count: rgba(255, 255, 255, .38);
    }
    body.light {
      --tray-menu-bg: linear-gradient(180deg, rgba(252, 252, 253, .95), rgba(244, 245, 248, .97)), rgba(255, 255, 255, .96);
      --tray-menu-border: rgba(24, 25, 28, .1);
      --tray-menu-shadow: 0 28px 80px rgba(24, 25, 28, .18), inset 0 1px rgba(255, 255, 255, .9);
      --tray-text: #18191C;
      --tray-now-bg: rgba(24, 25, 28, .04);
      --tray-now-border: rgba(24, 25, 28, .07);
      --tray-cover-fallback: rgba(24, 25, 28, .5);
      --tray-meta-sub: rgba(24, 25, 28, .5);
      --tray-status: rgba(24, 25, 28, .5);
      --tray-btn-bg: rgba(24, 25, 28, .06);
      --tray-btn-bg-hover: rgba(24, 25, 28, .1);
      --tray-btn-text: #18191C;
      --tray-actions-border: rgba(24, 25, 28, .08);
      --tray-row-text: rgba(24, 25, 28, .82);
      --tray-row-hover: rgba(24, 25, 28, .06);
      --tray-count: rgba(24, 25, 28, .4);
    }
    * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
    html { background: transparent; }
    body {
      width: 330px;
      height: 342px;
      margin: 0;
      overflow: hidden;
      color: var(--tray-text);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
      /* v1.5.2：即使 Linux 透明窗口合成失败，也不至于白底白字（深色底 + 圆角兜底） */
      background: var(--tray-menu-bg);
      border-radius: 22px;
    }
    .menu {
      width: 100%;
      height: 100%;
      padding: 14px;
      border-radius: 22px;
      background: var(--tray-menu-bg);
      border: 1px solid var(--tray-menu-border);
      box-shadow: var(--tray-menu-shadow);
    }
    .now {
      display: flex;
      gap: 12px;
      align-items: center;
      min-height: 76px;
      padding: 10px;
      border-radius: 16px;
      background: var(--tray-now-bg);
      border: 1px solid var(--tray-now-border);
    }
    .cover {
      width: 56px;
      height: 56px;
      display: grid;
      place-items: center;
      overflow: hidden;
      flex: 0 0 auto;
      border-radius: 12px;
      background: linear-gradient(135deg, rgba(255,55,95,.42), rgba(255,255,255,.08));
      box-shadow: 0 12px 30px rgba(0,0,0,.22);
    }
    .cover img { width: 100%; height: 100%; object-fit: cover; display: none; }
    .cover span { color: var(--tray-cover-fallback); font-size: 22px; }
    .meta { min-width: 0; flex: 1; }
    .meta strong, .meta small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .meta strong { font-size: 14px; line-height: 1.2; font-weight: 760; }
    .meta small { margin-top: 5px; color: var(--tray-meta-sub); font-size: 12px; font-weight: 560; }
    .status {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin: 12px 2px 10px;
      color: var(--tray-status);
      font-size: 11px;
      font-weight: 680;
    }
    .dot {
      width: 7px; height: 7px; border-radius: 50%;
      background: #8e8e93;
      box-shadow: 0 0 0 transparent;
    }
    .status.is-playing .dot {
      background: #30d158;
      box-shadow: 0 0 14px rgba(48,209,88,.65);
    }
    .controls {
      display: grid;
      grid-template-columns: 1fr 1.25fr 1fr;
      gap: 10px;
      padding: 0 4px 12px;
    }
    button {
      height: 42px;
      border: 0;
      border-radius: 999px;
      color: var(--tray-btn-text);
      background: var(--tray-btn-bg);
      cursor: pointer;
      font: 780 13px/1 system-ui, sans-serif;
      /* v1.5.2：WebKitGTK 下按钮默认外观会盖掉自绘背景/文字 */
      -webkit-appearance: none;
      appearance: none;
      transition: transform .16s ease, background .16s ease, opacity .16s ease;
    }
    button:hover { background: var(--tray-btn-bg-hover); transform: translateY(-1px); }
    button:active { transform: scale(.96); }
    button:disabled { opacity: .42; cursor: default; transform: none; }
    .play {
      background: #ff375f;
      color: #fff;
      box-shadow: 0 14px 30px rgba(255,55,95,.26);
      font-size: 16px;
    }
    .play:hover { background: #ff375f; }
    .actions {
      display: grid;
      gap: 8px;
      border-top: 1px solid var(--tray-actions-border);
      padding-top: 12px;
    }
    .row {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 13px;
      text-align: left;
      border-radius: 12px;
      background: transparent;
      color: var(--tray-row-text);
    }
    .row:hover { background: var(--tray-row-hover); }
    .row.danger { color: #ff6961; }
    .row.is-active { color: #ff375f; font-weight: 800; }
    .count { color: var(--tray-count); font-size: 12px; }
  </style>
</head>
<body>
  <div class="menu">
    <div class="now">
      <div class="cover"><img id="cover" /><span id="fallback">♪</span></div>
      <div class="meta">
        <strong id="title">未在播放</strong>
        <small id="artist">搜索并播放音乐</small>
      </div>
    </div>
    <div id="status" class="status"><span class="dot"></span><span id="statusText">空闲</span></div>
    <div class="controls">
      <button id="prev" title="上一首">⏮</button>
      <button id="play" class="play" title="播放/暂停">▶</button>
      <button id="next" title="下一首">⏭</button>
    </div>
    <div class="actions">
      <button class="row" id="show"><span>显示 BiliMusic</span><span class="count" id="queue">0 首</span></button>
      <button class="row" id="lyric"><span id="lyricLabel">打开桌面歌词</span><span class="count" id="lyricState">已关闭</span></button>
      <!-- v1.4.19-pre3：锁定穿透后如果光标轮询失效，这是最后的出口 -->
      <button class="row" id="unlock" style="display:none"><span>解锁桌面歌词</span><span class="count">已锁定</span></button>
      <button class="row danger" id="quit"><span>退出应用</span><span>⌘Q</span></button>
    </div>
  </div>
  <script>
    /* ===== Tauri 桥：替代 Electron tray-preload 的 window.trayAPI ===== */
    const TAURI = window.__TAURI__ || {}
    const _invoke = (TAURI.core && TAURI.core.invoke) || (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)
    const _listen = (TAURI.event && TAURI.event.listen) || (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.event && window.__TAURI_INTERNALS__.event.listen)
    function tauriCall(channel, args) {
      if (!_invoke) return Promise.reject(new Error('Tauri IPC 不可用'))
      return _invoke('ipc_call', { channel: channel, args: args || [] })
    }
    function onState(cb) {
      if (!_listen) return
      try {
        _listen('tray:state', function (e) { try { cb(e && e.payload) } catch (err) {} }).catch(function () {})
      } catch (e) {}
    }
    function getState() {
      try { return tauriCall('tray:get-state', []).catch(function () { return null }) } catch (e) { return Promise.resolve(null) }
    }
    function sendCommand(cmd) { try { tauriCall('tray:command', [cmd]).catch(function () {}) } catch (e) {} }
    document.addEventListener('contextmenu', function (e) { e.preventDefault() })

    const $ = (id) => document.getElementById(id)
    let state = { hasTrack: false, title: '未在播放', artist: '搜索并播放音乐', coverUrl: '', isPlaying: false, queueLength: 0, theme: 'dark', lyricVisible: false, lyricLocked: false }
    function render(next) {
      if (next) state = next
      document.body.classList.toggle('light', (state.theme || 'dark') === 'light')
      $('title').textContent = state.title || '未在播放'
      $('artist').textContent = state.artist || '搜索并播放音乐'
      $('status').className = 'status' + (state.isPlaying ? ' is-playing' : '')
      $('statusText').textContent = state.hasTrack ? (state.isPlaying ? '正在播放' : '已暂停') : '空闲'
      $('play').textContent = state.isPlaying ? '⏸' : '▶'
      $('queue').textContent = (state.queueLength || 0) + ' 首'
      $('lyricLabel').textContent = state.lyricVisible ? '关闭桌面歌词' : '打开桌面歌词'
      // v1.4.19-pre3：锁定态才显示解锁入口
      const unlockBtn = $('unlock')
      if (unlockBtn) unlockBtn.style.display = state.lyricLocked ? 'flex' : 'none'
      $('lyricState').textContent = state.lyricVisible ? '显示中' : '已关闭'
      $('lyric').classList.toggle('is-active', Boolean(state.lyricVisible))
      $('prev').disabled = $('play').disabled = $('next').disabled = !state.hasTrack
      if (state.coverUrl) {
        $('cover').src = state.coverUrl
        $('cover').style.display = 'block'
        $('fallback').style.display = 'none'
      } else {
        $('cover').removeAttribute('src')
        $('cover').style.display = 'none'
        $('fallback').style.display = 'block'
      }
    }
    onState((next) => render(next))
    getState().then(function (s) { if (s) render(s) })
    $('prev').onclick = () => sendCommand('prev')
    $('play').onclick = () => sendCommand('toggle-play')
    $('next').onclick = () => sendCommand('next')
    $('show').onclick = () => sendCommand('show-window')
    $('lyric').onclick = () => sendCommand('toggle-lyric')
    // v1.4.19-pre3：锁定穿透的托盘出口
    $('unlock').onclick = () => sendCommand('unlock-lyric')
    $('quit').onclick = () => sendCommand('quit')
  </script>
</body>
</html>
"####;
