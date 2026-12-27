# BiliMusic Rust (Tauri 2) 主进程移植契约

目标：用 Rust 重写 Electron 主进程（`electron/*.ts`），渲染层（`src/`）复用现有 React 构建产物（`dist/`）。
渲染层通过注入的 `src-tauri/src/shim.js` 得到与 Electron preload 同形状的 `window.electronAPI`，
所有调用最终进入 Rust 的 `ipc_call(channel, args)` 分发器（`src-tauri/src/commands.rs`）。

## 模块边界

每个模块是一个独立文件 `src-tauri/src/<module>.rs`，实现统一入口：

```rust
use serde_json::Value;
use tauri::AppHandle;
use crate::state::Core;

pub async fn handle(app: &AppHandle, core: &Core, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match channel {
        "lyrics:search" => Some(lyrics_search(core, args).await),
        _ => None,
    }
}
```

- 只改自己负责的模块文件；`commands.rs` / `lib.rs` / `Cargo.toml` 由 lead 维护（需要新 crate 时在报告里说明）。
- `commands.rs` 的 `dispatch` 已按顺序调用各模块的 `handle`，返回 `Some(...)` 即结束。
- 通道名与参数顺序严格照抄 `electron/preload.cjs` 与对应 `ipcMain.handle(...)`（args 是位置参数数组）。
- 事件：`use tauri::Emitter; let _ = app.emit("event-name", payload);`，事件名与 Electron `webContents.send(...)` 一致。
- 错误返回 `Err(String)`（中文用户可读文案），渲染层会变成 Error.message。

## Core（`state.rs`）

- `core.data_dir`：`%APPDATA%\com.saieroscar.bilimusic`（先建目录）
- `core.http`：reqwest Client（30s 超时，UA=BILI_UA）
- `core.http_long`：无总时长限制的流式 Client（下载/代理用）
- `core.read_store()/write_store()`：`renderer-persistent-store.json`（字符串 KV）
- `core.read_cookies()/write_cookies()/cookie_header()/set_cookie()/remove_cookies()`：B 站 Cookie 罐（JSON 文件）
- `core.proxy_base()`：`http://127.0.0.1:<port>`，本地流式代理（`/proxy?u=<urlencoded>`，Rust 补 Referer/UA/Cookie + CORS）
- `crate::commands::unwrap_proxy_url(core, url)`：把被 `fetchBiliJson` 重写过的代理 URL 还原成上游 URL
- `core.scan_cancel`：本地音乐扫描取消标志；`core.mini`：桌面歌词窗状态；`core.mcp`：MCP 状态；`core.ffmpeg`：ffmpeg 状态

## 关键约定

1. **CDN URL 重写**：`bili:fetchBiliJson` 返回值里 `.hdslb.com/.bilivideo.com/.bilivideo.cn/.akamaized.net/.szbdyd.com/.biliapi.net` 的 URL 已被重写为本地代理 URL。
   下载命令收到的 `audioUrl/videoUrl` 可能是代理 URL，先 `unwrap_proxy_url` 还原再请求。
2. **日志**：`eprintln!("[module] ...")` / `println!`。
3. **Tauri 窗口**：`app.get_webview_window("main")`（主窗）、`"login"`、`"mini"`（桌面歌词窗）、`"tray-popup"`、`"color-picker"`。
4. **数据目录**：持久化/配置/缓存都放 `core.data_dir` 下（不要写 C 盘用户目录以外的地方）。
5. **不加新依赖**除非确有必要；能复用 `serde_json / reqwest / tokio / url / base64 / sha2 / hex / flate2 / uuid / percent-encoding / axum / futures-util` 就复用。
6. **编译验证**：`cd src-tauri && cargo check`（需先装好 VS Build Tools 的 MSVC 链接器，lead 负责）。
7. 现有 Electron 实现是唯一行为参考（`electron/*.ts`），渲染层调用方见 `src/platform/electron.ts` 与 `src/services/*`。

## 已分配模块

| 模块 | 通道前缀 | Electron 参考 |
|---|---|---|
| `lyrics.rs` | `lyrics:*` | `electron/lyricsApi.ts` |
| `local_music.rs` | `localMusic:*`、`lm` 协议 | `electron/localMusic.ts` |
| `extras.rs` | `ai:*`、`profile:*`、`webdav:*`、`backup:*`、`playlist:*`、`autostart:*` | `electron/ai.ts`、`profile.ts`、`webdav.ts`、`backup.ts`、`playlistFile.ts`、`autostart.ts` |
| `media.rs` | `system-fonts:*`、`color-picker:*`、`mediaKeys:*`、`theme:apply-icon` | `electron/systemFonts.ts`、`colorPicker.ts`、`mediaKeys.ts` |
| `mini.rs` | `mini:*`、`tray:*` | `electron/miniWindows.ts`、`lyricWindowState.ts`、`main.ts` 托盘部分 |
| `mv_export.rs` | `mv:*` | `electron/mvExport.ts`、`spectrum.ts`、`encoders.ts` |
| `mcp.rs` | `mcp:*` | `electron/mcpServer.ts` |
| `bili.rs`（lead） | `bili:*` | `electron/biliApi.ts` |
| `ffmpeg.rs`（lead） | `ffmpeg:*` | 新功能（Electron 参考子代理的 `electron/ffmpeg.ts`） |

