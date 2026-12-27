//! v1.4.20 外部 Agent 接入：MCP 服务端（仅本机回环）+ stdio 代理。
//! 移植自 `electron/mcpServer.ts` 与 `mcp/bilimusic-mcp.cjs`。
//!
//! 结构（与 Electron 版一致）：
//! - 主进程起一个 127.0.0.1 的 HTTP 服务，POST /mcp 接收 JSON-RPC（MCP 协议）。
//! - 每次启动生成一次性 token（24 字节 hex），写入 `<data_dir>/mcp-endpoint.json`；
//!   `bilimusic.exe --mcp-proxy` 读取该文件，把 stdio 行转发到这里。
//! - 工具清单与执行都在渲染层：渲染层通过 mcp:publish-tools 发布工具，通过
//!   mcp:invoke 接收调用、执行 assistantExecutor 后 mcp:respond 返回。
//! - 设置开关由渲染层调 mcp:configure 控制；关闭时立即关掉服务并删除发现文件。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

use crate::state::Core;

/// 等待渲染层回传工具结果的最长时间（Electron `CALL_TIMEOUT_MS = 120000`）。
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
/// 请求体大小上限（Electron `MAX_BODY = 2MB`）。
const MAX_BODY: usize = 2 * 1024 * 1024;
/// 发现文件名（位于 `core.data_dir` 下）。
const ENDPOINT_FILE: &str = "mcp-endpoint.json";
/// 运行中 MCP 服务对外声明的版本（与 Electron `app.getVersion()` 对应）。
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Default)]
pub struct McpState {
    pub enabled: bool,
    pub port: u16,
    pub token: String,
    pub tools: Value,
}

/// 一次已启动服务的句柄（放在进程级运行态里，不进 `core.mcp`）。
struct ServerHandle {
    port: u16,
    shutdown: Option<oneshot::Sender<()>>,
    task: tauri::async_runtime::JoinHandle<()>,
}

#[derive(Default)]
struct RuntimeInner {
    server: Option<ServerHandle>,
    last_error: String,
    /// 启动代际：stop 时自增，让仍在 bind 的旧启动作废并关闭自己的监听。
    gen: u64,
}

struct Runtime {
    /// 串行化 configure 的启动/停止（并发去重）。
    ops: tokio::sync::Mutex<()>,
    inner: Mutex<RuntimeInner>,
    /// 在途的工具调用：id -> 等待渲染层 mcp:respond 的 oneshot。
    pending: Mutex<HashMap<String, oneshot::Sender<Value>>>,
}

fn runtime() -> &'static Runtime {
    static RT: OnceLock<Runtime> = OnceLock::new();
    RT.get_or_init(|| Runtime {
        ops: tokio::sync::Mutex::new(()),
        inner: Mutex::new(RuntimeInner::default()),
        pending: Mutex::new(HashMap::new()),
    })
}

/// 每次启动用的一次性 token：24 字节随机数的 hex（48 字符）。
fn new_token() -> String {
    let a = *uuid::Uuid::new_v4().as_bytes();
    let b = *uuid::Uuid::new_v4().as_bytes();
    let mut bytes = [0u8; 24];
    bytes[..16].copy_from_slice(&a);
    bytes[16..].copy_from_slice(&b[..8]);
    hex::encode(bytes)
}

fn endpoint_path(core: &Core) -> std::path::PathBuf {
    core.data_dir.join(ENDPOINT_FILE)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn set_last_error(msg: String) {
    runtime().inner.lock().unwrap().last_error = msg;
}

fn status_json(core: &Core) -> Value {
    let rt = runtime();
    let (running, port, last_error) = {
        let inner = rt.inner.lock().unwrap();
        match &inner.server {
            Some(s) => (true, s.port, inner.last_error.clone()),
            None => (false, 0, inner.last_error.clone()),
        }
    };
    let tool_count = {
        let st = core.mcp.lock().unwrap();
        st.tools.as_array().map(|a| a.len()).unwrap_or(0)
    };
    let mut m = serde_json::Map::new();
    m.insert("running".into(), json!(running));
    m.insert("port".into(), json!(port));
    m.insert("toolCount".into(), json!(tool_count));
    m.insert(
        "endpointFile".into(),
        json!(endpoint_path(core).to_string_lossy().to_string()),
    );
    if !last_error.is_empty() {
        m.insert("error".into(), json!(last_error));
    }
    Value::Object(m)
}

fn write_endpoint(core: &Core, port: u16, token: &str) -> Result<(), String> {
    let file = endpoint_path(core);
    let _ = std::fs::create_dir_all(&core.data_dir);
    let body = json!({
        "port": port,
        "token": token,
        "pid": std::process::id(),
        "app": "BiliMusic",
        "version": APP_VERSION,
        "updatedAt": now_ms(),
    });
    let text = serde_json::to_string_pretty(&body).map_err(|e| e.to_string())?;
    std::fs::write(&file, text).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// 删除发现文件。带 `expect_token` 时先确认文件仍属于本次实例，避免误删另一实例写入的端点。
fn remove_endpoint(core: &Core, expect_token: Option<&str>) {
    let file = endpoint_path(core);
    if let Some(exp) = expect_token {
        if let Ok(raw) = std::fs::read_to_string(&file) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(tok) = v.get("token").and_then(|t| t.as_str()) {
                    if tok != exp {
                        return;
                    }
                }
            }
        }
    }
    let _ = std::fs::remove_file(&file);
}

// ============================================================================
// HTTP / JSON-RPC（MCP）服务端
// ============================================================================

struct ServerCtx {
    app: AppHandle,
    core: Core,
    /// 本实例启动时生成的一次性 token（鉴权用）。
    token: String,
}

fn json_response(status: StatusCode, body: &Value) -> Response {
    let text = serde_json::to_string(body).unwrap_or_else(|_| "{}".to_string());
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CONTENT_LENGTH, text.len().to_string())
        .body(Body::from(text))
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "err").into_response())
}

fn accepted_response() -> Response {
    Response::builder()
        .status(StatusCode::ACCEPTED)
        .body(Body::empty())
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "err").into_response())
}

/// 所有路径/方法的统一入口：GET /health、POST /mcp，其余 404。
async fn http_entry(State(ctx): State<Arc<ServerCtx>>, req: Request) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    if method == Method::GET && path == "/health" {
        return json_response(
            StatusCode::OK,
            &json!({ "ok": true, "name": "BiliMusic", "version": APP_VERSION }),
        );
    }
    if method != Method::POST || path != "/mcp" {
        return json_response(StatusCode::NOT_FOUND, &json!({ "error": "not found" }));
    }
    let auth = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if ctx.token.is_empty() || auth != format!("Bearer {}", ctx.token) {
        return json_response(StatusCode::UNAUTHORIZED, &json!({ "error": "unauthorized" }));
    }
    let body = match axum::body::to_bytes(req.into_body(), MAX_BODY).await {
        Ok(b) => b,
        Err(_) => {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &json!({ "error": "payload too large" }),
            )
        }
    };
    let text = String::from_utf8_lossy(&body).into_owned();
    let parsed: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": format!("bad request: {}", e) }),
            )
        }
    };
    if let Value::Array(items) = &parsed {
        let mut out: Vec<Value> = Vec::new();
        for item in items {
            if let Some(r) = handle_rpc(&ctx, item).await {
                out.push(r);
            }
        }
        // 全是通知的批次没有任何可回的内容
        if out.is_empty() {
            return accepted_response();
        }
        return json_response(StatusCode::OK, &Value::Array(out));
    }
    match handle_rpc(&ctx, &parsed).await {
        None => accepted_response(),
        Some(r) => json_response(StatusCode::OK, &r),
    }
}

fn rpc_ok(id: Option<&Value>, result: Value) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("jsonrpc".into(), json!("2.0"));
    if let Some(id) = id {
        m.insert("id".into(), id.clone());
    }
    m.insert("result".into(), result);
    Value::Object(m)
}

fn rpc_err(id: Option<&Value>, code: i64, message: String) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("jsonrpc".into(), json!("2.0"));
    if let Some(id) = id {
        m.insert("id".into(), id.clone());
    }
    m.insert("error".into(), json!({ "code": code, "message": message }));
    Value::Object(m)
}

async fn handle_rpc(ctx: &ServerCtx, msg: &Value) -> Option<Value> {
    let obj = msg.as_object();
    let method = obj
        .and_then(|o| o.get("method"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let id = obj.and_then(|o| o.get("id"));
    let params = obj.and_then(|o| o.get("params")).and_then(|v| v.as_object());

    if method.starts_with("notifications/") {
        return None;
    }

    if method == "initialize" {
        let pv = params
            .and_then(|p| p.get("protocolVersion"))
            .and_then(|v| v.as_str())
            .unwrap_or("2024-11-05");
        return Some(rpc_ok(
            id,
            json!({
                "protocolVersion": pv,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "bilimusic", "title": "BiliMusic", "version": APP_VERSION }
            }),
        ));
    }
    if method == "ping" {
        return Some(rpc_ok(id, json!({})));
    }
    if method == "tools/list" {
        let tools = {
            let st = ctx.core.mcp.lock().unwrap();
            st.tools.as_array().cloned().unwrap_or_default()
        };
        return Some(rpc_ok(id, json!({ "tools": tools })));
    }
    if method == "tools/call" {
        let name = params
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let arguments = match params.and_then(|p| p.get("arguments")) {
            Some(v) if v.is_object() || v.is_array() => v.clone(),
            _ => json!({}),
        };
        let known = {
            let st = ctx.core.mcp.lock().unwrap();
            st.tools
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .any(|t| t.get("name").and_then(|v| v.as_str()) == Some(name.as_str()))
                })
                .unwrap_or(false)
        };
        if !known {
            return Some(rpc_err(id, -32602, format!("未知工具: {}", name)));
        }
        let result = call_renderer_tool(&ctx.app, &name, arguments).await;
        let is_err = !result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        let text = serde_json::to_string(&result).unwrap_or_else(|_| "{}".to_string());
        return Some(rpc_ok(
            id,
            json!({
                "content": [{ "type": "text", "text": text }],
                "isError": is_err
            }),
        ));
    }
    Some(rpc_err(id, -32601, format!("未知方法: {}", method)))
}

/// 把一次工具调用发给主窗口渲染层，等 `mcp:respond` 回传（超时 120s）。
async fn call_renderer_tool(app: &AppHandle, name: &str, args: Value) -> Value {
    let Some(_win) = app.get_webview_window("main") else {
        return json!({ "ok": false, "message": "BiliMusic 窗口未就绪", "error": "window-not-ready" });
    };
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel::<Value>();
    runtime().pending.lock().unwrap().insert(id.clone(), tx);
    let payload = json!({ "id": id, "tool": name, "args": args });
    if let Err(e) = app.emit("mcp:invoke", payload) {
        runtime().pending.lock().unwrap().remove(&id);
        return json!({
            "ok": false,
            "message": format!("发送到窗口失败：{}", e),
            "error": "send-failed"
        });
    }
    match tokio::time::timeout(CALL_TIMEOUT, rx).await {
        Ok(Ok(v)) => v,
        Ok(Err(_)) => json!({ "ok": false, "message": "MCP 服务已关闭", "error": "stopped" }),
        Err(_) => {
            runtime().pending.lock().unwrap().remove(&id);
            json!({ "ok": false, "message": "执行超时", "error": "timeout" })
        }
    }
}

async fn start_server(app: &AppHandle, core: &Core) -> Value {
    let rt = runtime();
    // 渲染层「设置页直接 configure」与「useMcpBridge 的 effect」会几乎同时调用，去重防止起两个监听器
    let _ops = rt.ops.lock().await;
    let already = rt.inner.lock().unwrap().server.is_some();
    if already {
        return status_json(core);
    }
    let gen = {
        let mut inner = rt.inner.lock().unwrap();
        inner.last_error.clear();
        inner.gen += 1;
        inner.gen
    };
    let my_token = new_token();
    // 仅监听 127.0.0.1 随机端口（与 wiki「每次启动端口随机变化」一致，发现文件写入实际端口）
    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", 0u16)).await {
        Ok(l) => l,
        Err(e) => {
            set_last_error(format!("启动 MCP 服务失败：{}", e));
            return status_json(core);
        }
    };
    let my_port = match listener.local_addr() {
        Ok(a) => a.port(),
        Err(e) => {
            set_last_error(format!("启动 MCP 服务失败：{}", e));
            return status_json(core);
        }
    };
    // await 期间若已被 stop（或又来了新的 start），本次启动作废：关掉自己的监听，不碰共享状态
    let stale = {
        let inner = rt.inner.lock().unwrap();
        inner.gen != gen
    };
    if stale {
        drop(listener);
        return status_json(core);
    }
    let ctx = Arc::new(ServerCtx {
        app: app.clone(),
        core: core.clone(),
        token: my_token.clone(),
    });
    let router: Router = Router::new().fallback(any(http_entry)).with_state(ctx);
    let (tx, rx) = oneshot::channel::<()>();
    let task = tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await;
    });
    {
        let mut inner = rt.inner.lock().unwrap();
        inner.server = Some(ServerHandle {
            port: my_port,
            shutdown: Some(tx),
            task,
        });
    }
    {
        let mut st = core.mcp.lock().unwrap();
        st.enabled = true;
        st.port = my_port;
        st.token = my_token.clone();
    }
    if let Err(e) = write_endpoint(core, my_port, &my_token) {
        set_last_error(format!("写入发现文件失败：{}", e));
    }
    status_json(core)
}

/// 同步停止：作废启动作代、唤醒在途调用为「已关闭」、关闭监听、清理属于自己的发现文件。
fn stop_inner(core: &Core) {
    let rt = runtime();
    let old_token = {
        let mut inner = rt.inner.lock().unwrap();
        inner.gen += 1;
        let srv = inner.server.take();
        drop(inner);
        // 先让所有在途调用拿到明确的失败结果，避免 HTTP 响应永久挂起
        {
            let mut pending = rt.pending.lock().unwrap();
            for (_, tx) in pending.drain() {
                let _ = tx.send(json!({ "ok": false, "message": "MCP 服务已关闭", "error": "stopped" }));
            }
        }
        if let Some(mut srv) = srv {
            if let Some(tx) = srv.shutdown.take() {
                let _ = tx.send(());
            }
            srv.task.abort();
        }
        let mut st = core.mcp.lock().unwrap();
        let old = st.token.clone();
        st.enabled = false;
        st.port = 0;
        st.token.clear();
        old
    };
    // 只有确实持有过 token 时才按 token 匹配删除，避免"本实例没开 MCP"时误删另一实例写入的发现文件
    if !old_token.is_empty() {
        remove_endpoint(core, Some(&old_token));
    }
}

async fn stop_server(core: &Core) -> Value {
    let rt = runtime();
    let _ops = rt.ops.lock().await;
    stop_inner(core);
    status_json(core)
}

/// 应用退出时清理（可供 lib.rs 在退出钩子中同步调用）：关闭监听并删除属于本实例的发现文件。
#[allow(dead_code)]
pub fn cleanup_on_exit(core: &Core) {
    let rt = runtime();
    // 尽量等在途的 configure 收尾（拿不到锁时也照常清理，退出路径以清理为先）
    let guard = rt.ops.try_lock();
    stop_inner(core);
    drop(guard);
}

// ============================================================================
// 客户端配置 / 渲染层回传
// ============================================================================

/// 与 UI 的「复制接入提示词 / 复制手动配置」共用同一份生成逻辑（对应 Electron `buildMcpClientConfig`）。
fn build_client_config(core: &Core) -> Value {
    let endpoint = endpoint_path(core).to_string_lossy().to_string();
    let command = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let config = json!({
        "mcpServers": {
            "bilimusic": {
                "command": command,
                "args": ["--mcp-proxy"],
                "env": { "BILIMUSIC_MCP_ENDPOINT": endpoint }
            }
        }
    });
    let config_json = serde_json::to_string_pretty(&config).unwrap_or_else(|_| "{}".to_string());
    let prompt = format!(
        "请把下面这个 MCP 服务器（名称 bilimusic）接入当前工具，接入后你可以调用 BiliMusic 音乐播放器的工具。\n\nMCP 配置（stdio）：\n{}\n\n接入后请先调用 tools/list 查看可用工具；需要软件使用说明时再按需调用 wiki.list / wiki.read。\n注意：BiliMusic 必须正在运行，且在「设置 → MCP 接入」中已打开开关。",
        config_json
    );
    json!({
        "configJson": config_json,
        "config": config,
        "prompt": prompt,
        "command": command,
        "args": ["--mcp-proxy"],
        "endpoint": endpoint
    })
}

fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// 处理渲染层 `mcp:respond`：唤醒等待中的工具调用（对应 Electron `ipcMain.on('mcp:respond')`）。
fn deliver_response(payload: &Value) {
    let Some(id) = payload.get("id").and_then(|v| v.as_str()) else {
        return;
    };
    let tx = runtime().pending.lock().unwrap().remove(id);
    let Some(tx) = tx else {
        return;
    };
    let ok = payload.get("ok").map(js_truthy).unwrap_or(false);
    let message = match payload.get("message") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(_) => String::new(),
    };
    let mut out = serde_json::Map::new();
    out.insert("ok".into(), json!(ok));
    out.insert("message".into(), json!(message));
    if let Some(nc) = payload.get("needsConfirm") {
        out.insert("needsConfirm".into(), nc.clone());
    }
    if let Some(err) = payload.get("error") {
        out.insert("error".into(), err.clone());
    }
    let _ = tx.send(Value::Object(out));
}

fn arg_bool(args: &[Value], i: usize) -> bool {
    match args.get(i) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => s == "true",
        _ => false,
    }
}

pub async fn handle(
    app: &AppHandle,
    core: &Core,
    channel: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match channel {
        "mcp:configure" => {
            let enabled = arg_bool(args, 0);
            let v = if enabled {
                start_server(app, core).await
            } else {
                stop_server(core).await
            };
            Some(Ok(v))
        }
        "mcp:status" => Some(Ok(status_json(core))),
        "mcp:publish-tools" => {
            let list = args
                .first()
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let count = list.len();
            core.mcp.lock().unwrap().tools = Value::Array(list);
            Some(Ok(json!({ "ok": true, "count": count })))
        }
        "mcp:get-config" => Some(Ok(build_client_config(core))),
        "mcp:respond" => {
            if let Some(payload) = args.first() {
                deliver_response(payload);
            }
            Some(Ok(Value::Null))
        }
        _ => None,
    }
}

// ============================================================================
// `--mcp-proxy`：stdio → 本机 HTTP 的 JSON-RPC 行转发（对应 mcp/bilimusic-mcp.cjs）
// ============================================================================

struct Endpoint {
    port: u16,
    token: String,
}

/// 发现文件候选路径：环境变量 BILIMUSIC_MCP_ENDPOINT 优先；否则按平台推断
/// （Rust 版 data_dir = %APPDATA%\com.saieroscar.bilimusic；再兜底 Electron 的 BiliMusic / bilimusic）。
fn candidate_endpoint_paths() -> Vec<std::path::PathBuf> {
    if let Ok(p) = std::env::var("BILIMUSIC_MCP_ENDPOINT") {
        if !p.is_empty() {
            return vec![std::path::PathBuf::from(p)];
        }
    }
    let mut out = Vec::new();
    let bases: Vec<std::path::PathBuf> = if cfg!(windows) {
        let base = std::env::var("APPDATA")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                std::env::var("USERPROFILE")
                    .ok()
                    .map(|h| format!("{}\\AppData\\Roaming", h))
            });
        base.map(|b| vec![std::path::PathBuf::from(b)]).unwrap_or_default()
    } else if cfg!(target_os = "macos") {
        std::env::var("HOME")
            .ok()
            .map(|h| {
                vec![std::path::PathBuf::from(h)
                    .join("Library")
                    .join("Application Support")]
            })
            .unwrap_or_default()
    } else {
        std::env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::var("HOME").ok().map(|h| std::path::PathBuf::from(h).join(".config")))
            .map(|b| vec![b])
            .unwrap_or_default()
    };
    for b in bases {
        out.push(b.join("com.saieroscar.bilimusic").join(ENDPOINT_FILE));
        out.push(b.join("BiliMusic").join(ENDPOINT_FILE));
        out.push(b.join("bilimusic").join(ENDPOINT_FILE));
    }
    out
}

fn read_endpoint() -> Option<Endpoint> {
    for p in candidate_endpoint_paths() {
        let Ok(raw) = std::fs::read_to_string(&p) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let port = v.get("port").and_then(|p| p.as_u64());
        let token = v.get("token").and_then(|t| t.as_str());
        if let (Some(port), Some(token)) = (port, token) {
            if port > 0 && port <= 65535 {
                return Some(Endpoint {
                    port: port as u16,
                    token: token.to_string(),
                });
            }
        }
    }
    None
}

fn write_stdout_line(line: &str) {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(line.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

fn write_proxy_error(id: Value, message: &str) {
    let id = if id.is_null() { Value::Null } else { id };
    let msg = json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32000, "message": message }
    });
    write_stdout_line(&msg.to_string());
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn decode_chunked(mut data: &[u8]) -> String {
    let mut out: Vec<u8> = Vec::new();
    loop {
        let Some(pos) = find_bytes(data, b"\r\n") else {
            break;
        };
        let size_line = String::from_utf8_lossy(&data[..pos]);
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_hex, 16) else {
            break;
        };
        data = &data[pos + 2..];
        if size == 0 {
            break;
        }
        let take = size.min(data.len());
        out.extend_from_slice(&data[..take]);
        data = &data[take..];
        if data.starts_with(b"\r\n") {
            data = &data[2..];
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 手写最小 HTTP/1.1 POST（仅 127.0.0.1，Connection: close）：不依赖 reqwest 的 blocking 特性。
fn http_post_json(port: u16, token: &str, body: &str) -> Result<(u16, String), String> {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream =
        TcpStream::connect_timeout(&addr, Duration::from_secs(5)).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(125_000)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(125_000)));
    let _ = stream.set_nodelay(true);
    let head = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
        port,
        body.as_bytes().len(),
        token
    );
    stream.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    stream.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
    let _ = stream.flush();

    let mut raw: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 8192];
    let mut header_end: Option<usize> = None;
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    loop {
        let n = stream.read(&mut tmp).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&tmp[..n]);
        if header_end.is_none() {
            if let Some(pos) = find_bytes(&raw, b"\r\n\r\n") {
                header_end = Some(pos);
                let head_text = String::from_utf8_lossy(&raw[..pos]).into_owned();
                for line in head_text.split("\r\n").skip(1) {
                    if let Some((k, v)) = line.split_once(':') {
                        let k = k.trim().to_ascii_lowercase();
                        let v = v.trim();
                        if k == "content-length" {
                            content_length = v.parse::<usize>().ok();
                        } else if k == "transfer-encoding"
                            && v.to_ascii_lowercase().contains("chunked")
                        {
                            chunked = true;
                        }
                    }
                }
            }
        }
        if let Some(pos) = header_end {
            if chunked {
                if raw.len() >= pos + 4 + 5 && &raw[raw.len() - 5..] == b"0\r\n\r\n" {
                    break;
                }
            } else if let Some(cl) = content_length {
                if raw.len() >= pos + 4 + cl {
                    break;
                }
            }
        }
    }
    let pos = header_end.ok_or_else(|| "无效的 HTTP 响应".to_string())?;
    let head_text = String::from_utf8_lossy(&raw[..pos]).into_owned();
    let status_line = head_text.split("\r\n").next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| "无效的 HTTP 响应".to_string())?;
    let payload = &raw[pos + 4..];
    let text = if chunked {
        decode_chunked(payload)
    } else if let Some(cl) = content_length {
        String::from_utf8_lossy(&payload[..payload.len().min(cl)]).into_owned()
    } else {
        String::from_utf8_lossy(payload).into_owned()
    };
    Ok((status, text))
}

fn handle_proxy_line(line: &str) {
    let msg: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(_) => {
            write_proxy_error(Value::Null, "invalid JSON-RPC line");
            return;
        }
    };
    // JSON-RPC 批次（数组）也可能全是通知，但数组本身没有 id——不能当成单条通知丢掉响应
    let is_notification = match &msg {
        Value::Object(m) => !m.contains_key("id"),
        _ => true,
    };
    let msg_id = match &msg {
        Value::Object(m) => m.get("id").cloned().unwrap_or(Value::Null),
        _ => Value::Null,
    };
    let Some(endpoint) = read_endpoint() else {
        if !is_notification {
            write_proxy_error(msg_id, "BiliMusic 未运行，或尚未在「设置 → MCP 接入」打开开关");
        }
        return;
    };
    match http_post_json(endpoint.port, &endpoint.token, line) {
        Ok((status, text)) => {
            if is_notification {
                return;
            }
            // 202 = 纯通知（或全通知批次），没有任何响应可回
            if status == 202 {
                return;
            }
            if status != 200 {
                // 服务端返回错误体（如 401 token 过期）
                let detail = serde_json::from_str::<Value>(&text)
                    .ok()
                    .and_then(|v| v.get("error").cloned())
                    .and_then(|e| match e {
                        Value::Null => None,
                        Value::String(s) if s.is_empty() => None,
                        Value::String(s) => Some(s),
                        other => Some(other.to_string()),
                    })
                    .unwrap_or_else(|| text.clone());
                let message = format!("BiliMusic MCP 返回 {}: {}", status, detail);
                if let Value::Array(items) = &msg {
                    for m in items {
                        if let Some(id) = m.get("id") {
                            write_proxy_error(id.clone(), &message);
                        }
                    }
                } else {
                    write_proxy_error(msg_id, &message);
                }
                return;
            }
            if !text.is_empty() {
                let cleaned = text.replace("\r\n", "").replace('\n', "").replace('\r', "");
                write_stdout_line(&cleaned);
            }
        }
        Err(e) => {
            if !is_notification {
                write_proxy_error(msg_id, &format!("连接 BiliMusic 失败：{}", e));
            }
        }
    }
}

/// `--mcp-proxy` 模式入口：读取发现文件，把 stdin/stdout 的 JSON-RPC 行转发到本机 MCP 服务。
/// 同步阻塞；每行在独立线程里转发（与 Node 版并发 handleLine 一致），stdin 关闭后等待在途响应写完再退出。
pub fn run_stdio_proxy() {
    use std::io::BufRead;
    let stdin = std::io::stdin();
    let mut reader = std::io::BufReader::new(stdin.lock());
    let mut handles: Vec<std::thread::JoinHandle<()>> = Vec::new();
    let mut buf: Vec<u8> = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                let line = String::from_utf8_lossy(&buf).trim().to_string();
                if line.is_empty() {
                    continue;
                }
                handles.push(std::thread::spawn(move || handle_proxy_line(&line)));
            }
            Err(_) => break,
        }
    }
    for h in handles {
        let _ = h.join();
    }
}
