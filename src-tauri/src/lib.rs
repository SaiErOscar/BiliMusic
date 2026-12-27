mod bili_dl;
mod commands;
mod extras;
mod ffmpeg;
mod local_music;
mod lyrics;
mod mcp;
mod media;
mod mini;
mod mv_export;
mod proxy;
mod state;
mod update;

use std::sync::atomic::Ordering;
use std::sync::Arc;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use state::Core;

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
            app.manage(core);

            // 主窗口：无边框 + 注入 window.electronAPI 兼容层（必须在页面脚本之前）
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("BiliMusic")
                .inner_size(1280.0, 800.0)
                .min_inner_size(1024.0, 640.0)
                .decorations(false)
                .initialization_script(include_str!("shim.js"))
                .build()?;
            let _ = win.set_focus();

            // 托盘
            let show_i = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let play_i = MenuItem::with_id(app, "toggle-play", "播放 / 暂停", true, None::<&str>)?;
            let prev_i = MenuItem::with_id(app, "prev", "上一首", true, None::<&str>)?;
            let next_i = MenuItem::with_id(app, "next", "下一首", true, None::<&str>)?;
            let lyric_i = MenuItem::with_id(app, "toggle-lyric", "显示 / 隐藏桌面歌词", true, None::<&str>)?;
            let unlock_i = MenuItem::with_id(app, "unlock-lyric", "解锁桌面歌词", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &play_i, &prev_i, &next_i, &lyric_i, &unlock_i, &quit_i])?;
            let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
            let _ = TrayIconBuilder::with_id("main-tray")
                .icon(icon)
                .tooltip("BiliMusic")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let id = event.id().as_ref();
                    match id {
                        "show" => show_main(app),
                        "quit" => {
                            app.state::<Core>().quitting.store(true, Ordering::Relaxed);
                            crate::mini::destroy_lyric_window(app);
                            crate::mcp::cleanup_on_exit(&app.state::<Core>());
                            app.exit(0);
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
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;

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
                            api.prevent_close();
                            let _ = window.hide();
                            crate::mini::on_main_window_activity(window.app_handle(), false);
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
