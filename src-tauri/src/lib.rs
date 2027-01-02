#![recursion_limit = "512"]

mod bili_dl;
mod commands;
mod extras;
mod ffmpeg;
mod local_music;
mod lyrics;
mod mcp;
mod media;
mod migration;
mod mini;
mod mv_export;
mod proxy;
mod state;
mod tray_popup;
mod update;
mod trae;
mod workbuddy;

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use state::Core;

/// v1.5.3：当前已应用到托盘图标上的样式（仅 Linux 使用；"unified" / "native"）。
/// 渲染层每次启动都会把持久化的样式同步一次（App.tsx），记录已应用值可避免重复
/// 卸载/挂载菜单与随之而来的托盘图标刷新（短暂隐藏再显示）。
#[cfg(target_os = "linux")]
static APPLIED_TRAY_STYLE: Mutex<Option<&'static str>> = Mutex::new(None);

pub fn show_main(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// `bilimusic.exe --mcp-proxy`：作为 MCP stdio 代理运行（读取发现文件，把 stdio 转发到本机 MCP 服务）。
pub fn run_mcp_proxy() {
    mcp::run_stdio_proxy();
}

fn emit(app: &tauri::AppHandle, event: &str, payload: serde_json::Value) {
    let _ = app.emit(event, payload);
}

/// v1.5.3：统一退出入口——标记 quitting、销毁桌面歌词窗、关闭托盘弹窗、清理 MCP 并退出进程。
///
/// 托盘菜单「退出」、托盘弹窗「退出应用」、SIGTERM / SIGINT、Linux 窗口管理器关闭请求
/// （Ubuntu dock 右键「退出」/ Alt+F4 / 注销会话）都走这里，确保进程真正结束而不是只隐藏窗口。
pub fn request_quit(app: &tauri::AppHandle) {
    if let Some(core) = app.try_state::<Core>() {
        core.quitting.store(true, Ordering::Relaxed);
    }
    crate::mini::destroy_lyric_window(app);
    crate::tray_popup::hide_tray_popup(app);
    if let Some(core) = app.try_state::<Core>() {
        crate::mcp::cleanup_on_exit(&core);
    }
    app.exit(0);
}

/// v1.5.2：构建托盘原生菜单（8 项，首项「打开托盘面板…」打开自绘托盘弹窗）。
pub fn build_tray_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let panel_i = MenuItem::with_id(app, "open-panel", "打开托盘面板…", true, None::<&str>)?;
    let show_i = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let play_i = MenuItem::with_id(app, "toggle-play", "播放 / 暂停", true, None::<&str>)?;
    let prev_i = MenuItem::with_id(app, "prev", "上一首", true, None::<&str>)?;
    let next_i = MenuItem::with_id(app, "next", "下一首", true, None::<&str>)?;
    let lyric_i = MenuItem::with_id(app, "toggle-lyric", "显示 / 隐藏桌面歌词", true, None::<&str>)?;
    let unlock_i = MenuItem::with_id(app, "unlock-lyric", "解锁桌面歌词", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    Menu::with_items(
        app,
        &[&panel_i, &show_i, &play_i, &prev_i, &next_i, &lyric_i, &unlock_i, &quit_i],
    )
}

/// v1.5.2：按托盘样式挂载 / 卸载原生菜单（仅 Linux 生效；Windows 始终保留原生菜单）。
///
/// - `native`：挂上 8 项原生菜单（GNOME 单击托盘图标弹出系统菜单）；
/// - `unified`：卸载菜单（GNOME 双击托盘图标走 Activate → Click Left、中键走
///   secondaryActivate → Click Middle，两者都会打开自绘托盘弹窗）。
///
/// v1.5.3：GNOME appindicator 扩展的 dbusMenu.js 在菜单未打开且根节点仍有子项时会把
/// LayoutUpdated 延后（_onSignal 里置 _flagLayoutUpdateRequired 直接 return），从 native 切到
/// unified 后扩展仍缓存着旧的 8 项菜单 → 用户点托盘看到的还是原生菜单。因此切换后调用
/// refresh_tray_menu_state() 让扩展销毁并重建 DBusMenu 客户端，立即拉取最新布局。
pub fn apply_tray_style(app: &tauri::AppHandle, style: &str) {
    #[cfg(target_os = "linux")]
    {
        let style = state::normalize_tray_style(style);
        // 已是目标样式：不重复 set_menu / 刷新图标（渲染层启动同步会重复调用）
        if APPLIED_TRAY_STYLE.lock().map(|g| *g == Some(style)).unwrap_or(false) {
            return;
        }
        let Some(tray) = app.tray_by_id("main-tray") else { return };
        if style == "native" {
            match build_tray_menu(app) {
                Ok(menu) => {
                    if let Err(e) = tray.set_menu(Some(menu)) {
                        eprintln!("[tray] 挂载原生菜单失败: {}", e);
                    }
                }
                Err(e) => eprintln!("[tray] 构建原生菜单失败: {}", e),
            }
        } else if let Err(e) = tray.set_menu(None::<Menu<tauri::Wry>>) {
            eprintln!("[tray] 卸载原生菜单失败: {}", e);
        }
        if let Ok(mut g) = APPLIED_TRAY_STYLE.lock() {
            *g = Some(style);
        }
        refresh_tray_menu_state(app);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (app, style);
    }
}

/// v1.5.3：让 GNOME 的 appindicator 扩展立刻重建 DBusMenu 客户端。
///
/// ubuntu-appindicators 的 dbusMenu.js 只在菜单处于打开态（Client.active=true）或根节点已无子项时
/// 才响应 LayoutUpdated；从「系统原生菜单」切到「统一弹窗」（卸载菜单）后，扩展会继续缓存旧的
/// 8 项菜单。把托盘图标状态短暂切到 Passive 再切回 Active：扩展 _updateStatus 里 visible
/// 由 true→false→true，notify::visible 触发 _updateMenu() 销毁并重建 DBusMenu.Client，
/// 重新拉取当前（unified 为空 / native 为新的 8 项）布局。
#[cfg(target_os = "linux")]
fn refresh_tray_menu_state(app: &tauri::AppHandle) {
    let Some(tray) = app.tray_by_id("main-tray") else { return };
    let _ = tray.set_visible(false);
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        if let Some(tray) = app2.tray_by_id("main-tray") {
            let _ = tray.set_visible(true);
        }
    });
}

pub fn run() {
    let builder = tauri::Builder::default()
        .register_uri_scheme_protocol("lm", |ctx, request| crate::local_music::lm_protocol(ctx.app_handle(), request))
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![commands::ipc_call])
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::path::PathBuf::from("."));
            let _ = std::fs::create_dir_all(&data_dir);
            let core = Core::new(data_dir);
            let port = proxy::start(core.clone());
            println!("[BiliMusic] local proxy listening on 127.0.0.1:{}", port);
            // 启动图标按持久化的主题设置取（读不到时用 Electron 的默认值 default / dark）
            let (theme_id, theme_mode) = crate::tray_popup::startup_theme(&core);
            // v1.5.2：托盘样式（"unified" 统一弹窗 / "native" 系统原生菜单），启动时读回
            let tray_style = core.tray_style();
            app.manage(core);

            // 主窗口：无边框 + 注入 window.electronAPI 兼容层（必须在页面脚本之前）+ 应用图标
            let mut main_builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("BiliMusic")
                .inner_size(1280.0, 800.0)
                .min_inner_size(1024.0, 640.0)
                .decorations(false)
                .initialization_script(include_str!("shim.js"));
            if let Some(ic) = crate::tray_popup::window_icon(&theme_id, &theme_mode) {
                main_builder = main_builder.icon(ic)?;
            }
            let win = main_builder.build()?;
            let _ = win.set_focus();

            // 托盘（v1.5.2：Linux 走 ksni 后端，可收到 Activate / secondaryActivate 事件；
            // Windows 保持原行为）。
            // Linux 的「统一弹窗」样式**不挂原生菜单**：GNOME 的 appindicator 扩展在菜单非空时
            // 单击只会弹原生菜单、双击才调用 Activate；不挂菜单后双击（Activate → Click Left）
            // 与中键（secondaryActivate → Click Middle）都会打开自绘托盘弹窗。
            // 「系统原生菜单」样式则挂上 8 项菜单，单击直接弹出系统菜单。
            let attach_menu = !cfg!(target_os = "linux") || tray_style == "native";
            // 托盘图标：主题化彩色成品（tray-<theme>-<mode>.png → 32×32），
            // 旧 tray.png 是纯白单色图（Electron 侧会重着色），Tauri 下直接用会「发白」，只作最后兜底。
            let tray_icon = crate::tray_popup::tray_icon(&theme_id, &theme_mode)
                .or_else(|| tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png")).ok());
            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .tooltip("BiliMusic")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let id = event.id().as_ref();
                    match id {
                        "open-panel" => {
                            crate::tray_popup::show_tray_popup_at_corner(app);
                        }
                        "show" => show_main(app),
                        "quit" => {
                            request_quit(app);
                        }
                        "toggle-play" | "prev" | "next" => {
                            emit(app, "tray:player-command", serde_json::json!(id));
                        }
                        "toggle-lyric" => {
                            commands::toggle_lyric(app);
                        }
                        "unlock-lyric" => {
                            commands::unlock_lyric(app);
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    let app = tray.app_handle();
                    match event {
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } => {
                            if cfg!(target_os = "linux") {
                                // Linux：ksni 的 activate → Click Left。
                                // 统一弹窗：切换自绘弹窗；原生菜单：双击图标时显示主窗口（单击由原生菜单接管）。
                                if crate::tray_popup::is_unified_style(app) {
                                    crate::tray_popup::toggle_tray_popup_at_corner(app);
                                } else {
                                    show_main(app);
                                    crate::tray_popup::hide_tray_popup(app);
                                }
                            } else {
                                show_main(app);
                                crate::tray_popup::hide_tray_popup(app);
                            }
                        }
                        TrayIconEvent::Click {
                            button: MouseButton::Middle,
                            button_state: MouseButtonState::Up,
                            ..
                        } => {
                            // Linux：GNOME 中键 → secondaryActivate → Click Middle，打开自绘托盘弹窗
                            if cfg!(target_os = "linux") {
                                crate::tray_popup::toggle_tray_popup_at_corner(app);
                            }
                        }
                        TrayIconEvent::Click {
                            button: MouseButton::Right,
                            button_state: MouseButtonState::Up,
                            rect,
                            ..
                        } => {
                            if cfg!(target_os = "linux") {
                                // Linux：ksni 不发右键事件（GNOME 右键由原生菜单接管），保留兜底
                                crate::tray_popup::toggle_tray_popup_at_corner(app);
                            } else {
                                crate::tray_popup::toggle_tray_popup(app, rect);
                            }
                        }
                        _ => {}
                    }
                });
            if attach_menu {
                let menu = build_tray_menu(app.handle())?;
                tray_builder = tray_builder.menu(&menu);
            }
            if let Some(ic) = tray_icon {
                tray_builder = tray_builder.icon(ic);
            }
            tray_builder.build(app)?;
            // v1.5.3：记录启动时已应用的托盘样式（启动时 attach_menu 与 tray_style 一致）
            #[cfg(target_os = "linux")]
            if let Ok(mut g) = APPLIED_TRAY_STYLE.lock() {
                *g = Some(state::normalize_tray_style(&tray_style));
            }

            // v1.5.3：SIGTERM / SIGINT → 完整退出（kill、systemd --user stop、会话注销都会先发 SIGTERM）。
            // 用 tokio 的 unix signal 监听（tokio 已启用 full features，不新增依赖）。
            #[cfg(unix)]
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    use tokio::signal::unix::{signal, SignalKind};
                    let mut sigterm = match signal(SignalKind::terminate()) {
                        Ok(s) => s,
                        Err(e) => {
                            eprintln!("[BiliMusic] 注册 SIGTERM 处理失败: {}", e);
                            return;
                        }
                    };
                    let mut sigint = match signal(SignalKind::interrupt()) {
                        Ok(s) => s,
                        Err(e) => {
                            eprintln!("[BiliMusic] 注册 SIGINT 处理失败: {}", e);
                            return;
                        }
                    };
                    tokio::select! {
                        _ = sigterm.recv() => eprintln!("[BiliMusic] 收到 SIGTERM，退出进程"),
                        _ = sigint.recv() => eprintln!("[BiliMusic] 收到 SIGINT，退出进程"),
                    }
                    request_quit(&handle);
                });
            }

            // 启动时预创建隐藏的托盘弹窗，第一次右键即可秒开
            crate::tray_popup::prewarm(app.handle());

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        let quitting = window
                            .app_handle()
                            .state::<Core>()
                            .quitting
                            .load(Ordering::Relaxed);
                        if !quitting {
                            // v1.5.3：Linux 下主窗口无边框 + 自绘标题栏，标题栏关闭按钮走 IPC
                            // `window:close`（隐藏到托盘，见 commands.rs）；能走到这里的是窗口管理器
                            // 发来的关闭请求——Ubuntu dock 右键「退出」（ubuntu-dock 的
                            // closeAllWindows() 对非 skip_taskbar 窗口逐个调 Meta.Window.delete()）、
                            // Alt+F4、会话注销。全部按「完全退出」处理，避免只隐藏窗口、进程残留。
                            #[cfg(target_os = "linux")]
                            {
                                let _ = api;
                                request_quit(window.app_handle());
                            }
                            #[cfg(not(target_os = "linux"))]
                            {
                                api.prevent_close();
                                let _ = window.hide();
                                crate::mini::on_main_window_activity(window.app_handle(), false);
                            }
                        }
                    }
                    WindowEvent::Focused(focused) => {
                        crate::mini::on_main_window_activity(window.app_handle(), *focused);
                    }
                    WindowEvent::Resized(_) => {
                        crate::mini::on_main_window_activity(window.app_handle(), false);
                    }
                    _ => {}
                }
            } else if window.label() == "tray-popup" {
                match event {
                    WindowEvent::Focused(false) => {
                        crate::tray_popup::on_popup_blur(window.app_handle());
                    }
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    _ => {}
                }
            }
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let core: Core = app_handle.state::<Core>().inner().clone();
            crate::mini::destroy_lyric_window(app_handle);
            crate::mcp::cleanup_on_exit(&core);
        }
    });
}

pub fn _unused_arc(_: Arc<()>) {}
