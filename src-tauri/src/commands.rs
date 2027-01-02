use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::state::{Core, BILI_API, BILI_PASSPORT, BILI_REFERER, BILI_UA};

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
        _ => false,
    }
}

#[tauri::command]
pub async fn ipc_call(app: AppHandle, channel: String, args: Vec<Value>) -> Result<Value, String> {
    dispatch(&app, &channel, &args).await
}

pub fn toggle_lyric(app: &AppHandle) {
    crate::mini::toggle_lyric(app)
}
pub fn unlock_lyric(app: &AppHandle) {
    crate::mini::unlock_lyric(app)
}

fn emit(app: &AppHandle, event: &str, payload: Value) {
    let _ = app.emit(event, payload);
}

async fn dispatch(app: &AppHandle, channel: &str, args: &[Value]) -> Result<Value, String> {
    let core: Core = app.state::<Core>().inner().clone();
    match channel {
        "app:get-version" => Ok(json!(env!("CARGO_PKG_VERSION"))),

        // v1.5.3：恢复初始设置——清理 data_dir 下的配置 / 凭证 / 本地状态文件。
        // 保留：migration-state.json（避免重复迁移提示）、WebView 的 localstorage/ 等数据目录
        // （renderer 已先清 localStorage，重载后由 WebView 写回自己的 SQLite）、
        // downloads/（用户下载的音频）、ffmpeg/（已下载的 ffmpeg）、update/。
        "app:reset-data" => {
            const RESET_FILES: &[&str] = &[
                "bili-cookies.json",
                "ai.json",
                "ai-learned.json",
                "user-profile.md",
                "webdav.json",
                "workbuddy.json",
                "trae.json",
                "tray-style.json",
                "media-keys-preference.json",
                "mcp-endpoint.json",
                "local-music-dirs.json",
                "lyric-window.json",
                "lyric-window-state.json",
                "renderer-persistent-store.json",
            ];
            // 先停掉正在运行的 MCP 服务（释放端口并移除本实例的端点发现文件）
            crate::mcp::cleanup_on_exit(&core);
            let mut removed: Vec<&str> = Vec::new();
            let mut failed: Vec<String> = Vec::new();
            for name in RESET_FILES {
                let path = core.data_dir.join(name);
                if !path.is_file() {
                    continue;
                }
                match std::fs::remove_file(&path) {
                    Ok(_) => removed.push(name),
                    Err(e) => failed.push(format!("{}（{}）", name, e)),
                }
            }
            // 内存里的托盘样式同步回默认 unified（文件已删，下次启动按缺省读回）
            if let Ok(mut g) = core.tray_style.lock() {
                *g = "unified".to_string();
            }
            crate::apply_tray_style(app, "unified");
            if failed.is_empty() {
                Ok(json!({
                    "ok": true,
                    "message": format!("已清除本机配置数据（{} 个文件）", removed.len())
                }))
            } else {
                Ok(json!({
                    "ok": false,
                    "message": format!("部分本机数据清理失败：{}", failed.join("、"))
                }))
            }
        }

        // ===== 窗口 =====
        "window:minimize" => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.minimize();
            }
            Ok(Value::Null)
        }
        "window:maximize" => {
            if let Some(w) = app.get_webview_window("main") {
                if w.is_maximized().unwrap_or(false) {
                    let _ = w.unmaximize();
                } else {
                    let _ = w.maximize();
                }
            }
            Ok(Value::Null)
        }
        "window:close" => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
            crate::mini::on_main_window_activity(app, false);
            Ok(Value::Null)
        }
        "window:isMaximized" => {
            let v = app
                .get_webview_window("main")
                .map(|w| w.is_maximized().unwrap_or(false) || w.is_fullscreen().unwrap_or(false))
                .unwrap_or(false);
            Ok(json!(v))
        }
        "window:toggle-fullscreen" => {
            if let Some(w) = app.get_webview_window("main") {
                let next = !w.is_fullscreen().unwrap_or(false);
                let _ = w.set_fullscreen(next);
                emit(app, "window:fullscreen-change", json!(next));
                emit(app, "window:maximized-change", json!(next || w.is_maximized().unwrap_or(false)));
            }
            Ok(Value::Null)
        }
        "window:isFullscreen" => {
            let v = app
                .get_webview_window("main")
                .map(|w| w.is_fullscreen().unwrap_or(false))
                .unwrap_or(false);
            Ok(json!(v))
        }
        "window:set-button-visibility" => Ok(Value::Null),

        // ===== 持久化存储 =====
        "persistent-storage:get" => {
            let key = arg_str(args, 0).unwrap_or_default();
            let store = core.read_store();
            Ok(store.get(&key).cloned().map(Value::String).unwrap_or(Value::Null))
        }
        "persistent-storage:set" => {
            let key = arg_str(args, 0).unwrap_or_default();
            let val = arg_str(args, 1).unwrap_or_default();
            let mut store = core.read_store();
            store.insert(key, val);
            core.write_store(&store);
            Ok(Value::Null)
        }
        "persistent-storage:remove" => {
            let key = arg_str(args, 0).unwrap_or_default();
            let mut store = core.read_store();
            store.remove(&key);
            core.write_store(&store);
            Ok(Value::Null)
        }

        // ===== 外部链接 =====
        "shell:open-external" => {
            if let Some(url) = arg_str(args, 0) {
                if url.starts_with("http://") || url.starts_with("https://") {
                    use tauri_plugin_opener::OpenerExt;
                    app.opener()
                        .open_url(url, None::<&str>)
                        .map_err(|e| e.to_string())?;
                }
            }
            Ok(Value::Null)
        }

        // ===== 原生确认框 =====
        "dialog:confirm" => {
            let opts = args.first().cloned().unwrap_or(Value::Null);
            let message = opts.get("message").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if message.is_empty() {
                return Ok(json!(false));
            }
            let detail = opts.get("detail").and_then(|v| v.as_str()).map(|s| s.to_string());
            use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
            let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
            let full_message = match detail {
                Some(d) if !d.is_empty() => format!("{}\n\n{}", message, d),
                _ => message,
            };
            let mut dlg = app
                .dialog()
                .message(full_message)
                .title("BiliMusic")
                .buttons(MessageDialogButtons::OkCancelCustom("确定".into(), "取消".into()));
            dlg = dlg.kind(tauri_plugin_dialog::MessageDialogKind::Info);
            dlg.show(move |ok| {
                let _ = tx.send(ok);
            });
            let ok = rx.await.unwrap_or(false);
            Ok(json!(ok))
        }

        "theme:apply-icon" => {
            let theme_id = arg_str(args, 0).unwrap_or_else(|| "default".to_string());
            let mode = arg_str(args, 1).unwrap_or_else(|| "dark".to_string());
            Ok(crate::tray_popup::apply_themed_icons(app, &theme_id, &mode))
        }

        // v1.5.2：Linux 托盘样式切换（"unified" 统一弹窗 / "native" 系统原生菜单）
        "tray:set-style" => {
            let style = crate::state::normalize_tray_style(&arg_str(args, 0).unwrap_or_default());
            core.set_tray_style(style);
            crate::apply_tray_style(app, style);
            Ok(json!({ "ok": true, "style": style }))
        }

        // ===== B 站 =====
        "bili:fetchBiliJson" => {
            let path = arg_str(args, 0).unwrap_or_default();
            let params = args.get(1).and_then(|v| v.as_object()).cloned();
            bili_fetch_json(&core, &path, params.as_ref()).await
        }
        "bili:getCookies" => {
            let c = core.read_cookies();
            let g = |k: &str| c.get(k).cloned().unwrap_or_default();
            let sess = g("SESSDATA");
            let jct = g("bili_jct");
            let uid = g("DedeUserID");
            let md5 = g("DedeUserID__ckMd5");
            Ok(json!({
                "isLoggedIn": !sess.is_empty() && !jct.is_empty() && !uid.is_empty(),
                "sessdata": sess,
                "biliJct": jct,
                "dedeUserId": uid,
                "dedeCkMd5": md5
            }))
        }
        "bili:setCookies" => {
            let p = args.first().cloned().unwrap_or(Value::Null);
            let mut c = core.read_cookies();
            if let Err(msg) = merge_cookie_payload(&mut c, &p) {
                return Ok(json!({ "success": false, "message": msg }));
            }
            core.write_cookies(&c);
            Ok(json!({ "success": true }))
        }
        "bili:logout" => {
            core.remove_cookies(&["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5"]);
            Ok(json!({ "success": true }))
        }
        "bili:qrGenerate" => bili_qr_generate(&core).await,
        "bili:qrPoll" => {
            let key = arg_str(args, 0).unwrap_or_default();
            bili_qr_poll(&core, &key).await
        }
        "bili:dealFavorite" => bili_deal_favorite(&core, args).await,
        "bili:openLoginWindow" => bili_open_login_window(app).await,
        "bili:getDefaultDownloadDir" => {
            let music = app.path().audio_dir().unwrap_or_else(|_| core.data_dir.clone());
            Ok(json!(music.join("BiliMusic").to_string_lossy().to_string()))
        }
        "bili:selectDownloadFolder" => {
            use tauri_plugin_dialog::DialogExt;
            let picked = app.dialog().file().set_title("选择下载位置").blocking_pick_folder();
            match picked {
                Some(fp) => match fp.into_path() {
                    Ok(p) => Ok(json!(p.to_string_lossy().to_string())),
                    Err(_) => Ok(Value::Null),
                },
                None => Ok(Value::Null),
            }
        }
        "bili:pathExists" => {
            let p = arg_str(args, 0).unwrap_or_default();
            let ok = is_valid_record_path(&p) && std::path::Path::new(&p).is_file();
            Ok(json!(ok))
        }
        "bili:openDownloadDir" => {
            let dir = arg_str(args, 0).unwrap_or_else(|| {
                core.data_dir.join("downloads").to_string_lossy().to_string()
            });
            let _ = std::fs::create_dir_all(&dir);
            use tauri_plugin_opener::OpenerExt;
            let _ = app.opener().open_path(dir, None::<&str>);
            Ok(json!({ "success": true }))
        }
        "bili:openRecordFile" => {
            let p = arg_str(args, 0).unwrap_or_default();
            if !is_valid_record_path(&p) {
                return Ok(json!({ "success": false, "message": "路径不合法" }));
            }
            use tauri_plugin_opener::OpenerExt;
            match app.opener().open_path(p, None::<&str>) {
                Ok(_) => Ok(json!({ "success": true })),
                Err(e) => Ok(json!({ "success": false, "message": e.to_string() })),
            }
        }
        "bili:showRecordInFolder" => {
            let p = arg_str(args, 0).unwrap_or_default();
            if !is_valid_record_path(&p) {
                return Ok(json!({ "success": false }));
            }
            use tauri_plugin_opener::OpenerExt;
            let _ = app.opener().reveal_item_in_dir(p);
            Ok(json!({ "success": true }))
        }

        // ===== B 站下载 =====
        "bili:downloadAudio" => crate::bili_dl::download_audio(app, &core, args).await,
        "bili:downloadVideo" => crate::bili_dl::download_video(app, &core, args).await,

        // ===== ffmpeg 管理 =====
        "ffmpeg:status" => {
            let res_dir = app.path().resource_dir().unwrap_or_else(|_| core.data_dir.clone());
            Ok(crate::ffmpeg::status_json(&core, &res_dir))
        }
        "ffmpeg:download" => {
            let res_dir = app.path().resource_dir().unwrap_or_else(|_| core.data_dir.clone());
            match crate::ffmpeg::download(app, &core, &res_dir).await {
                Ok(status) => Ok(json!({ "ok": true, "message": "ffmpeg 下载完成", "status": status })),
                Err(e) => Ok(json!({
                    "ok": false,
                    "message": e,
                    "status": crate::ffmpeg::status_json(&core, &res_dir)
                })),
            }
        }
        "ffmpeg:detect-path" => {
            let res_dir = app.path().resource_dir().unwrap_or_else(|_| core.data_dir.clone());
            match crate::ffmpeg::detect_path(app, &core, &res_dir).await {
                Ok(status) => {
                    let path = status.get("path").cloned().unwrap_or(Value::Null);
                    let version = status.get("version").cloned().unwrap_or(Value::Null);
                    Ok(json!({
                        "ok": true,
                        "message": "已检测到系统 PATH 中的 ffmpeg",
                        "path": path,
                        "version": version,
                        "status": status
                    }))
                }
                Err(e) => Ok(json!({
                    "ok": false,
                    "message": e,
                    "status": crate::ffmpeg::status_json(&core, &res_dir)
                })),
            }
        }
        "ffmpeg:reset" => {
            let res_dir = app.path().resource_dir().unwrap_or_else(|_| core.data_dir.clone());
            match crate::ffmpeg::reset(&core, &res_dir) {
                Ok(status) => Ok(json!({ "ok": true, "message": "已清除", "status": status })),
                Err(e) => Ok(json!({ "ok": false, "message": e })),
            }
        }

        // ===== 更新器（Rust 版：GitHub API 检查 + 变体匹配安装包 + 静默安装） =====
        "updater:renderer-ready" => {
            // 启动 10 秒后静默检查一次（与 Electron 同节奏；只在有新版时发事件）
            let app2 = app.clone();
            let core2 = core.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                crate::update::check(&app2, &core2, false).await;
            });
            Ok(Value::Null)
        }
        "updater:apply-now" => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.eval("window.location.reload()");
            }
            Ok(Value::Null)
        }
        "updater:quit-and-install" => crate::update::quit_and_install(app, &core),
        "updater:check" => {
            crate::update::check(app, &core, true).await;
            Ok(Value::Null)
        }

        _ => {
            if let Some(r) = crate::lyrics::handle(app, &core, channel, args).await {
                return r;
            }
            if let Some(r) = crate::local_music::handle(app, &core, channel, args).await {
                return r;
            }
            if let Some(r) = crate::extras::handle(app, &core, channel, args).await {
                return r;
            }
            if let Some(r) = crate::media::handle(app, &core, channel, args).await {
                return r;
            }
            if let Some(r) = crate::mini::handle(app, &core, channel, args).await {
                return r;
            }
            if let Some(r) = crate::mv_export::handle(app, &core, channel, args).await {
                return r;
            }
            if let Some(r) = crate::mcp::handle(app, &core, channel, args).await {
                return r;
            }
            if let Some(r) = crate::workbuddy::handle(app, &core, channel, args).await {
                return r;
            }
            if let Some(r) = crate::trae::handle(app, &core, channel, args).await {
                return r;
            }
            if let Some(r) = crate::migration::handle(app, &core, channel, args).await {
                return r;
            }
            Err(format!("未实现的 IPC 通道：{}", channel))
        }
    }
}

fn is_valid_record_path(p: &str) -> bool {
    if p.is_empty() || p.contains('\0') {
        return false;
    }
    let path = std::path::Path::new(p);
    if !path.is_absolute() {
        return false;
    }
    !p.split(['/', '\\']).any(|seg| seg == "..")
}

pub(crate) fn semver_gt(a: &str, b: &str) -> bool {
    fn parse(s: &str) -> (Vec<u64>, String) {
        let s = s.trim_start_matches('v');
        let (main, pre) = match s.split_once('-') {
            Some((m, p)) => (m, p.to_string()),
            None => (s, String::new()),
        };
        let nums = main.split('.').map(|x| x.parse::<u64>().unwrap_or(0)).collect();
        (nums, pre)
    }
    let (an, ap) = parse(a);
    let (bn, bp) = parse(b);
    for i in 0..an.len().max(bn.len()) {
        let x = an.get(i).copied().unwrap_or(0);
        let y = bn.get(i).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    match (ap.is_empty(), bp.is_empty()) {
        (true, false) => true,
        (false, true) => false,
        _ => ap > bp,
    }
}

fn rewrite_cdn_urls(core: &Core, v: Value) -> Value {
    fn walk(core: &Core, v: Value) -> Value {
        match v {
            Value::String(s) => {
                if s.starts_with("http://") || s.starts_with("https://") {
                    if let Ok(u) = url::Url::parse(&s) {
                        if let Some(host) = u.host_str() {
                            let h = host.to_ascii_lowercase();
                            let is_cdn = [".hdslb.com", ".bilivideo.com", ".bilivideo.cn", ".akamaized.net", ".szbdyd.com", ".biliapi.net"]
                                .iter()
                                .any(|suf| h.ends_with(suf));
                            if is_cdn {
                                return Value::String(core.proxy_url(&s));
                            }
                        }
                    }
                }
                Value::String(s)
            }
            Value::Array(arr) => Value::Array(arr.into_iter().map(|x| walk(core, x)).collect()),
            Value::Object(map) => {
                let mut out = serde_json::Map::new();
                for (k, val) in map {
                    out.insert(k, walk(core, val));
                }
                Value::Object(out)
            }
            other => other,
        }
    }
    walk(core, v)
}

pub fn unwrap_proxy_url(core: &Core, u: &str) -> String {
    // 兼容旧格式 `u=<encoded>` 与带 token 的新格式 `u=<encoded>&t=<token>`：
    // 直接按 URL 解析取 `u` 参数，token 自动被忽略。
    let port = core.proxy_port.load(std::sync::atomic::Ordering::Relaxed);
    if let Ok(parsed) = url::Url::parse(u) {
        if parsed.scheme() == "http"
            && parsed.host_str() == Some("127.0.0.1")
            && parsed.port() == Some(port)
            && parsed.path() == "/proxy"
        {
            for (k, v) in parsed.query_pairs() {
                if k == "u" {
                    return v.into_owned();
                }
            }
        }
    }
    u.to_string()
}

async fn bili_fetch_json(core: &Core, path: &str, params: Option<&serde_json::Map<String, Value>>) -> Result<Value, String> {
    let mut url = url::Url::parse(&format!("{}{}", BILI_API, path)).map_err(|e| e.to_string())?;
    if let Some(p) = params {
        {
            let mut qp = url.query_pairs_mut();
            for (k, v) in p {
                if v.is_null() {
                    continue;
                }
                let s = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                qp.append_pair(k, &s);
            }
        }
    }
    let mut rb = core
        .http
        .get(url.as_str())
        .header("Referer", BILI_REFERER)
        .header("User-Agent", BILI_UA);
    let ck = core.cookie_header();
    if !ck.is_empty() {
        rb = rb.header("Cookie", ck);
    }
    let resp = rb.send().await.map_err(|e| format!("B站请求失败：{}", e))?;
    let status = resp.status().as_u16();
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if status != 200 || (!ct.is_empty() && !ct.contains("application/json") && !ct.contains("text/json")) {
        return Err(format!("B站接口返回异常（HTTP {}），可能触发风控或登录失效，请重新登录后重试", status));
    }
    let data: Value = serde_json::from_str(&text)
        .map_err(|_| "B站接口返回非 JSON 数据，可能触发风控或登录失效，请重新登录后重试".to_string())?;
    let code = data.get("code").and_then(|c| c.as_i64()).unwrap_or(-1);
    if code != 0 {
        let msg = data.get("message").and_then(|m| m.as_str()).unwrap_or("未知错误");
        return Err(format!("B站接口错误（{}）：{}", code, msg));
    }
    let payload = data.get("data").cloned().unwrap_or(Value::Null);
    Ok(rewrite_cdn_urls(core, payload))
}

async fn bili_qr_generate(core: &Core) -> Result<Value, String> {
    let url = format!("{}/x/passport-login/web/qrcode/generate", BILI_PASSPORT);
    let resp = core
        .http
        .get(&url)
        .header("Referer", format!("{}/login", BILI_PASSPORT))
        .header("User-Agent", BILI_UA)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let data: Value = resp.json().await.map_err(|e| e.to_string())?;
    let code = data.get("code").and_then(|c| c.as_i64()).unwrap_or(-1);
    if code != 0 {
        let msg = data.get("message").and_then(|m| m.as_str()).unwrap_or("未知错误");
        return Err(format!("Bilibili API Error [{}]: {}", code, msg));
    }
    let d = data.get("data").cloned().unwrap_or(Value::Null);
    Ok(json!({
        "url": d.get("url").and_then(|v| v.as_str()).unwrap_or(""),
        "qrcodeKey": d.get("qrcode_key").and_then(|v| v.as_str()).unwrap_or("")
    }))
}

async fn bili_qr_poll(core: &Core, qrcode_key: &str) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(BILI_UA)
        .build()
        .map_err(|e| e.to_string())?;
    let url = format!(
        "{}/x/passport-login/web/qrcode/poll?qrcode_key={}",
        BILI_PASSPORT,
        urlencoding::encode(qrcode_key)
    );
    let resp = client
        .get(&url)
        .header("Referer", format!("{}/login", BILI_PASSPORT))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let set_cookies: Vec<String> = resp
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|v| v.to_str().ok().map(|s| s.to_string()))
        .collect();
    if (status == 301 || status == 302) && !set_cookies.is_empty() {
        let mut jar = core.read_cookies();
        for c in &set_cookies {
            if let Some((name, value)) = parse_set_cookie(c) {
                jar.insert(name, value);
            }
        }
        core.write_cookies(&jar);
        let location = resp
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        return Ok(json!({ "code": 0, "status": 0, "message": "登录成功", "url": location }));
    }
    let text = resp.text().await.map_err(|e| e.to_string())?;
    let data: Value = match serde_json::from_str(&text) {
        Ok(d) => d,
        Err(_) => return Ok(json!({ "code": -1, "status": -1, "message": "unknown", "url": "" })),
    };
    let d = data.get("data");
    let code = d
        .and_then(|x| x.get("code"))
        .and_then(|v| v.as_i64())
        .or_else(|| data.get("code").and_then(|v| v.as_i64()))
        .unwrap_or(-1);
    let message = d
        .and_then(|x| x.get("message"))
        .and_then(|v| v.as_str())
        .or_else(|| data.get("message").and_then(|v| v.as_str()))
        .unwrap_or("");
    let url = d.and_then(|x| x.get("url")).and_then(|v| v.as_str()).unwrap_or("");
    Ok(json!({ "code": code, "status": code, "message": message, "url": url }))
}

fn parse_set_cookie(c: &str) -> Option<(String, String)> {
    let pair = c.split(';').next()?;
    let mut it = pair.splitn(2, '=');
    let name = it.next()?.trim().to_string();
    let value = it.next().unwrap_or("").trim().to_string();
    if name.is_empty() {
        None
    } else {
        Some((name, value))
    }
}

/// v1.5.3：把备份里的 B 站登录凭证写入 Cookie jar。
///
/// 只要求 sessdata 非空；DedeUserID / bili_jct / DedeUserID__ckMd5 为空时跳过——
/// 不写空串、不覆盖 jar 里已有值。备份缺 DedeUserID 时 renderer 会先只写 SESSDATA，
/// 再通过 nav 接口补全 mid，所以这里不能因为缺 uid 就整包拒绝。
fn merge_cookie_payload(jar: &mut std::collections::HashMap<String, String>, p: &Value) -> Result<(), String> {
    let field = |k: &str| p.get(k).and_then(|v| v.as_str()).map(|s| s.trim()).unwrap_or("");
    let sess = field("sessdata");
    if sess.is_empty() {
        return Err("备份中的登录凭证不完整".to_string());
    }
    jar.insert("SESSDATA".to_string(), sess.to_string());
    for (key, name) in [
        ("biliJct", "bili_jct"),
        ("dedeUserId", "DedeUserID"),
        ("dedeCkMd5", "DedeUserID__ckMd5"),
    ] {
        let v = field(key);
        if !v.is_empty() {
            jar.insert(name.to_string(), v.to_string());
        }
    }
    Ok(())
}

#[cfg(test)]
mod cookie_payload_tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn sessdata_only_is_accepted_and_empty_fields_are_skipped() {
        let mut jar = HashMap::new();
        let p = json!({ "sessdata": "abc123", "biliJct": "", "dedeUserId": "", "dedeCkMd5": "" });
        assert!(merge_cookie_payload(&mut jar, &p).is_ok());
        assert_eq!(jar.get("SESSDATA").map(|s| s.as_str()), Some("abc123"));
        assert!(!jar.contains_key("DedeUserID"));
        assert!(!jar.contains_key("bili_jct"));
        assert!(!jar.contains_key("DedeUserID__ckMd5"));
    }

    #[test]
    fn empty_sessdata_keeps_failure_message_and_leaves_jar_untouched() {
        let mut jar = HashMap::new();
        jar.insert("SESSDATA".to_string(), "old".to_string());
        let p = json!({ "sessdata": "", "dedeUserId": "42" });
        let err = merge_cookie_payload(&mut jar, &p).unwrap_err();
        assert_eq!(err, "备份中的登录凭证不完整");
        assert_eq!(jar.get("SESSDATA").map(|s| s.as_str()), Some("old"));
        assert!(!jar.contains_key("DedeUserID"));
    }

    #[test]
    fn full_payload_writes_all_fields() {
        let mut jar = HashMap::new();
        let p = json!({ "sessdata": "s", "biliJct": "j", "dedeUserId": "100", "dedeCkMd5": "m" });
        assert!(merge_cookie_payload(&mut jar, &p).is_ok());
        assert_eq!(jar.get("SESSDATA").map(|s| s.as_str()), Some("s"));
        assert_eq!(jar.get("bili_jct").map(|s| s.as_str()), Some("j"));
        assert_eq!(jar.get("DedeUserID").map(|s| s.as_str()), Some("100"));
        assert_eq!(jar.get("DedeUserID__ckMd5").map(|s| s.as_str()), Some("m"));
    }

    #[test]
    fn empty_uid_does_not_overwrite_existing_dedeuserid() {
        let mut jar = HashMap::new();
        jar.insert("DedeUserID".to_string(), "777".to_string());
        let p = json!({ "sessdata": "new", "dedeUserId": "" });
        assert!(merge_cookie_payload(&mut jar, &p).is_ok());
        assert_eq!(jar.get("SESSDATA").map(|s| s.as_str()), Some("new"));
        assert_eq!(jar.get("DedeUserID").map(|s| s.as_str()), Some("777"));
    }
}

async fn bili_deal_favorite(core: &Core, args: &[Value]) -> Result<Value, String> {
    let rid = arg_str(args, 0).unwrap_or_default();
    let add: Vec<String> = args
        .get(1)
        .and_then(|v| v.as_array())
        .map(|a| a.iter().map(|x| x.to_string().trim_matches('"').to_string()).collect())
        .unwrap_or_default();
    let del: Vec<String> = args
        .get(2)
        .and_then(|v| v.as_array())
        .map(|a| a.iter().map(|x| x.to_string().trim_matches('"').to_string()).collect())
        .unwrap_or_default();
    let jct = core.read_cookies().get("bili_jct").cloned().unwrap_or_default();
    if jct.is_empty() {
        return Err("未检测到 B站登录态（bili_jct 为空），请重新登录后再收藏".into());
    }
    let body = format!(
        "rid={}&type=2&add_media_ids={}&del_media_ids={}&csrf={}&platform=web&eab_x=2&ga=1&gaia_source=web_normal",
        urlencoding::encode(&rid),
        urlencoding::encode(&add.join(",")),
        urlencoding::encode(&del.join(",")),
        urlencoding::encode(&jct)
    );
    let mut rb = core
        .http
        .post(format!("{}/x/v3/fav/resource/deal", BILI_API))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Referer", BILI_REFERER)
        .header("User-Agent", BILI_UA)
        .body(body);
    let ck = core.cookie_header();
    if !ck.is_empty() {
        rb = rb.header("Cookie", ck);
    }
    let resp = rb.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let ct = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if status != 200 || (!ct.is_empty() && !ct.contains("application/json") && !ct.contains("text/json")) {
        return Err(format!("B站接口返回异常（HTTP {}），可能触发风控或登录失效，请重新登录后重试", status));
    }
    let data: Value = serde_json::from_str(&text).map_err(|_| "B站接口返回非 JSON 数据".to_string())?;
    let code = data.get("code").and_then(|c| c.as_i64()).unwrap_or(-1);
    if code != 0 {
        let msg = data.get("message").and_then(|m| m.as_str()).unwrap_or("未知错误");
        return Err(format!("B站接口错误（{}）：{}", code, msg));
    }
    Ok(json!({ "code": 0, "message": "ok" }))
}

async fn bili_open_login_window(app: &AppHandle) -> Result<Value, String> {
    use tauri::WebviewUrl;
    if let Some(w) = app.get_webview_window("login") {
        let _ = w.set_focus();
    } else {
        tauri::WebviewWindowBuilder::new(app, "login", WebviewUrl::External("https://passport.bilibili.com/login".parse().unwrap()))
            .title("B站登录")
            .inner_size(420.0, 648.0)
            .min_inner_size(380.0, 560.0)
            .user_agent(BILI_UA)
            .build()
            .map_err(|e| e.to_string())?;
    }
    let core: Core = app.state::<Core>().inner().clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
    {
        let mut l = core.login.lock().unwrap();
        l.resolve = Some(tx);
    }
    // 轮询 WebView2 的 cookie 罐：SESSDATA 出现即视为登录成功
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let start = std::time::Instant::now();
        loop {
            if start.elapsed().as_secs() > 300 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let Some(w) = app2.get_webview_window("login") else { break };
            let cookies = match w.cookies() {
                Ok(c) => c,
                Err(_) => continue,
            };
            let mut jar = core.read_cookies();
            let mut got_sess = false;
            for c in &cookies {
                let name = c.name().to_string();
                let value = c.value().to_string();
                if name == "SESSDATA" && !value.is_empty() {
                    got_sess = true;
                }
                if ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5"].contains(&name.as_str()) {
                    jar.insert(name, value);
                }
            }
            if got_sess {
                core.write_cookies(&jar);
                let _ = w.close();
                let r = core.login.lock().unwrap().resolve.take();
                if let Some(r) = r {
                    let _ = r.send(true);
                }
                return;
            }
        }
        if let Some(w) = app2.get_webview_window("login") {
            let _ = w.close();
        }
        let r = core.login.lock().unwrap().resolve.take();
        if let Some(r) = r {
            let _ = r.send(false);
        }
    });
    let ok = rx.await.unwrap_or(false);
    Ok(json!(ok))
}
