//! 桌面歌词窗 + 托盘状态/命令通道（参考 electron/miniWindows.ts、lyricWindowState.ts、main.ts 托盘部分）
//!
//! 通道一览：
//! - 主窗口 → 主进程（ipc_call）：`mini:state` [state]、`mini:progress` [progress, duration]、
//!   `mini:toggle-lyric`、`mini:show-lyric`、`mini:hide-lyric`、`mini:get-lyric-visible`、
//!   `mini:set-now-playing` [open]、`tray:player-state` [state]、`tray:command` [command]、`tray:get-state`
//! - 主进程 → 主窗口（事件）：`mini:lyric-visible` {visible,intent,suppressed,locked}、`mini:open-now-playing`、
//!   `tray:player-command`（'toggle-play' | 'next' | 'prev' | 'stop' …）、`mini:player-command`（MiniCommand 对象）
//! - 桌面歌词窗 → 主进程（ipc_call）：`mini:command` [cmd]、`mini:ready`、`mini:state`（无参 = 读取当前完整状态）
//! - 主进程 → 歌词窗（事件）：`mini:state`（完整 MiniPlayerState）、`mini:visibility` {show}、
//!   `mini:lock` {locked}、`mini:lock-hover` {hovering}、`mini:layer` {layer}
//!
//! 歌词窗的窗口控制（拖动 / Ctrl+滚轮缩放 / 锁定穿透 / 置顶层级 / 位置记忆与边缘吸附）全部在 Rust 侧完成，
//! 页面 JS 只使用 `window.__TAURI__.event.listen` 与 `window.__TAURI__.core.invoke('ipc_call', ...)`。
//!
//! 供 commands.rs / lib.rs 接线：
//! - `commands::toggle_lyric(app)` → `crate::mini::toggle_lyric(app)`
//! - `commands::unlock_lyric(app)` → `crate::mini::unlock_lyric(app)`
//! - 主窗口 `WindowEvent::Focused(f)` / `Resized` / `CloseRequested` 等 → `crate::mini::on_main_window_activity(app, focused)`
//! - 退出清理（可选）→ `crate::mini::destroy_lyric_window(app)`

use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{
    AppHandle, Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

use crate::state::{Core, MiniState};

const DEFAULT_W: f64 = 660.0;
const DEFAULT_H: f64 = 196.0;
const BOTTOM_GAP: f64 = 60.0;
const HIDE_ANIM_MS: u64 = 220;
const HOVER_POLL_MS: u64 = 160;
const HOVER_FAIL_UNLOCK: u32 = 10;
const MOVE_SETTLE_MS: u64 = 260;
const SNAP_THRESHOLD: f64 = 18.0;
const STATE_FILE: &str = "lyric-window-state.json";

// ===== 进程内运行时状态（意图 / 置顶层级 / 淡出 / 穿透热区 / 托盘） =====

struct Rt {
    /// 用户是否想显示桌面歌词（按钮切换的是它；本次运行内持久）
    intent: bool,
    /// 置顶层级：always | normal
    layer: String,
    /// 淡出计时窗口内视为已隐藏（与 Electron lyricHiding 对齐）
    hiding: bool,
    /// 逻辑可见性：show()/hide() 是异步派发到事件循环的，不能立刻用 is_visible() 判断
    shown: bool,
    hide_gen: u64,
    hovering: bool,
    hover_fail: u32,
    move_gen: u64,
    hover_started: bool,
    /// TrayPlayerState（lyricVisible / lyricLocked 由主进程维护）
    tray: Value,
}

impl Rt {
    fn new() -> Self {
        Rt {
            intent: false,
            layer: "always".to_string(),
            hiding: false,
            shown: false,
            hide_gen: 0,
            hovering: false,
            hover_fail: 0,
            move_gen: 0,
            hover_started: false,
            tray: default_tray_state(),
        }
    }
}

static RT: OnceLock<Mutex<Rt>> = OnceLock::new();

fn rt() -> &'static Mutex<Rt> {
    RT.get_or_init(|| Mutex::new(Rt::new()))
}

fn lock_rt() -> MutexGuard<'static, Rt> {
    rt().lock().unwrap_or_else(|e| e.into_inner())
}

fn rt_get() -> Rt {
    let g = lock_rt();
    Rt {
        intent: g.intent,
        layer: g.layer.clone(),
        hiding: g.hiding,
        shown: g.shown,
        hide_gen: g.hide_gen,
        hovering: g.hovering,
        hover_fail: g.hover_fail,
        move_gen: g.move_gen,
        hover_started: g.hover_started,
        tray: g.tray.clone(),
    }
}

fn rt_update<R>(f: impl FnOnce(&mut Rt) -> R) -> R {
    let mut g = lock_rt();
    f(&mut g)
}

fn lock_mini(core: &Core) -> MutexGuard<'_, MiniState> {
    core.mini.lock().unwrap_or_else(|e| e.into_inner())
}

fn core_of(app: &AppHandle) -> Core {
    app.state::<Core>().inner().clone()
}

// ===== 默认状态 =====

fn default_tray_state() -> Value {
    json!({
        "hasTrack": false,
        "title": "未在播放",
        "artist": "搜索并播放音乐",
        "coverUrl": "",
        "isPlaying": false,
        "queueLength": 0,
        "theme": "dark",
        "lyricVisible": false,
        "lyricLocked": false
    })
}

fn default_mini_state() -> Value {
    json!({
        "hasTrack": false,
        "title": "",
        "artist": "",
        "coverUrl": "",
        "isPlaying": false,
        "volume": 80,
        "isMuted": false,
        "progress": 0,
        "duration": 0,
        "lyricLines": [],
        "synced": false,
        "theme": "dark",
        "lyricTextColor": "#ffffff",
        "lyricControlColor": "#ff375f",
        "lyricFontSize": 30,
        "lyricFontWeight": 820,
        "lyricFontFamily": "system-ui",
        "lyricBgOpacity": 52,
        "lyricLineMode": "auto",
        "repeatMode": "none",
        "fontList": [],
        "autoTextColor": false,
        "autoControlColor": false,
        "autoLyricTextColor": "",
        "autoLyricControlColor": "",
        "noLyric": false,
        "lyricTrackId": "",
        "lyricLoading": false
    })
}

fn fnum(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite())
}

/// 按 Electron `mini:state` 处理器的口径归一化入站状态（缺省/非法值回落到上一次的值）。
fn norm_mini(prev: &Value, s: &Value) -> Value {
    let g = |k: &str| s.get(k);
    let prev_str = |k: &str, def: &str| -> String {
        prev.get(k)
            .and_then(|v| v.as_str())
            .map(|x| x.to_string())
            .unwrap_or_else(|| def.to_string())
    };
    let nonempty = |k: &str, def: String| -> String {
        g(k).and_then(|v| v.as_str())
            .filter(|x| !x.is_empty())
            .map(|x| x.to_string())
            .unwrap_or(def)
    };
    let num_or = |k: &str, def: f64| -> f64 { g(k).and_then(fnum).unwrap_or(def) };
    let bool_or = |k: &str| -> bool { g(k).and_then(|v| v.as_bool()).unwrap_or(false) };

    let line_mode = match g("lyricLineMode").and_then(|v| v.as_str()) {
        Some("oneline") => "oneline",
        Some("wrap") => "wrap",
        Some("auto") => "auto",
        _ => prev
            .get("lyricLineMode")
            .and_then(|v| v.as_str())
            .unwrap_or("auto"),
    };
    let repeat = match g("repeatMode").and_then(|v| v.as_str()) {
        Some("none") => "none",
        Some("all") => "all",
        Some("one") => "one",
        Some("shuffle") => "shuffle",
        _ => prev.get("repeatMode").and_then(|v| v.as_str()).unwrap_or("none"),
    };

    json!({
        "hasTrack": bool_or("hasTrack"),
        "title": g("title").and_then(|v| v.as_str()).unwrap_or(""),
        "artist": g("artist").and_then(|v| v.as_str()).unwrap_or(""),
        "coverUrl": g("coverUrl").and_then(|v| v.as_str()).unwrap_or(""),
        "isPlaying": bool_or("isPlaying"),
        "volume": num_or("volume", prev.get("volume").and_then(fnum).unwrap_or(80.0)),
        "isMuted": bool_or("isMuted"),
        "progress": num_or("progress", 0.0),
        "duration": num_or("duration", 0.0),
        "lyricLines": g("lyricLines").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
        "synced": bool_or("synced"),
        "theme": if g("theme").and_then(|v| v.as_str()) == Some("light") { "light" } else { "dark" },
        "lyricTextColor": nonempty("lyricTextColor", prev_str("lyricTextColor", "#ffffff")),
        "lyricControlColor": nonempty("lyricControlColor", prev_str("lyricControlColor", "#ff375f")),
        "lyricFontSize": num_or("lyricFontSize", prev.get("lyricFontSize").and_then(fnum).unwrap_or(30.0)),
        "lyricFontWeight": num_or("lyricFontWeight", prev.get("lyricFontWeight").and_then(fnum).unwrap_or(820.0)),
        "lyricFontFamily": nonempty("lyricFontFamily", prev_str("lyricFontFamily", "system-ui")),
        "lyricBgOpacity": num_or("lyricBgOpacity", prev.get("lyricBgOpacity").and_then(fnum).unwrap_or(52.0)),
        "lyricLineMode": line_mode,
        "repeatMode": repeat,
        "fontList": prev.get("fontList").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
        "autoTextColor": bool_or("autoTextColor"),
        "autoControlColor": bool_or("autoControlColor"),
        "autoLyricTextColor": g("autoLyricTextColor").and_then(|v| v.as_str()).map(|x| x.to_string()).unwrap_or_else(|| prev_str("autoLyricTextColor", "")),
        "autoLyricControlColor": g("autoLyricControlColor").and_then(|v| v.as_str()).map(|x| x.to_string()).unwrap_or_else(|| prev_str("autoLyricControlColor", "")),
        "noLyric": bool_or("noLyric"),
        "lyricTrackId": g("lyricTrackId").and_then(|v| v.as_str()).unwrap_or(""),
        "lyricLoading": bool_or("lyricLoading")
    })
}

fn mini_state_of(core: &Core) -> Value {
    let mut m = lock_mini(core);
    if !m.state.is_object() {
        m.state = default_mini_state();
    }
    m.state.clone()
}

fn broadcast_state(app: &AppHandle, payload: Value) {
    if app.get_webview_window("mini").is_some() {
        let _ = app.emit("mini:state", payload);
    }
}

fn update_mini_state(app: &AppHandle, core: &Core, incoming: &Value) {
    let mut m = lock_mini(core);
    if !m.state.is_object() {
        m.state = default_mini_state();
    }
    let next = norm_mini(&m.state, incoming);
    if let Some(p) = next.get("progress").and_then(fnum) {
        m.progress = p;
    }
    if let Some(d) = next.get("duration").and_then(fnum) {
        m.duration = d;
    }
    m.state = next;
    let payload = m.state.clone();
    drop(m);
    broadcast_state(app, payload);
}

// ===== 窗口位置 / 尺寸 / 多屏状态（lyricWindowState.ts 的 Tauri 版） =====

fn state_file(core: &Core) -> PathBuf {
    core.data_dir.join(STATE_FILE)
}

fn normalize_ws(mut v: Value) -> Value {
    if !v.get("displays").map(|d| d.is_object()).unwrap_or(false) {
        v["displays"] = json!({});
    }
    if !v.get("last").map(|d| d.is_string()).unwrap_or(false) {
        v["last"] = json!("");
    }
    if !matches!(v.get("layer").and_then(|d| d.as_str()), Some("always") | Some("normal")) {
        v["layer"] = json!("always");
    }
    v
}

fn load_ws(core: &Core) -> Value {
    if let Ok(s) = std::fs::read_to_string(state_file(core)) {
        if let Ok(v) = serde_json::from_str::<Value>(&s) {
            if v.is_object() && (v.get("displays").is_some() || v.get("last").is_some() || v.get("layer").is_some()) {
                return normalize_ws(v);
            }
        }
    }
    // 迁移 Electron 旧文件 lyric-window.json（扁平 map：displayId → entry）
    if let Ok(s) = std::fs::read_to_string(core.data_dir.join("lyric-window.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&s) {
            if let Some(obj) = v.as_object() {
                let mut displays = serde_json::Map::new();
                let mut layer = "always".to_string();
                for (k, e) in obj {
                    if e.is_object() {
                        if let Some(l) = e.get("layer").and_then(|x| x.as_str()) {
                            layer = l.to_string();
                        }
                        displays.insert(k.clone(), e.clone());
                    }
                }
                return json!({ "last": "", "layer": layer, "displays": displays });
            }
        }
    }
    json!({ "last": "", "layer": "always", "displays": {} })
}

fn update_ws(core: &Core, f: impl FnOnce(&mut Value)) {
    let mut ws = load_ws(core);
    f(&mut ws);
    let _ = std::fs::create_dir_all(&core.data_dir);
    if let Ok(s) = serde_json::to_string_pretty(&ws) {
        let _ = std::fs::write(state_file(core), s);
    }
}

fn monitor_id(m: &Monitor, idx: usize) -> String {
    m.name().cloned().unwrap_or_else(|| format!("display-{}", idx))
}

/// 工作区矩形（物理像素）：优先 work_area，拿不到就退回整块屏。
fn wa_of(m: &Monitor) -> (i32, i32, i32, i32) {
    let wa = m.work_area();
    let mut x = wa.position.x;
    let mut y = wa.position.y;
    let mut w = wa.size.width as i32;
    let mut h = wa.size.height as i32;
    if w <= 0 || h <= 0 {
        x = m.position().x;
        y = m.position().y;
        w = m.size().width as i32;
        h = m.size().height as i32;
    }
    (x, y, w, h)
}

fn is_visible_on(x: i32, y: i32, w: i32, h: i32, ax: i32, ay: i32, aw: i32, ah: i32) -> bool {
    let ox = (x + w).min(ax + aw) - x.max(ax);
    let oy = (y + h).min(ay + ah) - y.max(ay);
    ox >= 40 && oy >= 20
}

/// 边缘吸附：只吸左右两侧与上下缘，吸附后仍确保完全落在工作区内。
fn snap_rect(x: i32, y: i32, w: i32, h: i32, monitors: &[Monitor], threshold: f64) -> (i32, i32) {
    let cx = x as f64 + w as f64 / 2.0;
    let cy = y as f64 + h as f64 / 2.0;
    let mut target: Option<(i32, i32, i32, i32)> = None;
    for m in monitors {
        let (ax, ay, aw, ah) = wa_of(m);
        if cx >= ax as f64 && cx <= (ax + aw) as f64 && cy >= ay as f64 && cy <= (ay + ah) as f64 {
            target = Some((ax, ay, aw, ah));
            break;
        }
    }
    let (ax, ay, aw, ah) = target.unwrap_or_else(|| monitors.first().map(wa_of).unwrap_or((0, 0, 1920, 1080)));
    let mut nx = x;
    let mut ny = y;
    if ((x - ax) as f64).abs() <= threshold {
        nx = ax;
    } else if ((x + w - (ax + aw)) as f64).abs() <= threshold {
        nx = ax + aw - w;
    }
    if ((y - ay) as f64).abs() <= threshold {
        ny = ay;
    } else if ((y + h - (ay + ah)) as f64).abs() <= threshold {
        ny = ay + ah - h;
    }
    nx = nx.max(ax).min(ax + aw - w);
    ny = ny.max(ay).min(ay + ah - h);
    (nx, ny)
}

struct ResolvedBounds {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    layer: String,
}

fn resolve_bounds(app: &AppHandle, core: &Core) -> ResolvedBounds {
    let monitors = app.available_monitors().unwrap_or_default();
    let ws = load_ws(core);
    let layer_global = ws.get("layer").and_then(|v| v.as_str()).unwrap_or("always").to_string();
    if monitors.is_empty() {
        return ResolvedBounds { x: 120, y: 120, w: DEFAULT_W as u32, h: DEFAULT_H as u32, layer: layer_global };
    }
    let primary_id = app.primary_monitor().ok().flatten().map(|m| monitor_id(&m, 0));
    let last = ws.get("last").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let ids: Vec<String> = monitors.iter().enumerate().map(|(i, m)| monitor_id(m, i)).collect();
    let target_idx = ids
        .iter()
        .position(|id| *id == last)
        .or_else(|| primary_id.as_ref().and_then(|pid| ids.iter().position(|id| id == pid)))
        .unwrap_or(0);
    let (wx, wy, ww, wh) = wa_of(&monitors[target_idx]);
    let tid = ids[target_idx].clone();
    let saved = ws.get("displays").and_then(|d| d.get(&tid)).filter(|v| v.is_object());
    let saved_layer = saved
        .and_then(|s| s.get("layer"))
        .and_then(|v| v.as_str())
        .unwrap_or(layer_global.as_str())
        .to_string();
    let saved_w = saved
        .and_then(|s| s.get("width"))
        .and_then(|v| v.as_f64())
        .map(|n| n.round() as i32)
        .filter(|n| *n >= 160)
        .unwrap_or(DEFAULT_W as i32);
    let saved_h = saved
        .and_then(|s| s.get("height"))
        .and_then(|v| v.as_f64())
        .map(|n| n.round() as i32)
        .filter(|n| *n >= 60)
        .unwrap_or(DEFAULT_H as i32);
    if let Some(s) = saved {
        let x = s.get("x").and_then(|v| v.as_f64()).map(|n| n.round() as i32).unwrap_or(-99999);
        let y = s.get("y").and_then(|v| v.as_f64()).map(|n| n.round() as i32).unwrap_or(-99999);
        if is_visible_on(x, y, saved_w, saved_h, wx, wy, ww, wh) {
            return ResolvedBounds { x, y, w: saved_w as u32, h: saved_h as u32, layer: saved_layer };
        }
    }
    let w = saved_w.min(ww).max(160);
    let h = saved_h.min(wh).max(60);
    let x = wx + ((ww - w) / 2).max(0);
    let y = wy + (wh - h - BOTTOM_GAP as i32).max(0);
    ResolvedBounds { x, y, w: w as u32, h: h as u32, layer: saved_layer }
}

fn apply_saved_bounds(app: &AppHandle, core: &Core, win: &WebviewWindow) {
    let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) else { return };
    let monitors = app.available_monitors().unwrap_or_default();
    let visible = monitors.iter().any(|m| {
        let (ax, ay, aw, ah) = wa_of(m);
        is_visible_on(pos.x, pos.y, size.width as i32, size.height as i32, ax, ay, aw, ah)
    });
    if visible {
        return;
    }
    let r = resolve_bounds(app, core);
    let _ = win.set_size(PhysicalSize::new(r.w, r.h));
    let _ = win.set_position(PhysicalPosition::new(r.x, r.y));
}

fn remember_bounds(app: &AppHandle, core: &Core, x: i32, y: i32, w: u32, h: u32) {
    let monitors = app.available_monitors().unwrap_or_default();
    let mut best: Option<(usize, i64)> = None;
    for (i, m) in monitors.iter().enumerate() {
        let (ax, ay, aw, ah) = wa_of(m);
        let ox = (x + w as i32).min(ax + aw) - x.max(ax);
        let oy = (y + h as i32).min(ay + ah) - y.max(ay);
        let area = (ox.max(0) as i64) * (oy.max(0) as i64);
        if area > best.map(|b| b.1).unwrap_or(0) {
            best = Some((i, area));
        }
    }
    let idx = best.map(|b| b.0).unwrap_or(0);
    let id = monitors
        .get(idx)
        .map(|m| monitor_id(m, idx))
        .unwrap_or_else(|| "primary".to_string());
    let layer = rt_get().layer;
    update_ws(core, |ws| {
        if !ws.get("displays").map(|d| d.is_object()).unwrap_or(false) {
            ws["displays"] = json!({});
        }
        let entry = json!({
            "x": x, "y": y, "width": w, "height": h,
            "displayId": id.clone(), "layer": layer.clone()
        });
        if let Some(d) = ws.get_mut("displays").and_then(|v| v.as_object_mut()) {
            d.insert(id.clone(), entry);
        }
        ws["last"] = json!(id);
        ws["layer"] = json!(layer);
    });
}

// ===== 可见性状态机 =====

fn is_main_window_active(app: &AppHandle) -> bool {
    match app.get_webview_window("main") {
        Some(w) => {
            w.is_visible().unwrap_or(false)
                && !w.is_minimized().unwrap_or(false)
                && w.is_focused().unwrap_or(false)
        }
        None => false,
    }
}

fn is_suppressed(app: &AppHandle, core: &Core) -> bool {
    let open = lock_mini(core).now_playing_open;
    open && is_main_window_active(app)
}

fn is_lyric_visible_impl(app: &AppHandle) -> bool {
    let r = rt_get();
    if r.hiding || !r.shown {
        return false;
    }
    app.get_webview_window("mini").is_some()
}

fn visibility_payload(app: &AppHandle, core: &Core) -> Value {
    let r = rt_get();
    let locked = lock_mini(core).locked;
    json!({
        "visible": is_lyric_visible_impl(app),
        "intent": r.intent,
        "suppressed": is_suppressed(app, core),
        "locked": locked
    })
}

fn sync_tray_and_notify(app: &AppHandle, core: &Core) {
    let (visible, locked) = {
        let mut m = lock_mini(core);
        let v = is_lyric_visible_impl(app);
        m.visible = v;
        (v, m.locked)
    };
    let changed = rt_update(|s| {
        let same = s.tray.get("lyricVisible").and_then(|v| v.as_bool()) == Some(visible)
            && s.tray.get("lyricLocked").and_then(|v| v.as_bool()) == Some(locked);
        if same {
            None
        } else {
            s.tray["lyricVisible"] = json!(visible);
            s.tray["lyricLocked"] = json!(locked);
            Some(s.tray.clone())
        }
    });
    if let Some(t) = changed {
        let _ = app.emit("tray:state", t);
    }
    let intent = rt_get().intent;
    let suppressed = is_suppressed(app, core);
    let _ = app.emit(
        "mini:lyric-visible",
        json!({ "visible": visible, "intent": intent, "suppressed": suppressed, "locked": locked }),
    );
}

fn apply_click_through(app: &AppHandle, core: &Core) {
    let locked = lock_mini(core).locked;
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.set_ignore_cursor_events(locked);
    }
    let _ = app.emit("mini:lock", json!({ "locked": locked }));
    sync_tray_and_notify(app, core);
}

fn apply_layer(app: &AppHandle) {
    let layer = rt_get().layer;
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.set_always_on_top(layer == "always");
    }
    let _ = app.emit("mini:layer", json!({ "layer": layer }));
}

fn push_all_to_mini(app: &AppHandle, core: &Core) {
    if app.get_webview_window("mini").is_none() {
        return;
    }
    let state = mini_state_of(core);
    let _ = app.emit("mini:state", state);
    let visible = is_lyric_visible_impl(app);
    let _ = app.emit("mini:visibility", json!({ "show": visible }));
    let locked = lock_mini(core).locked;
    let _ = app.emit("mini:lock", json!({ "locked": locked }));
    let r = rt_get();
    let _ = app.emit("mini:lock-hover", json!({ "hovering": r.hovering }));
    let _ = app.emit("mini:layer", json!({ "layer": r.layer }));
}

fn show_lyric_window_impl(app: &AppHandle, core: &Core) {
    let Some(win) = ensure_lyric_window(app, core) else { return };
    rt_update(|s| {
        s.hiding = false;
        s.hide_gen = s.hide_gen.wrapping_add(1);
    });
    let layer = rt_get().layer;
    let _ = win.set_always_on_top(layer == "always");
    apply_saved_bounds(app, core, &win);
    let shown_ok = win.show().is_ok();
    rt_update(|s| s.shown = shown_ok);
    let _ = app.emit("mini:visibility", json!({ "show": true }));
    let state = mini_state_of(core);
    let _ = app.emit("mini:state", state);
    let locked = lock_mini(core).locked;
    let _ = app.emit("mini:lock", json!({ "locked": locked }));
    let _ = app.emit("mini:layer", json!({ "layer": layer }));
    sync_tray_and_notify(app, core);
}

fn hide_lyric_window_impl(app: &AppHandle, core: &Core) {
    if app.get_webview_window("mini").is_none() {
        sync_tray_and_notify(app, core);
        return;
    }
    let _ = app.emit("mini:visibility", json!({ "show": false }));
    let gen = rt_update(|s| {
        s.hiding = true;
        s.shown = false;
        s.hide_gen = s.hide_gen.wrapping_add(1);
        s.hide_gen
    });
    sync_tray_and_notify(app, core);
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(HIDE_ANIM_MS)).await;
        let still = {
            let s = lock_rt();
            s.hiding && s.hide_gen == gen
        };
        if still {
            if let Some(w) = app2.get_webview_window("mini") {
                let _ = w.hide();
            }
        }
    });
}

fn apply_lyric_visibility(app: &AppHandle, core: &Core) {
    let suppressed = is_suppressed(app, core);
    let intent = rt_get().intent;
    if intent && !suppressed {
        show_lyric_window_impl(app, core);
    } else {
        hide_lyric_window_impl(app, core);
    }
}

// ===== 歌词窗窗口事件（移动 / 缩放 / 关闭） =====

fn on_mini_settled(app: &AppHandle) {
    let Some(w) = app.get_webview_window("mini") else { return };
    let core = core_of(app);
    if core.quitting.load(Ordering::Relaxed) || rt_get().hiding {
        return;
    }
    let (Ok(pos), Ok(size)) = (w.outer_position(), w.outer_size()) else { return };
    let monitors = app.available_monitors().unwrap_or_default();
    let sf = w.scale_factor().unwrap_or(1.0);
    let threshold = SNAP_THRESHOLD * sf;
    let (nx, ny) = snap_rect(pos.x, pos.y, size.width as i32, size.height as i32, &monitors, threshold);
    if nx != pos.x || ny != pos.y {
        let _ = w.set_position(PhysicalPosition::new(nx, ny));
    }
    remember_bounds(app, &core, nx, ny, size.width, size.height);
}

// ===== 锁定穿透的逃生热区：光标轮询（160ms） =====

fn ensure_hover_watch(app: &AppHandle) {
    let already = rt_update(|s| {
        if s.hover_started {
            true
        } else {
            s.hover_started = true;
            false
        }
    });
    if already {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(HOVER_POLL_MS)).await;
            let core = core_of(&app);
            let locked = lock_mini(&core).locked;
            let Some(w) = app.get_webview_window("mini") else {
                rt_update(|s| s.hovering = false);
                continue;
            };
            let visible = w.is_visible().unwrap_or(false);
            if !locked || !visible {
                let was = rt_update(|s| {
                    let w0 = s.hovering;
                    s.hovering = false;
                    w0
                });
                if was && locked && visible {
                    let _ = w.set_ignore_cursor_events(true);
                    let _ = app.emit("mini:lock-hover", json!({ "hovering": false }));
                }
                continue;
            }
            let res: Result<bool, ()> = (|| {
                let cur = app.cursor_position().map_err(|_| ())?;
                let pos = w.outer_position().map_err(|_| ())?;
                let size = w.outer_size().map_err(|_| ())?;
                Ok(cur.x >= pos.x as f64
                    && cur.x <= (pos.x + size.width as i32) as f64
                    && cur.y >= pos.y as f64
                    && cur.y <= (pos.y + size.height as i32) as f64)
            })();
            match res {
                Ok(inside) => {
                    let changed = rt_update(|s| {
                        s.hover_fail = 0;
                        if s.hovering == inside {
                            false
                        } else {
                            s.hovering = inside;
                            true
                        }
                    });
                    if changed {
                        let _ = w.set_ignore_cursor_events(!inside);
                        let _ = app.emit("mini:lock-hover", json!({ "hovering": inside }));
                    }
                }
                Err(_) => {
                    let streak = rt_update(|s| {
                        s.hover_fail = s.hover_fail.saturating_add(1);
                        s.hover_fail
                    });
                    if streak >= HOVER_FAIL_UNLOCK {
                        rt_update(|s| {
                            s.hover_fail = 0;
                            s.hovering = false;
                        });
                        lock_mini(&core).locked = false;
                        let _ = w.set_ignore_cursor_events(false);
                        let _ = app.emit("mini:lock", json!({ "locked": false }));
                        sync_tray_and_notify(&app, &core);
                        eprintln!("[mini] 穿透轮询连续失败，已自动解锁以免锁死");
                    }
                }
            }
        }
    });
}

// ===== 歌词窗创建 =====

fn ensure_lyric_window(app: &AppHandle, core: &Core) -> Option<WebviewWindow> {
    if let Some(w) = app.get_webview_window("mini") {
        return Some(w);
    }
    let port = core.proxy_port.load(Ordering::Relaxed);
    if port == 0 {
        eprintln!("[mini] 本地代理端口尚未就绪，无法创建桌面歌词窗");
        return None;
    }
    let url = match core.proxy_page_url("/mini").parse() {
        Ok(u) => u,
        Err(e) => {
            eprintln!("[mini] 歌词窗 URL 解析失败: {e}");
            return None;
        }
    };
    let r = resolve_bounds(app, core);
    let always = r.layer == "always";
    rt_update(|s| {
        s.layer = if always { "always".to_string() } else { "normal".to_string() };
    });
    let builder = WebviewWindowBuilder::new(app, "mini", WebviewUrl::External(url))
        .title("桌面歌词")
        .inner_size(DEFAULT_W, DEFAULT_H)
        .min_inner_size(200.0, 80.0)
        .decorations(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .always_on_top(always)
        .skip_taskbar(true)
        .shadow(false)
        .resizable(false)
        .focused(false)
        .visible(false);
    let win = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            eprintln!("[mini] 创建桌面歌词窗失败: {e}");
            return None;
        }
    };
    let _ = win.set_size(PhysicalSize::new(r.w, r.h));
    let _ = win.set_position(PhysicalPosition::new(r.x, r.y));

    let app_ev = app.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            let gen = rt_update(|s| {
                s.move_gen = s.move_gen.wrapping_add(1);
                s.move_gen
            });
            let app2 = app_ev.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(MOVE_SETTLE_MS)).await;
                if rt_get().move_gen != gen {
                    return;
                }
                on_mini_settled(&app2);
            });
        }
        WindowEvent::CloseRequested { api, .. } => {
            let core = core_of(&app_ev);
            if core.quitting.load(Ordering::Relaxed) {
                return;
            }
            api.prevent_close();
            rt_update(|s| s.intent = false);
            apply_lyric_visibility(&app_ev, &core);
        }
        WindowEvent::Destroyed => {
            rt_update(|s| {
                s.hovering = false;
                s.shown = false;
            });
        }
        _ => {}
    });
    rt_update(|s| {
        s.hovering = false;
        s.move_gen = 0;
    });
    ensure_hover_watch(app);
    Some(win)
}

// ===== 歌词窗 → 主进程：MiniCommand =====

fn handle_mini_command(app: &AppHandle, core: &Core, cmd: Value) {
    let Some(ty) = cmd.get("type").and_then(|v| v.as_str()) else { return };
    match ty {
        // 播放控制复用 tray 通道（主窗口 PlayerContext 已监听）；mini 的 toggle → tray 的 toggle-play
        "toggle" => {
            let _ = app.emit("tray:player-command", json!("toggle-play"));
        }
        "next" | "prev" => {
            let _ = app.emit("tray:player-command", json!(ty));
        }
        "volume" | "seek" | "cycle-repeat-mode" | "update-lyric-appearance" | "toggle-mute" => {
            let _ = app.emit("mini:player-command", cmd);
        }
        "show-window" => {
            crate::show_main(app);
        }
        "show-player" => {
            crate::show_main(app);
            let _ = app.emit("mini:open-now-playing", Value::Null);
        }
        "show-lyric-window" => {
            rt_update(|s| s.intent = true);
            apply_lyric_visibility(app, core);
        }
        "close-lyric-window" => {
            rt_update(|s| s.intent = false);
            apply_lyric_visibility(app, core);
        }
        "toggle-lock" => {
            {
                let mut m = lock_mini(core);
                m.locked = !m.locked;
            }
            rt_update(|s| {
                s.hover_fail = 0;
                s.hovering = false;
            });
            apply_click_through(app, core);
        }
        "cycle-layer" => {
            let layer = rt_update(|s| {
                s.layer = if s.layer == "always" { "normal".to_string() } else { "always".to_string() };
                s.layer.clone()
            });
            update_ws(core, |ws| {
                ws["layer"] = json!(layer);
                if let Some(d) = ws.get_mut("displays").and_then(|v| v.as_object_mut()) {
                    for (_, e) in d.iter_mut() {
                        if e.is_object() {
                            e["layer"] = json!(layer);
                        }
                    }
                }
            });
            apply_layer(app);
        }
        "zoom" => {
            if let Some(w) = app.get_webview_window("mini") {
                let scale = cmd.get("scale").and_then(|v| v.as_f64()).unwrap_or(1.0).clamp(0.6, 1.8);
                let sf = w.scale_factor().unwrap_or(1.0);
                let width = (DEFAULT_W * scale * sf).round().max(200.0) as u32;
                let height = (width as f64 * DEFAULT_H / DEFAULT_W).round().max(80.0) as u32;
                let pos = w.outer_position().ok();
                let _ = w.set_size(PhysicalSize::new(width, height));
                if let Some(p) = pos {
                    remember_bounds(app, core, p.x, p.y, width, height);
                }
            }
        }
        // 歌词窗内的原生 input[type=color] 直接走外观回流；这里保留兼容（无操作）
        "pick-color" => {}
        // Tauri：替代 Electron 的 -webkit-app-region: drag
        "drag" => {
            if let Some(w) = app.get_webview_window("mini") {
                let _ = w.start_dragging();
            }
        }
        _ => {}
    }
}

// ===== 托盘 =====

fn update_tray_player_state(app: &AppHandle, core: &Core, incoming: &Value) {
    let visible = is_lyric_visible_impl(app);
    let locked = lock_mini(core).locked;
    let has_track = incoming.get("hasTrack").and_then(|v| v.as_bool()).unwrap_or(false);
    let title = incoming
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("未在播放")
        .to_string();
    let artist = incoming
        .get("artist")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("搜索并播放音乐")
        .to_string();
    let cover = incoming.get("coverUrl").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let is_playing = incoming.get("isPlaying").and_then(|v| v.as_bool()).unwrap_or(false);
    let queue_len = incoming.get("queueLength").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let theme = if incoming.get("theme").and_then(|v| v.as_str()) == Some("light") { "light" } else { "dark" };
    let s = json!({
        "hasTrack": has_track,
        "title": title,
        "artist": artist,
        "coverUrl": cover,
        "isPlaying": is_playing,
        "queueLength": queue_len,
        "theme": theme,
        "lyricVisible": visible,
        "lyricLocked": locked
    });
    if let Some(tray) = app.tray_by_id("main-tray") {
        let tip = if has_track {
            format!("{}: {}", if is_playing { "正在播放" } else { "已暂停" }, title)
        } else {
            "BiliMusic".to_string()
        };
        let _ = tray.set_tooltip(Some(tip));
    }
    rt_update(|r| r.tray = s.clone());
    let _ = app.emit("tray:state", s);
}

fn tray_state(app: &AppHandle, core: &Core) -> Value {
    let visible = is_lyric_visible_impl(app);
    let locked = lock_mini(core).locked;
    let mut t = rt_get().tray;
    t["lyricVisible"] = json!(visible);
    t["lyricLocked"] = json!(locked);
    t
}

fn handle_tray_command(app: &AppHandle, cmd: &str) {
    match cmd {
        "toggle-lyric" => {
            toggle_lyric(app);
            crate::tray_popup::hide_tray_popup(app);
        }
        "unlock-lyric" => {
            unlock_lyric(app);
            crate::tray_popup::hide_tray_popup(app);
        }
        "show-window" => {
            crate::show_main(app);
            crate::tray_popup::hide_tray_popup(app);
        }
        "quit" => {
            let core = core_of(app);
            core.quitting.store(true, Ordering::Relaxed);
            destroy_lyric_window(app);
            crate::tray_popup::hide_tray_popup(app);
            app.exit(0);
        }
        other => {
            // 其余（toggle-play / next / prev / stop …）转发给主窗口执行
            let _ = app.emit("tray:player-command", json!(other));
        }
    }
}

// ===== 供 commands.rs / lib.rs 接线的公开函数 =====

/// 切换桌面歌词（切换的是用户意图，是否立即显示由状态机决定）
pub fn toggle_lyric(app: &AppHandle) {
    let core = core_of(app);
    rt_update(|s| s.intent = !s.intent);
    apply_lyric_visibility(app, &core);
}

pub fn toggle_lyric_window(app: &AppHandle) {
    toggle_lyric(app);
}

/// 显式显示桌面歌词（同时置用户意图为 true）
pub fn show_lyric_window(app: &AppHandle) {
    let core = core_of(app);
    rt_update(|s| s.intent = true);
    apply_lyric_visibility(app, &core);
}

/// 显式隐藏桌面歌词（同时清用户意图）
pub fn hide_lyric_window(app: &AppHandle) {
    let core = core_of(app);
    rt_update(|s| s.intent = false);
    apply_lyric_visibility(app, &core);
}

pub fn is_lyric_visible(app: &AppHandle) -> bool {
    is_lyric_visible_impl(app)
}

pub fn is_lyric_locked(app: &AppHandle) -> bool {
    let core = core_of(app);
    let locked = lock_mini(&core).locked;
    locked
}

/// 强制解锁（穿透锁死的最后一道出口：托盘菜单 / 主窗口获得焦点时调用）
pub fn unlock_lyric(app: &AppHandle) {
    let core = core_of(app);
    let was_locked = lock_mini(&core).locked;
    if !was_locked {
        return;
    }
    lock_mini(&core).locked = false;
    rt_update(|s| {
        s.hover_fail = 0;
        s.hovering = false;
    });
    apply_click_through(app, &core);
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.set_always_on_top(rt_get().layer == "always");
        if w.show().is_ok() {
            rt_update(|s| {
                s.shown = true;
                s.hiding = false;
            });
        }
    }
    sync_tray_and_notify(app, &core);
}

/// 主窗口焦点 / 显隐 / 最小化 / 还原变化时调用；聚焦时顺带自动解锁（与 Electron 一致）
pub fn on_main_window_activity(app: &AppHandle, focused: bool) {
    if focused {
        let core = core_of(app);
        let locked = lock_mini(&core).locked;
        if locked {
            unlock_lyric(app);
        }
    }
    let core = core_of(app);
    apply_lyric_visibility(app, &core);
}

/// 退出清理：销毁桌面歌词窗（不经过淡出）
pub fn destroy_lyric_window(app: &AppHandle) {
    rt_update(|s| {
        s.hiding = false;
        s.shown = false;
        s.hide_gen = s.hide_gen.wrapping_add(1);
        s.hovering = false;
    });
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.destroy();
    }
}

/// 位置状态即时落盘（本模块每次移动落定即写盘，这里保留接口供退出时调用）
pub fn flush_lyric_window_state(_app: &AppHandle) {}

// ===== IPC 入口 =====

pub async fn handle(app: &AppHandle, core: &Core, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match channel {
        // 主窗口推完整状态；歌词窗无参调用 = 读取当前状态
        "mini:state" => {
            if let Some(incoming) = args.first().filter(|v| v.is_object()) {
                update_mini_state(app, core, incoming);
                Some(Ok(Value::Null))
            } else {
                Some(Ok(mini_state_of(core)))
            }
        }
        "mini:progress" => {
            let mut m = lock_mini(core);
            if !m.state.is_object() {
                m.state = default_mini_state();
            }
            if let Some(p) = args.first().and_then(fnum) {
                m.progress = p;
                m.state["progress"] = json!(p);
            }
            if let Some(d) = args.get(1).and_then(fnum) {
                m.duration = d;
                m.state["duration"] = json!(d);
            }
            let payload = m.state.clone();
            drop(m);
            broadcast_state(app, payload);
            Some(Ok(Value::Null))
        }
        "mini:toggle-lyric" => {
            toggle_lyric(app);
            Some(Ok(Value::Null))
        }
        "mini:show-lyric" => {
            show_lyric_window(app);
            Some(Ok(Value::Null))
        }
        "mini:hide-lyric" => {
            hide_lyric_window(app);
            Some(Ok(Value::Null))
        }
        "mini:get-lyric-visible" => Some(Ok(visibility_payload(app, core))),
        "mini:set-now-playing" => {
            let open = match args.first() {
                Some(Value::Bool(b)) => *b,
                Some(Value::String(s)) => s == "true" || s == "1",
                Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0) != 0.0,
                _ => false,
            };
            lock_mini(core).now_playing_open = open;
            apply_lyric_visibility(app, core);
            Some(Ok(Value::Null))
        }
        "mini:command" => {
            handle_mini_command(app, core, args.first().cloned().unwrap_or(Value::Null));
            Some(Ok(Value::Null))
        }
        "mini:ready" => {
            push_all_to_mini(app, core);
            Some(Ok(Value::Null))
        }
        "tray:player-state" => {
            let incoming = args.first().cloned().unwrap_or(Value::Null);
            update_tray_player_state(app, core, &incoming);
            Some(Ok(Value::Null))
        }
        "tray:command" => {
            let cmd = args.first().and_then(|v| v.as_str()).unwrap_or("").to_string();
            handle_tray_command(app, &cmd);
            Some(Ok(Value::Null))
        }
        "tray:get-state" => Some(Ok(tray_state(app, core))),
        _ => None,
    }
}

/// 桌面歌词窗页面（由本地服务器 http://127.0.0.1:<port>/mini 提供）。
/// 移植自 electron/miniWindows.ts `getLyricHtml()`：HTML/CSS 原样保留，`window.miniAPI` 桥接替换为
/// `window.__TAURI__`（event.listen + core.invoke('ipc_call')）。
pub const MINI_HTML: &str = r####"
<!doctype html>
<html>
<head>
<meta charset="UTF-8" />
<style>
  :root {
    color-scheme: dark;
    --lyric-color: #ffffff;
    --ctrl-color: #ff375f;
    /* v1.4.17：背景不透明度由 --bg-opacity（0–100）无级驱动，0 即全透明 */
    --bg-opacity: 52;
    --dock-rgb: 16, 16, 18;
    --dock-bg: rgba(var(--dock-rgb), calc(var(--bg-opacity) / 100));
    --dock-border: rgba(255, 255, 255, .10);
    --track-bg: rgba(255, 255, 255, .18);
    --chip-bg: rgba(255, 255, 255, .10);
    --chip-bg-hover: rgba(255, 255, 255, .22);
  }
  body.light {
    color-scheme: light;
    --dock-rgb: 252, 252, 254;
    --dock-bg: rgba(var(--dock-rgb), calc(var(--bg-opacity) / 100));
    --dock-border: rgba(0, 0, 0, .08);
    --track-bg: rgba(0, 0, 0, .14);
    --chip-bg: rgba(0, 0, 0, .07);
    --chip-bg-hover: rgba(0, 0, 0, .15);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: transparent; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", sans-serif; }
  /*
   * v1.4.17-pre4 修：背景原来只画在底部控制坞上，歌词区背后是全透明的，
   * 于是浅色桌面上歌词几乎只能靠 text-shadow 辨认。
   * 现在改为一层**覆盖整窗**的背景，由 --bg-opacity 统一驱动，
   * 歌词与控制坞共享同一块底——这才是「桌面歌词窗的背景透明度」。
   */
  .bg {
    position: absolute; inset: 0; z-index: 0;
    border-radius: 16px;
    background: rgba(var(--dock-rgb), calc(var(--bg-opacity) / 100));
    backdrop-filter: blur(18px) saturate(1.3);
    transition: background .22s ease;
    pointer-events: none;
    -webkit-app-region: drag;
  }
  .lyric, .dock { position: relative; z-index: 1; }
  .wrap { display: flex; flex-direction: column; height: 100%; padding: 4px 12px 8px; position: relative; -webkit-app-region: drag; opacity: 0; transform: translateY(10px); transition: opacity .2s ease, transform .2s ease; will-change: opacity, transform; }
  .wrap.shown { opacity: 1; transform: translateY(0); }
  .wrap button, .wrap input, #appearPanel { -webkit-app-region: no-drag; }
  /* 顶部两个独立圆钮：沿用「单一独立 class 定位 + no-drag」的既有可靠结构 */
  .close {
    position: absolute; top: 5px; right: 7px; z-index: 10;
    width: 22px; height: 22px; border-radius: 50%;
    border: none; background: var(--chip-bg); color: var(--lyric-color);
    cursor: pointer; display: grid; place-items: center;
    -webkit-app-region: no-drag; transition: background .18s, transform .12s; opacity: .62;
  }
  .close svg { width: 11px; height: 11px; }
  .close:hover { background: var(--chip-bg-hover); opacity: 1; }
  .close:active { transform: scale(.9); }
  .gear {
    position: absolute; top: 5px; right: 33px; z-index: 10;
    width: 22px; height: 22px; border-radius: 50%;
    border: none; background: var(--chip-bg); color: var(--lyric-color);
    cursor: pointer; display: grid; place-items: center;
    -webkit-app-region: no-drag; transition: background .18s, transform .12s; opacity: .62;
  }
  .gear svg { width: 12px; height: 12px; }
  .gear:hover { background: var(--chip-bg-hover); opacity: 1; }
  .gear:active { transform: scale(.9); }
  .gear.on { opacity: 1; background: color-mix(in srgb, var(--ctrl-color) 30%, transparent); color: var(--ctrl-color); }
  /*
   * v1.4.18-pre2（B）：锁定态视觉。
   *
   * 锁定后整窗穿透，只有光标靠近时才临时可点。这时候必须让用户
   * **看得出来**它是锁着的，否则会以为窗坏了（点不动、也关不掉）。
   */
  body.locked .lyric { opacity: .55; }
  body.locked .progress, body.locked .controls > .btn, body.locked .vol { opacity: .35; pointer-events: none; }
  /* 悬停临时可点时，解锁按钮必须最亮，否则用户找不到出口 */
  body.locked.hover .gear, body.locked.hover #lockBtn { opacity: 1; }
  body.locked.hover #lockBtn { background: color-mix(in srgb, var(--ctrl-color) 40%, transparent); color: #fff; }
  /* 歌词区：裁切 + 弹性收缩，保证任何情况下都不压到下方控制区。
     此前 .lyric 只有 place-items:center，超长歌词会溢出并盖住按钮。 */
  .lyric { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; position: relative; overflow: hidden; min-height: 0; width: 100%; }
  .line-wrap { max-width: 100%; width: 100%; overflow: hidden; }
  /* 阴影保持 v1.4.16-pre5 的减淡口径（贴字描边 + 极淡扩散），不得回退成大扩散 */
  .line { font-family: var(--lyric-font-family, -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", sans-serif); font-size: var(--lyric-font-size, 30px); font-weight: var(--lyric-font-weight, 820); text-align: center; line-height: 1.35; color: var(--lyric-color); text-shadow: 0 1px 2px rgba(0,0,0,.28), 0 0 10px rgba(0,0,0,.14); opacity: 0; transform: translateY(8px); transition: opacity .45s ease, transform .45s ease; max-width: 100%; }
  .line.show { opacity: 1; transform: translateY(0); }
  /* 单语两行：放不下就折行，不滚动 */
  .line.wrap { white-space: normal; overflow-wrap: anywhere; }
  /* 双语/超长：单行 + 横向缓慢滚动一次（不循环）。
     will-change 让 GPU 接管，滚动才稳；动画由 JS 设 --scroll-x / --scroll-ms 驱动。 */
  .line.scroll { white-space: nowrap; display: inline-block; will-change: transform; }
  .line.scroll.run { animation: lyric-scroll var(--scroll-ms, 2000ms) ease-in-out 1 forwards; }
  @keyframes lyric-scroll {
    from { transform: translateX(0); }
    to { transform: translateX(calc(-1 * var(--scroll-x, 0px))); }
  }
  /* 副行（译文 / AI 增强）：主行下方，字号略小、透明度略低 */
  .sub { font-family: var(--lyric-font-family, -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", sans-serif); font-size: calc(var(--lyric-font-size, 30px) * .62); font-weight: calc(var(--lyric-font-weight, 820) * .85); line-height: 1.3; text-align: center; color: var(--lyric-color); opacity: .72; text-shadow: 0 1px 2px rgba(0,0,0,.24), 0 0 8px rgba(0,0,0,.12); margin-top: 2px; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* 占位态（未在播放 / 无歌词 / 匹配中）：跟随字号变量，仅作视觉降级 */
  .line.idle { opacity: .45; font-size: calc(var(--lyric-font-size, 30px) * .72); font-weight: var(--lyric-font-weight, 820); }
  /*
  /* 进度条：平时 3px 细线，悬停加粗并露出拖拽圆点 */
  .progress { display: flex; align-items: center; gap: 8px; height: 15px; cursor: pointer; }
  .p-track { position: relative; flex: 1; height: 3px; border-radius: 2px; background: var(--track-bg); transition: height .16s ease; }
  .progress:hover .p-track, .progress.seeking .p-track { height: 5px; }
  .p-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: inherit; background: var(--ctrl-color); width: 0; }
  .p-thumb { position: absolute; top: 50%; left: 0; width: 9px; height: 9px; margin-left: -4.5px; border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.4); transform: translateY(-50%) scale(0); transition: transform .16s ease; pointer-events: none; }
  .progress:hover .p-thumb, .progress.seeking .p-thumb { transform: translateY(-50%) scale(1); }
  .time { font-size: 10px; line-height: 1; color: var(--lyric-color); opacity: .62; font-variant-numeric: tabular-nums; white-space: nowrap; letter-spacing: .02em; }
  .controls { display: flex; align-items: center; justify-content: center; gap: 9px; height: 32px; }
  .btn {
    width: 30px; height: 30px; border-radius: 50%; border: none;
    background: transparent; color: var(--ctrl-color); cursor: pointer;
    display: grid; place-items: center;
    transition: background .16s, transform .12s, opacity .16s;
  }
  .btn svg { width: 15px; height: 15px; }
  .btn:hover { background: color-mix(in srgb, var(--ctrl-color) 18%, transparent); }
  .btn:active { transform: scale(.9); }
  .btn:disabled { opacity: .32; cursor: default; background: transparent; }
  .btn.play { width: 34px; height: 34px; background: var(--ctrl-color); color: #fff; }
  .btn.play svg { width: 16px; height: 16px; }
  .btn.play:hover { filter: brightness(1.08); }
  .btn.play:disabled { background: var(--ctrl-color); opacity: .32; filter: none; }
  #repeat { position: relative; }
  #repeat.off { opacity: .45; background: transparent; }
  #repeatBadge { position: absolute; top: -2px; right: -2px; min-width: 11px; height: 11px; border-radius: 6px; background: rgba(0,0,0,.78); color: #fff; font-size: 8px; font-weight: 700; line-height: 11px; text-align: center; padding: 0 2px; }
  body.light #repeatBadge { background: rgba(0,0,0,.62); }
  .vol { display: flex; align-items: center; gap: 5px; color: var(--lyric-color); opacity: .72; }
  .vol svg { width: 14px; height: 14px; flex: none; }
  .vol input { width: 78px; accent-color: var(--ctrl-color); cursor: pointer; }
  /* v1.4.18-pre3（C）：静音按钮。此前 isMuted 已下发但界面没有入口。 */
  .mute {
    width: 20px; height: 20px; border-radius: 50%; border: none; padding: 0;
    background: transparent; color: var(--lyric-color); opacity: .8;
    cursor: pointer; display: grid; place-items: center; flex: none;
    transition: opacity .16s, background .16s;
  }
  .mute:hover { opacity: 1; background: rgba(255,255,255,.14); }
  .mute.on { color: var(--ctrl-color); opacity: 1; }
  .mute.muted { color: #ff5b5b; opacity: 1; }
  /* 外观设置面板 */
  #appearPanel {
    display: none; position: absolute; left: 50%; transform: translateX(-50%); top: 4px;
    z-index: 20; padding: 7px 12px; border-radius: 12px;
    background: rgba(20, 20, 22, .94); backdrop-filter: blur(10px);
    border: 1px solid rgba(255, 255, 255, .12); color: #eee;
    font-size: 11px; line-height: 1.3; min-width: 240px;
  }
  body.light #appearPanel { background: rgba(250, 250, 252, .97); border-color: rgba(0, 0, 0, .1); color: #333; }
  body.light #appearPanel select { color-scheme: light; background-color: #ffffff; color: #333; border-color: rgba(0,0,0,.15); }
  body.light #appearPanel select option { background: #ffffff; color: #333; }
  #appearPanel.open { display: block; }
  #appearPanel .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 3px 0; }
  #appearPanel .row label { opacity: .8; white-space: nowrap; }
  /* 自动颜色：色块容器 + 行内「自动」开关；自动开启时色块置灰不可手动改，开关仍可关 */
  #appearPanel .ap-right { display: flex; align-items: center; gap: 8px; }
  #appearPanel .ap-auto { display: flex; align-items: center; gap: 3px; font-size: 11px; opacity: .75; cursor: pointer; white-space: nowrap; }
  #appearPanel .ap-auto input { accent-color: var(--ctrl-color); cursor: pointer; width: 13px; height: 13px; }
  #appearPanel .ap-right.dim { opacity: .45; }
  #appearPanel .ap-right.dim input[type="color"] { cursor: not-allowed; pointer-events: none; }
  #appearPanel input[type="color"] { width: 34px; height: 22px; border: none; border-radius: 5px; background: none; cursor: pointer; padding: 0; }
  #appearPanel input[type="range"] { width: 96px; accent-color: var(--ctrl-color); cursor: pointer; }
  /* 原生 select 展开列表配色由 color-scheme 决定，不跟 CSS 背景色，故显式指定。
     v1.5.2：WebKitGTK（Tauri Linux）把 <select> 画成原生 GTK 控件，深色下会被画成白底 + 浅色字；
     关闭原生外观后由 CSS 绘制底色，并用内联 SVG 自绘下拉箭头（background-color 而非简写，避免覆盖箭头）。 */
  #appearPanel select { color-scheme: dark; -webkit-appearance: none; appearance: none; width: 132px; max-width: 132px; font-size: 12px; padding: 2px 20px 2px 6px; border-radius: 6px; background-color: #2a2a2e; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%239499A0' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-position: right 6px center; background-size: 9px 5px; color: #eee; border: 1px solid rgba(255,255,255,.18); cursor: pointer; }
  #appearPanel select option { background: #2a2a2e; color: #eee; }
  #appearPanel .val { width: 34px; text-align: right; opacity: .7; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="bg" aria-hidden="true"></div>
    <button class="gear" id="layerBtn" title="置顶层级：始终置顶" style="right:59px"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 9 5-9 5-9-5 9-5Z"/></svg></button>
    <button class="gear" id="lockBtn" title="锁定（点击穿透，不挡操作）" style="right:85px"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></button>
    <button class="gear" id="appearBtn" title="外观设置"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button>
    <button class="close" id="closeBtn" title="关闭桌面歌词"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
    <div id="appearPanel">
      <div class="row"><label>文字颜色</label><span class="ap-right" id="apTextRight"><label class="ap-auto">自动<input type="checkbox" id="apAutoText" /></label><input type="color" id="apTextColor" value="#ffffff" /></span></div>
      <div class="row"><label>按钮颜色</label><span class="ap-right" id="apCtrlRight"><label class="ap-auto">自动<input type="checkbox" id="apAutoCtrl" /></label><input type="color" id="apCtrlColor" value="#ff375f" /></span></div>
      <div class="row"><label>字号 <span class="val" id="apFontSizeVal">30</span></label><input type="range" id="apFontSize" min="18" max="60" step="1" value="30" /></div>
      <div class="row"><label>粗细 <span class="val" id="apFontWeightVal">820</span></label><input type="range" id="apFontWeight" min="400" max="900" step="20" value="820" /></div>
      <div class="row"><label>字体</label><select id="apFontFamily"><option value="system-ui">默认（跟随系统）</option></select></div>
      <div class="row"><label>背景透明度 <span class="val" id="apBgOpacityVal">52%</span></label><input type="range" id="apBgOpacity" min="0" max="100" step="1" value="52" /></div>
    </div>
    <div class="lyric">
      <div class="line-wrap"><div id="line" class="line idle">未在播放</div></div>
      <div class="line-wrap"><div id="sub" class="sub" style="display:none"></div></div>
    </div>
    <div class="dock">
      <div class="progress" id="progress" title="点击或拖动跳转">
        <span class="time" id="timeCur">0:00</span>
        <div class="p-track"><div class="p-fill" id="pFill"></div><div class="p-thumb" id="pThumb"></div></div>
        <span class="time" id="timeDur">0:00</span>
      </div>
      <div class="controls">
        <button class="btn" id="prev" title="上一首"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 5v14a1 1 0 0 1-1.55.83L7 13.24V19a1 1 0 0 1-2 0V5a1 1 0 0 1 2 0v5.76l10.45-6.6A1 1 0 0 1 19 5z"/></svg></button>
        <button class="btn play" id="play" title="播放/暂停"></button>
        <button class="btn" id="next" title="下一首"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 19V5a1 1 0 0 1 1.55-.83L17 10.76V5a1 1 0 0 1 2 0v14a1 1 0 0 1-2 0v-5.76L6.55 19.83A1 1 0 0 1 5 19z"/></svg></button>
        <button class="btn off" id="repeat" title="播放顺序：顺序播放"><svg id="repeatIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg><span id="repeatBadge" style="display:none">1</span></button>
        <button class="btn" id="openPlayer" title="打开播放器"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg></button>
        <span class="vol">
          <button class="mute" id="muteBtn" title="静音"><svg id="muteIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg></button>
          <input type="range" id="volume" min="0" max="100" value="80" />
        </span>
      </div>
    </div>
  </div>
  <script>
    /* ===== Tauri 桥：事件监听 + ipc_call 命令（替代 Electron mini-preload 的 window.miniAPI） ===== */
    const TAURI = window.__TAURI__ || {}
    const _invoke = (TAURI.core && TAURI.core.invoke) || (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)
    const _listen = (TAURI.event && TAURI.event.listen) || (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.event && window.__TAURI_INTERNALS__.event.listen)
    function tauriCall(channel, args) {
      if (!_invoke) return Promise.reject(new Error('Tauri IPC 不可用'))
      return _invoke('ipc_call', { channel: channel, args: args || [] })
    }
    function sendCommand(cmd) { try { tauriCall('mini:command', [cmd]).catch(function () {}) } catch (e) {} }
    const _unsubs = []
    function onEvent(name, cb) {
      if (!_listen) return
      try {
        _listen(name, function (e) { try { cb(e && e.payload) } catch (err) {} }).then(function (u) { _unsubs.push(u) }).catch(function () {})
      } catch (e) {}
    }
    function onState(cb) { onEvent('mini:state', cb) }
    function onVisibility(cb) { onEvent('mini:visibility', cb) }
    function onLock(cb) { onEvent('mini:lock', cb) }
    function onLockHover(cb) { onEvent('mini:lock-hover', cb) }
    function onLayer(cb) { onEvent('mini:layer', cb) }
    // v1.4.5-pre2 显隐动画：主进程下发 show/hide，切换 .wrap.shown 触发 CSS 淡入/淡出
    if (onVisibility) onVisibility((v) => {
      const w = document.querySelector('.wrap')
      if (w) w.classList.toggle('shown', Boolean(v && v.show))
    })
    if (onLock) onLock((v) => {
      locked = Boolean(v && v.locked)
      document.body.classList.toggle('locked', locked)
      const btn = document.getElementById('lockBtn')
      if (btn) btn.classList.toggle('on', locked)
      if (btn) btn.title = locked ? '已锁定（鼠标移入可解锁）' : '锁定（点击穿透，不挡操作）'
    })
    if (onLockHover) onLockHover((v) => {
      document.body.classList.toggle('hover', Boolean(v && v.hovering))
    })
    if (onLayer) onLayer((v) => {
      layerMode = v && v.layer === 'normal' ? 'normal' : 'always'
      const btn = document.getElementById('layerBtn')
      if (btn) {
        btn.classList.toggle('on', layerMode === 'always')
        btn.title = layerMode === 'always' ? '置顶层级：始终置顶（点击改为不压全屏）' : '置顶层级：不压全屏（点击改为始终置顶）'
      }
    })
    let state = { hasTrack:false, title:'', artist:'', coverUrl:'', isPlaying:false, volume:80, isMuted:false, progress:0, duration:0, lyricLines:[], synced:false, theme:'dark', lyricTextColor:'#ffffff', lyricControlColor:'#ff375f', lyricFontSize:30, lyricFontWeight:820, lyricFontFamily:'system-ui', lyricBgOpacity:52, lyricLineMode:'auto', repeatMode:'none', autoTextColor:false, autoControlColor:false, autoLyricTextColor:'', autoLyricControlColor:'', noLyric:false }
    const $ = (id) => document.getElementById(id)
    const volInput = $('volume')
    let lyricTimer = null
    /* v1.4.18-pre2（B/D）：锁定态与置顶层级 */
    let locked = false
    let layerMode = 'always'
    // v1.3.10 有效色：开关开且自动色就绪→显示自动色，否则回落到手动色（state.lyric*Color 永不被自动色覆盖，
    // 所以关闭开关天然回到开启前的手动色）。手动色与自动色是两份数据，互不污染。
    function effTextColor() {
      return (state.autoTextColor && state.autoLyricTextColor) ? state.autoLyricTextColor : (state.lyricTextColor || '#ffffff')
    }
    function effCtrlColor() {
      return (state.autoControlColor && state.autoLyricControlColor) ? state.autoLyricControlColor : (state.lyricControlColor || '#ff375f')
    }
    // v1.3.9-beta8 外观面板「待回流保护」：松手后 250ms 进度回流会先于命令往返完成，用旧 state 值
    // 覆盖 CSS 与控件，导致歌词闪回、滑块弹回、改动看似丢失。记录期望快照 apPending，state 未追上
    // 前一律不覆盖（2s 超时兜底，防命令未绕回时永久失同步）。声明置于脚本最前：render 可能在任意
    // 时刻被调用，若晚于 let 声明会触发 TDZ（v1.3.9-beta6 正是栽在这里，把整个歌词窗炸了）。
    let apEditing = false
    let apPending = null
    function awaitingSettle() {
      if (apEditing) return true
      if (!apPending) return false
      // v1.3.9-beta9 修正：不能在此用 state===apPending 判定"已达成"并解除保护——onState 里刚
      // Object.assign(state, apPending) 使二者必然相等，保护会在下一次 render 被自己误解除，
      // 紧随其后的第二条旧回流照样把滑块打回（真机实测复现）。释放只交给 onState 真值到达或 2s 超时。
      if (Date.now() - apPending.at > 2000) { apPending = null; return false }
      return true
    }

    function activeIndex(t) {
      const lines = state.lyricLines || []
      let lo = 0, hi = lines.length - 1, res = -1
      while (lo <= hi) { const mid = (lo+hi)>>1; if (lines[mid].time <= t) { res = mid; lo = mid+1 } else { hi = mid-1 } }
      return res
    }

    /**
     * v1.4.16-pre6：无逐行时间轴（纯文本歌词）时的当前行。
     *
     * 这类歌词每行 time 都是 -1（lyrics.ts 的 plainToLines）。二分查找用
     * lines[mid].time <= t 会把所有 -1 都算作「已过」，返回最后一行——
     * 于是整首歌只显示最后一句，且永远不动。
     *
     * 这里按「总时长 / 行数」平均分配：无时间轴时至少能顺序滚过全文，
     * 比钉死在最后一行有用得多。
     */
    function activeIndexUnsynced() {
      const lines = state.lyricLines || []
      if (!lines.length) return 0
      const total = Number(state.duration) || 0
      const pos = Number(state.progress) || 0
      if (total <= 0) return 0
      const ratio = Math.min(0.9999, Math.max(0, pos / total))
      return Math.min(lines.length - 1, Math.floor(ratio * lines.length))
    }

    /*
     * v1.4.16-pre5 歌词布局：改为**真实测量**，不再用字符宽度估算。
     *
     * 旧实现按「中文 1em / 拉丁 0.55em」估算宽度来判定 plain / wrap / scroll。
     * 问题：浏览器真实折行由字体度量、字距、连字共同决定，估算必然有偏差。
     * 于是出现「估算说放得下 → 设 plain → 实际溢出 → 下一帧估算又说放不下」的
     * 自我振荡：较长英文与中文混排时，歌词在「单行」和「双行」之间反复横跳。
     *
     * 现在只在**换句时**判定一次，且判定依据是真实渲染结果：
     * 先按单行排，量 scrollWidth 是否超过容器 clientWidth；超了就按规则处理。
     * 判定结果记在本行上，进度推送不再重算——这是消除横跳的根本。
     */
    const SCROLL_PX_PER_SEC = 45, SCROLL_MIN_MS = 900, SCROLL_MAX_MS = 9000

    /** 量一段文本在「单行不换行」时的真实渲染宽度（px） */
    function measureNowrapWidth(el, text) {
      // 用一个隐藏的量具量：直接改 el 会触发可见的重排抖动
      let ruler = document.getElementById('lyric-ruler')
      if (!ruler) {
        ruler = document.createElement('span')
        ruler.id = 'lyric-ruler'
        ruler.setAttribute('aria-hidden', 'true')
        ruler.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;pointer-events:none;'
        document.body.appendChild(ruler)
      }
      const cs = getComputedStyle(el)
      ruler.style.fontFamily = cs.fontFamily
      ruler.style.fontSize = cs.fontSize
      ruler.style.fontWeight = cs.fontWeight
      ruler.style.letterSpacing = cs.letterSpacing
      ruler.textContent = text || ''
      return ruler.getBoundingClientRect().width
    }

    /**
     * 由真实宽度与可用宽度决定布局，并算出滚动参数。
     *
     * v1.4.18-pre3（G）：多一个 mode 参数，把「长句怎么处理」变成用户可选项。
     * 默认仍是 auto（v1.4.16-pre5 定下的三档规则），不传就完全等价于旧行为。
     */
    function planLayoutByWidth(width, availableWidth, hasSub, lineSeconds, mode) {
      const policy = mode === 'oneline' || mode === 'wrap' ? mode : 'auto'
      if (width <= availableWidth) return { mode: 'plain', distance: 0, ms: 0 }
      // 强制折行：不做滚动，交给 CSS 折成两行后裁切
      if (policy === 'wrap') return { mode: 'wrap', distance: 0, ms: 0 }
      // 强制单行滚动：跳过折行判定，直接算滚动
      if (policy !== 'oneline') {
        // 非双语时允许折成两行；双语时副行已占一行，主行必须保持单行
        if (!hasSub && width <= availableWidth * 2) return { mode: 'wrap', distance: 0, ms: 0 }
      }
      const distance = Math.max(0, Math.round(width - availableWidth))
      let ms = (distance / SCROLL_PX_PER_SEC) * 1000
      if (lineSeconds > 0) ms = Math.min(ms, lineSeconds * 1000 * 0.8)
      ms = Math.round(Math.min(SCROLL_MAX_MS, Math.max(SCROLL_MIN_MS, ms)))
      return { mode: 'scroll', distance, ms }
    }

    /**
     * 当前这句的演唱时长（秒）。未知返回 0，调用方按纯距离算滚动时长。
     *
     * v1.4.16-pre6：无时间轴歌词的 time 全是 -1，相减得 0，滚动时长只能按距离算。
     * 这类歌词改用「总时长 / 行数」估算每句时长，滚动才能跟得上节奏。
     */
    function lineDuration(idx) {
      const lines = state.lyricLines || []
      if (idx < 0 || idx >= lines.length) return 0
      if (!state.synced) {
        const total = Number(state.duration) || 0
        return total > 0 && lines.length > 0 ? total / lines.length : 0
      }
      const next = lines[idx + 1]
      if (!next || typeof next.time !== 'number') return 0
      return Math.max(0, next.time - lines[idx].time)
    }

    /** 上一句是第几行——用来判断「是否换了一句」，避免每次进度推送都重启动画 */
    let lastRenderedIdx = -2
    /**
     * 当前这一行已判定的布局结果（换句时才重算）。
     *
     * 这是消除「单行/双行横跳」的关键：旧实现每次进度推送（约 250ms 一次）
     * 都重新判定一次布局，任何测量抖动都会让 class 来回切换，视觉上就是横跳。
     * 现在一句只判一次，进度推送只复用结论。
     */
    let currentPlan = null
    let currentPlanIdx = -2
    /** 当前这批歌词属于哪首歌：换歌时必须丢弃布局缓存，否则会沿用上一首的判定 */
    let currentLyricTrackId = undefined

    /**
     * 换句时判定本行布局，并把结论记下来。
     *
     * 判定顺序很重要：先量「单行时有多宽」，再据此决定要不要折行/滚动。
     * 直接读 el.scrollWidth 会把「已经折行后的高度」算进来，量到的不是单行宽度。
     */
    function decidePlan(el, text, hasSub, lineSeconds) {
      const avail = el.parentElement ? el.parentElement.clientWidth : 0
      const width = measureNowrapWidth(el, text)
      return planLayoutByWidth(width, avail || 1, hasSub, lineSeconds, state.lyricLineMode)
    }

    function applyPlan(el, plan) {
      el.classList.remove('wrap', 'scroll', 'run')
      el.style.removeProperty('--scroll-x')
      el.style.removeProperty('--scroll-ms')
      if (plan.mode === 'wrap') { el.classList.add('wrap'); return }
      if (plan.mode !== 'scroll') return
      /*
       * 用户口径（v1.4.16-pre5）：**滚动时只显示一行**。
       * .scroll 已是 white-space:nowrap（天然单行），这里再显式钉住行数，
       * 防止长英文按单词折行导致「看着像两行却在滚」。
       */
      el.classList.add('scroll')
      el.style.setProperty('--scroll-x', plan.distance + 'px')
      el.style.setProperty('--scroll-ms', plan.ms + 'ms')
      // 只滚一次：加 .run 触发动画，animation-fill-mode: forwards 让它停在末尾不回弹
      void el.offsetWidth
      el.classList.add('run')
    }

    function renderLyric() {
      const line = $('line')
      const subEl = $('sub')
      const hideSub = () => { if (subEl) { subEl.style.display = 'none'; subEl.textContent = '' } }
      /*
       * v1.4.16-pre6：进入 idle 分支时必须把上一次的布局 class 与滚动变量清掉。
       *
       * 旧实现只改 className，它能清掉 wrap/scroll，
       * 但 CSS 自定义属性 --scroll-x / --scroll-ms 与 .run 留下的 transform 不会自己消失，
       * 于是「暂无歌词」这类占位文字可能带着上一句的位移量停在半截。
       */
      const idle = (text) => {
        line.className = 'line idle'
        line.style.removeProperty('--scroll-x')
        line.style.removeProperty('--scroll-ms')
        line.textContent = text
        hideSub()
      }
      if (!state.hasTrack) {
        idle('未在播放'); return
      }
      // v1.4.5：用户主动选「不显示歌词」→ 显示「无歌词」（区别于自动匹配失败时的标题回落）
      if (state.noLyric) {
        idle('无歌词'); return
      }
      /*
       * v1.4.16-pre5：先确认「这批歌词属于当前这首歌」。
       *
       * 旧实现不校验归属，切歌后异步拉取还没回来时，歌词窗仍拿着上一首的
       * lyricLines 照常渲染——于是「歌换了、词还是旧的」。播放页有 loading 态，
       * 所以两边表现不一致。这里补两道判断，与播放页口径对齐。
       */
      if (state.lyricLoading) {
        idle('匹配歌词中…'); return
      }
      if (!state.lyricLines || state.lyricLines.length === 0) {
        // 有曲目但没拿到歌词：明确说「暂无歌词」，不再回落到歌名（歌名不是歌词）
        idle('暂无歌词'); return
      }
      /*
       * 归属校验（pre5 建，pre6 收紧）。
       *
       * lyricTrackId 与当前曲目对不上 → 这批词是上一首的，丢弃布局缓存重来。
       * 下发前已清空过一次，这里是第二道闸，任何遗漏路径都不会串词。
       *
       * pre6 修：不再回落到 state.title 判归属。title 在两首歌之间可能相同
       * （同名单曲、live/伴奏版同名），会让「归属没变」误判，从而沿用上一首的
       * wrap/scroll 结论。只用 lyricTrackId；为空就当作未知，宁可多重置一次。
       */
      const trackKey = state.lyricTrackId || ''
      if (currentLyricTrackId !== trackKey) {
        currentLyricTrackId = trackKey
        currentPlan = null
        currentPlanIdx = -2
        lastRenderedIdx = -2
      }

      const idx = state.synced
        ? activeIndex(state.progress || 0)
        : activeIndexUnsynced()
      const cur = idx >= 0 ? state.lyricLines[idx] : state.lyricLines[0]
      const text = cur ? cur.text : ''
      const sub = cur && cur.sub ? String(cur.sub).trim() : ''
      const changed = idx !== lastRenderedIdx
      lastRenderedIdx = idx

      line.textContent = text || '♪'
      /*
       * 先归位再加布局 class：applyPlan 会按需补 wrap/scroll，
       * 若在这里写死 className 会把上一步加的 class 全冲掉（滚动就永远不生效）。
       * 注意用 'line' 而非 'line show'——show 统一在布局之后补，
       * 否则 .run 动画与 .show 的 transform 过渡会互相覆盖。
       */
      line.className = 'line'

      /*
       * 只在「换句」时重新判定布局，且副行是否出现也算一次变化。
       *
       * 旧实现在每次进度推送时都重算，测量抖动直接表现为单行/双行横跳；
       * 现在同一句只判一次，后续推送复用 currentPlan。
       */
      const subChanged = Boolean(sub) !== Boolean(currentPlan && currentPlan.hasSub)
      /*
       * 字号/字体变化也必须重算：同一个字串在 30px 放得下、45px 就放不下，
       * 沿用旧判定会让「调大字号后歌词被裁掉」。
       */
      const styleKey = (Number(state.lyricFontSize) || 30) + '|' + (state.lyricFontFamily || '') + '|' + (state.lyricLineMode || 'auto')
      const styleChanged = currentPlan && currentPlan.styleKey !== styleKey
      if (changed || !currentPlan || currentPlanIdx !== idx || subChanged || styleChanged) {
        currentPlan = decidePlan(line, text || '♪', Boolean(sub), lineDuration(idx))
        currentPlan.hasSub = Boolean(sub)
        currentPlan.styleKey = styleKey
        currentPlanIdx = idx
        applyPlan(line, currentPlan)
      }
      line.classList.add('show')

      if (subEl) {
        if (sub) { subEl.textContent = sub; subEl.style.display = '' }
        else { subEl.style.display = 'none'; subEl.textContent = '' }
      }

      /*
       * v1.4.16-pre6 修：这个定时器原本会在 200ms 后把 .show 补回去，
       * 但它用的是闭包里的 line 引用，而 if 分支只判了 hasTrack/lyricLines——
       * 切到「无歌词」分支后仍可能给 idle 元素加 .show，让占位文字亮起来。
       * 现在同时要求「当前仍处于有歌词状态」，与 renderLyric 的分支判断一致。
       */
      if (lyricTimer) clearTimeout(lyricTimer)
      lyricTimer = setTimeout(() => {
        if (!state.hasTrack || state.noLyric || state.lyricLoading) return
        if (!state.lyricLines || !state.lyricLines.length) return
        line.classList.add('show')
      }, 200)
    }

    /* ===== v1.4.17-pre1 进度条（此前 MiniCommand.seek 与渲染层处理分支都在，但窗里没有任何 UI 能发出它）===== */
    const SVG_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.14-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>'
    const SVG_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1.3"/><rect x="14" y="4" width="4" height="16" rx="1.3"/></svg>'

    /** 秒 → m:ss */
    function fmtTime(sec) {
      const s = Math.max(0, Math.floor(Number(sec) || 0))
      const m = Math.floor(s / 60)
      const r = s % 60
      return m + ':' + (r < 10 ? '0' + r : String(r))
    }

    let seeking = false
    let seekRatio = 0
    const progressEl = $('progress')

    /** 指针横坐标 → 0..1 的比例（相对轨道实际宽度） */
    function ratioFromEvent(e) {
      const track = progressEl.querySelector('.p-track')
      if (!track) return 0
      const rect = track.getBoundingClientRect()
      if (!rect.width) return 0
      return Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
    }

    function renderProgress() {
      const dur = Number(state.duration) || 0
      // 拖动中显示拖动位置，不被 250ms 一次的进度回流打断
      const cur = seeking ? seekRatio * dur : (Number(state.progress) || 0)
      const ratio = dur > 0 ? Math.min(1, Math.max(0, cur / dur)) : 0
      const pct = (ratio * 100) + '%'
      $('pFill').style.width = pct
      $('pThumb').style.left = pct
      $('timeCur').textContent = fmtTime(cur)
      $('timeDur').textContent = fmtTime(dur)
    }

    progressEl.addEventListener('pointerdown', (e) => {
      if (!state.hasTrack || !(Number(state.duration) > 0)) return
      seeking = true
      seekRatio = ratioFromEvent(e)
      progressEl.classList.add('seeking')
      if (progressEl.setPointerCapture) { try { progressEl.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ } }
      renderProgress()
      e.preventDefault()
    })
    progressEl.addEventListener('pointermove', (e) => {
      if (!seeking) return
      seekRatio = ratioFromEvent(e)
      renderProgress()
    })
    function endSeek(commit) {
      if (!seeking) return
      seeking = false
      progressEl.classList.remove('seeking')
      if (commit) {
        const dur = Number(state.duration) || 0
        if (dur > 0) sendCommand({ type: 'seek', value: seekRatio * dur })
      }
      renderProgress()
    }
    progressEl.addEventListener('pointerup', () => endSeek(true))
    progressEl.addEventListener('pointercancel', () => endSeek(false))

    function render() {
      if (!state) return
      document.body.classList.toggle('light', (state.theme || 'dark') === 'light')
      // 应用用户自定义配色
      const root = document.documentElement
      // v1.3.9-beta8 拖动预览 + 松手待回流期间都跳过 state 覆盖，避免歌词闪回旧样式
      if (!awaitingSettle()) {
        root.style.setProperty('--lyric-color', effTextColor())
        root.style.setProperty('--ctrl-color', effCtrlColor())
        root.style.setProperty('--lyric-font-size', (state.lyricFontSize || 30) + 'px')
        root.style.setProperty('--lyric-font-weight', String(state.lyricFontWeight || 820))
        if (state.lyricFontFamily) root.style.setProperty('--lyric-font-family', state.lyricFontFamily)
        // v1.4.17 背景不透明度：0 是合法值，必须用 isFinite 判断而不是 truthy
        root.style.setProperty('--bg-opacity', String(Number.isFinite(state.lyricBgOpacity) ? state.lyricBgOpacity : 52))
      }
      // 面板控件值跟随状态（用户未在拖动时才回写，避免输入中被重置）
      syncPanelInputs()
      $('play').innerHTML = state.isPlaying ? SVG_PAUSE : SVG_PLAY
      $('play').title = state.isPlaying ? '暂停' : '播放'
      $('play').disabled = $('prev').disabled = $('next').disabled = !state.hasTrack
      if (volInput.value !== String(state.volume)) volInput.value = state.volume
      renderMute()
      renderProgress()
      renderRepeatBtn()
      renderLyric()
      tryFillFonts()  // v1.3.9-beta7 移到歌词渲染之后：解耦，字体问题不再拖垮歌词
    }

    /*
     * v1.4.18-pre3（C）：静音按钮。
     *
     * isMuted 从 v1.3 起就在 state 里下发，但界面上一直没有入口——
     * 只能去主窗口点。这里补上，图标随「静音 / 音量大小」变化。
     */
    const SVG_VOL_HIGH = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>'
    const SVG_VOL_LOW = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>'
    const SVG_VOL_MUTE = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/>'
    function renderMute() {
      const icon = $('muteIcon')
      const btn = $('muteBtn')
      if (!icon || !btn) return
      const muted = Boolean(state.isMuted) || Number(state.volume) === 0
      icon.innerHTML = muted ? SVG_VOL_MUTE : (Number(state.volume) >= 50 ? SVG_VOL_HIGH : SVG_VOL_LOW)
      btn.classList.toggle('muted', muted)
      btn.title = muted ? '取消静音' : '静音'
    }

    // 播放顺序按钮：四态循环切换 none → all → one → shuffle → none（v1.3.2 / v1.3.4 换 lucide 风格 SVG 跟随主题色）
    // SVG path 与主窗口 lucide-react 的 ArrowRight / Repeat / Repeat1 / Shuffle 保持一致
    const SVG_REPEAT = '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>'
    const SVG_REPEAT1 = SVG_REPEAT + '<path d="M11 10h1v4"/>'
    const SVG_SHUFFLE = '<path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.8-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/>'
    const REPEAT_META = {
      none:    { icon: SVG_REPEAT, badge: false, title: '播放顺序：顺序播放（点击切换为列表循环）' },
      all:     { icon: SVG_REPEAT, badge: false, title: '播放顺序：列表循环（点击切换为单曲循环）' },
      one:     { icon: SVG_REPEAT1, badge: true, title: '播放顺序：单曲循环（点击切换为随机播放）' },
      shuffle: { icon: SVG_SHUFFLE, badge: false, title: '播放顺序：随机播放（点击切换为顺序播放）' },
    }
    function renderRepeatBtn() {
      const m = REPEAT_META[state.repeatMode] || REPEAT_META.none
      const icon = $('repeatIcon')
      icon.innerHTML = m.icon
      const badge = $('repeatBadge')
      badge.style.display = m.badge ? 'block' : 'none'
      $('repeat').title = m.title
      $('repeat').classList.toggle('off', state.repeatMode === 'none')
    }

    onState((next) => {
      state = next || state
      // v1.3.9-beta9 回流合并：主窗口尚未持久化完成时推回的仍是旧外观值，直接赋值会把用户
      // 刚改好的字号/粗细打回（滑块弹回根因）。期望值未达成前用 apPending 覆盖之；一旦主窗口
      // 真值到达（与期望一致）或超过 2s 即释放，不影响设置页后续正常回流。
      if (apPending) {
        const same = Number(state.lyricFontSize) === apPending.lyricFontSize
          && Number(state.lyricFontWeight) === apPending.lyricFontWeight
          && state.lyricTextColor === apPending.lyricTextColor
          && state.lyricControlColor === apPending.lyricControlColor
          && state.lyricFontFamily === apPending.lyricFontFamily
          && Number(state.lyricBgOpacity) === Number(apPending.lyricBgOpacity)
        if (same || Date.now() - apPending.at > 2000) apPending = null
        else Object.assign(state, apPending)
      }
      render()
    })
    $('play').onclick = () => sendCommand({ type: 'toggle' })
    $('next').onclick = () => sendCommand({ type: 'next' })
    $('prev').onclick = () => sendCommand({ type: 'prev' })
    $('closeBtn').onclick = () => sendCommand({ type: 'close-lyric-window' })
    // v1.3.9-beta4 真因：beta3 gear handler 写在第437行(所有面板初始化之后)，若其间任一句运行时抛错则脚本中断、
    // addEventListener 根本没注册→:active(CSS)有动画但无反应。close 在363行早于该段故正常。修复：handler 紧跟 close 注册，
    // 用与 close 完全相同的 onclick，元素现取不依赖后置 apPanel 变量，彻底排除注册时机/抛错中断/作用域三因素。
    $('appearBtn').onclick = () => {
      const panel = document.getElementById('appearPanel')
      const open = panel.classList.toggle('open')
      document.getElementById('appearBtn').classList.toggle('on', open)
    }
    $('repeat').onclick = () => sendCommand({ type: 'cycle-repeat-mode' })
    $('openPlayer').onclick = () => sendCommand({ type: 'show-player' })
    $('lockBtn').onclick = () => sendCommand({ type: 'toggle-lock' })
    /*
     * v1.4.18-pre3（F）：Ctrl + 滚轮缩放整窗。
     *
     * 不加 Ctrl 会与「滚动歌词」抢手感，且普通滚轮在窗上本来没用途。
     * 节流 120ms：一次滚动会连发很多 wheel 事件，逐个发命令会把主进程刷爆。
     */
    let zoomScale = 1
    let zoomTimer = null
    document.querySelector('.wrap').addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      zoomScale = Math.min(1.8, Math.max(0.6, zoomScale + (e.deltaY < 0 ? 0.06 : -0.06)))
      if (zoomTimer) clearTimeout(zoomTimer)
      zoomTimer = setTimeout(() => { sendCommand({ type: 'zoom', scale: zoomScale }) }, 120)
    }, { passive: false })
    $('layerBtn').onclick = () => sendCommand({ type: 'cycle-layer' })
    volInput.addEventListener('input', () => sendCommand({ type: 'volume', value: Number(volInput.value) }))
    /*
     * 静音：本地先乐观切换图标（等回流再确认），并让主窗口去改真正的静音态。
     * 音量不归零——取消静音时要回到原音量，把 volume 设 0 会丢掉这个值。
     */
    $('muteBtn').onclick = () => {
      state.isMuted = !state.isMuted
      renderMute()
      sendCommand({ type: 'toggle-mute' })
    }

    // ===== v1.3.6 外观设置小面板 =====
    const apPanel = $('appearPanel')
    const apTextColor = $('apTextColor'), apCtrlColor = $('apCtrlColor')
    const apFontSize = $('apFontSize'), apFontWeight = $('apFontWeight')
    const apFontFamily = $('apFontFamily')
    const apBgOpacity = $('apBgOpacity')
    const apAutoText = $('apAutoText'), apAutoCtrl = $('apAutoCtrl')
    const apTextRight = $('apTextRight'), apCtrlRight = $('apCtrlRight')
    let fontsFilled = false  // v1.3.9-beta7 提前声明：beta6 把它放在 forEach 之后，歌词窗脚本一旦在 forEach 处加载异常，fontsFilled 永不初始化，render→tryFillFonts 触发 TDZ 崩溃，拖垮整个 render（歌词卡在未在播放、颜色/字体全失效）

    function syncPanelInputs() {
      // 自动开关：不受待回流保护约束，实时跟随 state（开关可即时点）
      if (apAutoText.checked !== Boolean(state.autoTextColor)) apAutoText.checked = Boolean(state.autoTextColor)
      if (apAutoCtrl.checked !== Boolean(state.autoControlColor)) apAutoCtrl.checked = Boolean(state.autoControlColor)
      // 色块：自动开启时显示当前生效的自动色并置灰；关闭时显示手动色可编辑
      apTextRight.classList.toggle('dim', Boolean(state.autoTextColor))
      apCtrlRight.classList.toggle('dim', Boolean(state.autoControlColor))
      if (apEditing) return
      if (awaitingSettle()) return
      const showText = effTextColor()
      const showCtrl = effCtrlColor()
      if (apTextColor.value !== showText) apTextColor.value = showText
      if (apCtrlColor.value !== showCtrl) apCtrlColor.value = showCtrl
      if (Number(apFontSize.value) !== (state.lyricFontSize || 30)) apFontSize.value = state.lyricFontSize || 30
      if (Number(apFontWeight.value) !== (state.lyricFontWeight || 820)) apFontWeight.value = state.lyricFontWeight || 820
      $('apFontSizeVal').textContent = String(state.lyricFontSize || 30)
      $('apFontWeightVal').textContent = String(state.lyricFontWeight || 820)
      const fam = state.lyricFontFamily || 'system-ui'
      if (apFontFamily.value !== fam) apFontFamily.value = fam
      const bg = Number.isFinite(state.lyricBgOpacity) ? state.lyricBgOpacity : 52
      if (Number(apBgOpacity.value) !== bg) apBgOpacity.value = bg
      $('apBgOpacityVal').textContent = bg + '%'
    }

    // 即时预览：直接改 CSS var（不等主进程回流），同时节流发送持久化命令
    // 统一构造外观快照：色块在自动模式下显示的是自动色（仅预览），绝不能当手动色发回。
    // 故：自动开→沿用 state 手动色（不变）；自动关→读色块当前值作手动色。两处（节流+松手flush）共用，避免重复。
    function buildAppearanceSnap() {
      return {
        lyricTextColor: apAutoText.checked ? (state.lyricTextColor || '#ffffff') : apTextColor.value,
        lyricControlColor: apAutoCtrl.checked ? (state.lyricControlColor || '#ff375f') : apCtrlColor.value,
        lyricFontSize: Number(apFontSize.value), lyricFontWeight: Number(apFontWeight.value),
        lyricFontFamily: apFontFamily.value,
        // v1.4.17：背景不透明度随外观快照一起回流持久化
        lyricBgOpacity: Number(apBgOpacity.value),
      }
    }
    let apTimer = null
    function pushAppearance() {
      // v1.3.9-beta6 真因：原节流到点才读 DOM，但拖完松手后 250ms 进度回流会先把滑块重置回旧 state 值，
      // 到点读到的是被重置的旧值→永远发旧值（字号/粗细改不动）。改为调用时捕获快照值。
      const snap = buildAppearanceSnap()
      // v1.3.9-beta9 本地乐观更新：beta8 的 apPending 要等命令绕回主窗口再推回来才算 settled，
      // 命令一旦丢失或主窗口节流，2s 超时后回流仍用旧值覆盖 → 滑块照样弹回。
      // 改为立即写进本地 state，控件与 CSS 天然一致；apPending 只用于在回流里挡住旧的覆盖值。
      apPending = { ...snap, at: Date.now() }
      Object.assign(state, snap)
      if (apTimer) clearTimeout(apTimer)
      apTimer = setTimeout(() => {
        sendCommand({ type: 'update-lyric-appearance', ...snap })
      }, 300)
    }
    function applyAppearance() {
      const root = document.documentElement
      root.style.setProperty('--lyric-color', apTextColor.value)
      root.style.setProperty('--ctrl-color', apCtrlColor.value)
      root.style.setProperty('--lyric-font-size', apFontSize.value + 'px')
      root.style.setProperty('--lyric-font-weight', apFontWeight.value)
      if (apFontFamily.value) root.style.setProperty('--lyric-font-family', apFontFamily.value)
      // v1.4.17 背景透明度即时预览：拖到 0 就立刻全透明，不必等回流
      root.style.setProperty('--bg-opacity', apBgOpacity.value)
      $('apFontSizeVal').textContent = apFontSize.value
      $('apFontWeightVal').textContent = apFontWeight.value
      $('apBgOpacityVal').textContent = apBgOpacity.value + '%'
      pushAppearance()
    }
    // v1.3.9-beta9 真因(ASI 陷阱)：上一行 "})" 无分号 + 行首 "[" 会被解析为成员访问
    // forEach(...)[apFontSize, apFontWeight] → undefined[HTMLInputElement] 抛错，中断脚本后半段，
    // 导致字号/粗细的 input/change 监听从 v1.3.5 起从未绑上（滑块靠原生行为可拖，松手后被回流
    // 重置回 state 值 = 用户看到的"弹回、无反应"）。改用命名数组 + 显式分号，不再出现行首 "["。
    // v1.3.9-pre3 色块即取色入口（与设置页一致）：
    // Windows → 拦截原生调色板，点色块弹自写取色面板窗（携带当前色作初始值），面板确定后主进程转
    //   单字段 update-lyric-appearance 回流写 state→syncPanelInputs 回写色块 + applyAppearance 刷新 CSS 变量；
    // 非 Windows → 保留原生 input[type=color]（即时预览 + 节流持久化）。
    // Tauri 版：所有平台都用原生 input[type=color]（WebView2 弹出系统取色面板），不走 Electron 的 pick-color 命令窗
    const colorInputs = [apTextColor, apCtrlColor]
    colorInputs.forEach((el) => {
      el.addEventListener('input', () => { apEditing = true; applyAppearance() })
      el.addEventListener('change', () => { apEditing = false; applyAppearance() })
    })
    // v1.3.10 自动开关：切换时本地乐观更新 state.auto*Color 标志 + 立即刷新生效色，
    // 并只发开关字段（不动手动色）；回流持久化后主进程自动色链路据此启停。
    apAutoText.addEventListener('change', () => {
      state.autoTextColor = apAutoText.checked
      document.documentElement.style.setProperty('--lyric-color', effTextColor())
      apTextRight.classList.toggle('dim', state.autoTextColor)
      sendCommand({ type: 'update-lyric-appearance', autoTextColor: state.autoTextColor })
    })
    apAutoCtrl.addEventListener('change', () => {
      state.autoControlColor = apAutoCtrl.checked
      document.documentElement.style.setProperty('--ctrl-color', effCtrlColor())
      apCtrlRight.classList.toggle('dim', state.autoControlColor)
      sendCommand({ type: 'update-lyric-appearance', autoControlColor: state.autoControlColor })
    })
    const rangeInputs = [apFontSize, apFontWeight, apBgOpacity]
    rangeInputs.forEach((el) => {
      el.addEventListener('pointerdown', () => { apEditing = true })
      el.addEventListener('input', applyAppearance)
      // v1.3.9-beta9 松手：先 applyAppearance 用最终值刷新 apPending 与 CSS（否则 apPending 停在
      // 最后一次 input 的中间值，真值回流到达时判不等、保护无法按时释放），再立即 flush 发送缩短往返。
      el.addEventListener('change', () => {
        apEditing = false
        applyAppearance()
        if (apTimer) { clearTimeout(apTimer); apTimer = null }
        sendCommand({ type: 'update-lyric-appearance', ...buildAppearanceSnap() })
      })
    })
    // v1.3.8 字体下拉：选中即时预览 + 持久化
    apFontFamily.addEventListener('change', () => { applyAppearance() })
    // v1.3.9-beta6 真因：字体走独立 request-fonts/mini:fonts 通道在 data: 窗里始终收不到；
    // 改随已验证通畅的 mini:state 通道下发 fontList，render 里一次性填充。
    function tryFillFonts() {
      try {
        if (fontsFilled) return
        const list = state.fontList
        if (!Array.isArray(list) || !list.length) return
        const want = state.lyricFontFamily || 'system-ui'
        const items = ['system-ui', ...list.filter((f) => f !== 'system-ui')]; if (want !== 'system-ui' && items.indexOf(want) < 0) items.push(want)
        apFontFamily.innerHTML = items.map((f) => {
          const label = f === 'system-ui' ? '默认（跟随系统）' : f
          return '<option value="' + f + '">' + label + '</option>'
        }).join('')
        apFontFamily.value = want
        fontsFilled = true
      } catch (e) { /* 字体填充失败不得影响歌词渲染主循环 */ }
    }
    // 面板内点击不冒泡到窗口拖拽层
    apPanel.onclick = (e) => e.stopPropagation()
    render()
    /* ===== Tauri：通知主进程页面已就绪（延迟一点确保事件监听已注册），并拉取系统字体 / 绑定窗口拖动 ===== */
    setTimeout(function () { try { tauriCall('mini:ready', []).catch(function () {}) } catch (e) {} }, 80)
    try {
      tauriCall('system-fonts:list', []).then(function (list) {
        if (Array.isArray(list) && list.length) { state.fontList = list; fontsFilled = false; tryFillFonts() }
      }).catch(function () {})
    } catch (e) {}
    /* 替代 Electron 的 -webkit-app-region: drag：非交互区域按下左键 → 主进程 startDragging() */
    const _wrapEl = document.querySelector('.wrap')
    if (_wrapEl) _wrapEl.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return
      if (e.target && e.target.closest && e.target.closest('button, input, select, label, #appearPanel, #progress, .vol, .controls')) return
      sendCommand({ type: 'drag' })
    })
  </script>
</body>
</html>
"####;
