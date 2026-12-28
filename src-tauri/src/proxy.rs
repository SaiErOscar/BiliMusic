//! 本地流式代理：WebView2 里的音频 / 图片 / 视频请求缺少 B 站要求的 Referer，
//! 且渲染层 fetch CDN 做频谱需要 CORS。这里在 127.0.0.1 随机端口起一个只服务
//! 本机的流式代理，Rust 侧补上 Referer / UA，并只对应用自身来源回 CORS 头。
//!
//! 安全约束（v1.5.1）：
//! - `/proxy`、`/mini`、`/tray` 必须携带进程启动时生成的随机 token（query `t` 或
//!   `X-Bili-Token` 头），否则 403；
//! - 只接受 Host 为 `127.0.0.1:<port>` / `localhost:<port>` 的请求（防 DNS rebinding）；
//! - CORS 只回显应用自身 origin（`tauri://localhost`、`http(s)://tauri.localhost`、
//!   本地页面 `http://127.0.0.1:<port>`），绝不回 `*`；
//! - 代理只服务 CDN 媒体域，不转发任何 B 站登录 Cookie。
use std::collections::HashMap;
use std::sync::atomic::Ordering;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;

use crate::state::{Core, BILI_REFERER, BILI_UA};

/// Tauri 应用页面自身的 origin（Linux/macOS 为 `tauri://localhost`，Windows 为
/// `http://tauri.localhost` 或启用 https scheme 时的 `https://tauri.localhost`）。
const APP_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

pub fn start(core: Core) -> u16 {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind proxy port");
    std_listener.set_nonblocking(true).expect("set nonblocking");
    let port = std_listener.local_addr().expect("local addr").port();
    core.proxy_port.store(port, Ordering::Relaxed);
    let app = Router::new()
        .route("/proxy", get(proxy_handler).head(proxy_handler).options(preflight))
        .route("/health", get(|| async { "ok" }))
        .route("/mini", get(mini_page))
        .route("/tray", get(tray_page))
        .with_state(core);
    tauri::async_runtime::spawn(async move {
        if let Ok(listener) = tokio::net::TcpListener::from_std(std_listener) {
            let _ = axum::serve(listener, app).await;
        }
    });
    port
}

fn current_port(core: &Core) -> u16 {
    core.proxy_port.load(Ordering::Relaxed)
}

/// 常量时间比较，避免通过响应耗时逐字节猜测 token。
fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 校验请求是否携带本进程的代理 token（query `t` 或 `X-Bili-Token` 头）。
fn token_ok(core: &Core, q: &HashMap<String, String>, headers: &HeaderMap) -> bool {
    let expected = core.proxy_token.as_str();
    if let Some(t) = q.get("t") {
        if constant_time_eq(t, expected) {
            return true;
        }
    }
    if let Some(t) = headers.get("x-bili-token").and_then(|v| v.to_str().ok()) {
        if constant_time_eq(t.trim(), expected) {
            return true;
        }
    }
    false
}

/// Host 必须是本机代理地址，防止 DNS rebinding 把外部域名解析到 127.0.0.1。
fn host_ok(headers: &HeaderMap, port: u16) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let h = host.trim().to_ascii_lowercase();
    h == format!("127.0.0.1:{}", port) || h == format!("localhost:{}", port)
}

fn is_allowed_origin(origin: &str, port: u16) -> bool {
    let o = origin.trim().to_ascii_lowercase();
    if o.is_empty() || o == "null" {
        return false;
    }
    if APP_ORIGINS.contains(&o.as_str()) {
        return true;
    }
    o == format!("http://127.0.0.1:{}", port)
        || o == format!("https://127.0.0.1:{}", port)
        || o == format!("http://localhost:{}", port)
}

fn origin_of_url(u: &url::Url) -> Option<String> {
    let host = u.host_str()?;
    let port = u.port().map(|p| format!(":{}", p)).unwrap_or_default();
    Some(format!("{}://{}{}", u.scheme(), host, port))
}

/// 解析请求来源：
/// - `Ok(Some(origin))`：来源被允许，回显该 origin 的 CORS 头；
/// - `Ok(None)`：没有 Origin/Referer（`<audio>`、`<img>` 这类 no-cors 标签请求），
///   不回 CORS 头但允许通过（仍需 token）；
/// - `Err(())`：来源不被允许。
fn allowed_origin(headers: &HeaderMap, port: u16) -> Result<Option<String>, ()> {
    if let Some(o) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if is_allowed_origin(o, port) {
            return Ok(Some(o.trim().to_string()));
        }
        return Err(());
    }
    if let Some(r) = headers.get(header::REFERER).and_then(|v| v.to_str().ok()) {
        if let Ok(u) = url::Url::parse(r) {
            if let Some(origin) = origin_of_url(&u) {
                if is_allowed_origin(&origin, port) {
                    return Ok(Some(origin));
                }
            }
        }
        return Err(());
    }
    Ok(None)
}

fn forbidden(msg: &'static str) -> Response {
    (StatusCode::FORBIDDEN, msg).into_response()
}

async fn mini_page(
    State(core): State<Core>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let port = current_port(&core);
    if !host_ok(&headers, port) || !token_ok(&core, &q, &headers) {
        return forbidden("forbidden");
    }
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", "text/html; charset=utf-8")
        .body(Body::from(crate::mini::MINI_HTML))
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "err").into_response())
}

/// 托盘弹窗页面（330×342 透明卡片，参考 Electron getTrayHtml()）
async fn tray_page(
    State(core): State<Core>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let port = current_port(&core);
    if !host_ok(&headers, port) || !token_ok(&core, &q, &headers) {
        return forbidden("forbidden");
    }
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", "text/html; charset=utf-8")
        .body(Body::from(crate::tray_popup::TRAY_HTML))
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "err").into_response())
}

async fn preflight(State(core): State<Core>, headers: HeaderMap) -> Response {
    let port = current_port(&core);
    if !host_ok(&headers, port) {
        return forbidden("forbidden");
    }
    match allowed_origin(&headers, port) {
        Ok(Some(origin)) => Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header("Access-Control-Allow-Origin", origin)
            .header("Vary", "Origin")
            .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
            .header("Access-Control-Allow-Headers", "Range, Content-Type, X-Bili-Token")
            .header("Access-Control-Max-Age", "600")
            .body(Body::empty())
            .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "err").into_response()),
        _ => forbidden("origin not allowed"),
    }
}

/// 代理只服务 CDN 媒体域（无 Cookie 的公开媒体请求）；B 站 API 走 `bili_fetch_json` IPC。
fn is_allowed_proxy_host(u: &url::Url) -> bool {
    let Some(host) = u.host_str() else { return false };
    let h = host.to_ascii_lowercase();
    const SUFFIXES: [&str; 6] = [
        ".hdslb.com",
        ".bilivideo.com",
        ".bilivideo.cn",
        ".akamaized.net",
        ".szbdyd.com",
        ".biliapi.net",
    ];
    SUFFIXES.iter().any(|s| h.ends_with(s))
}

async fn proxy_handler(
    State(core): State<Core>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let port = current_port(&core);
    if !host_ok(&headers, port) {
        return forbidden("forbidden");
    }
    if !token_ok(&core, &q, &headers) {
        return forbidden("forbidden");
    }
    let cors_origin = match allowed_origin(&headers, port) {
        Ok(o) => o,
        Err(()) => return forbidden("origin not allowed"),
    };
    let Some(raw) = q.get("u") else {
        return (StatusCode::BAD_REQUEST, "missing u").into_response();
    };
    let Ok(u) = url::Url::parse(raw) else {
        return (StatusCode::BAD_REQUEST, "bad url").into_response();
    };
    if !matches!(u.scheme(), "http" | "https") || !is_allowed_proxy_host(&u) {
        return (StatusCode::FORBIDDEN, "host not allowed").into_response();
    }
    let mut rb = core
        .http_long
        .get(u.as_str())
        .header("Referer", BILI_REFERER)
        .header("User-Agent", BILI_UA);
    // 安全：CDN 媒体代理不附带任何 B 站登录 Cookie（SESSDATA 等凭据不外泄给第三方 CDN）。
    if let Some(r) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        rb = rb.header("Range", r);
    }
    match rb.send().await {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut out = Response::builder().status(status);
            if let Some(origin) = cors_origin {
                out = out
                    .header("Access-Control-Allow-Origin", origin)
                    .header("Vary", "Origin")
                    .header(
                        "Access-Control-Expose-Headers",
                        "Content-Length, Content-Range, Accept-Ranges, Last-Modified, ETag",
                    );
            }
            for h in [
                "content-type",
                "content-length",
                "content-range",
                "accept-ranges",
                "last-modified",
                "etag",
            ] {
                if let Some(v) = resp.headers().get(h).and_then(|v| v.to_str().ok()) {
                    out = out.header(h, v);
                }
            }
            let body = Body::from_stream(resp.bytes_stream());
            out.body(body)
                .unwrap_or_else(|_| (StatusCode::BAD_GATEWAY, "proxy error").into_response())
        }
        Err(e) => (StatusCode::BAD_GATEWAY, format!("proxy error: {}", e)).into_response(),
    }
}
