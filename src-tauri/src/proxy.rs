//! 本地流式代理：WebView2 里的音频 / 图片 / 视频请求缺少 B 站要求的 Referer，
//! 且渲染层 fetch CDN 做频谱需要 CORS。这里在 127.0.0.1 随机端口起一个只服务
//! 本机的流式代理，Rust 侧补上 Referer / UA / Cookie，并回 CORS 头。
use std::collections::HashMap;
use std::sync::atomic::Ordering;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;

use crate::state::{Core, BILI_REFERER, BILI_UA};

pub fn start(core: Core) -> u16 {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind proxy port");
    std_listener.set_nonblocking(true).expect("set nonblocking");
    let port = std_listener.local_addr().expect("local addr").port();
    core.proxy_port.store(port, Ordering::Relaxed);
    let app = Router::new()
        .route("/proxy", get(proxy_handler).head(proxy_handler).options(preflight))
        .route("/health", get(|| async { "ok" }))
        .route("/mini", get(mini_page))
        .with_state(core);
    tauri::async_runtime::spawn(async move {
        if let Ok(listener) = tokio::net::TcpListener::from_std(std_listener) {
            let _ = axum::serve(listener, app).await;
        }
    });
    port
}

async fn mini_page() -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", "text/html; charset=utf-8")
        .body(Body::from(crate::mini::MINI_HTML))
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "err").into_response())
}

async fn preflight() -> Response {
    Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Headers", "*")
        .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        .body(Body::empty())
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "err").into_response())
}

fn is_allowed_proxy_host(u: &url::Url) -> bool {
    let Some(host) = u.host_str() else { return false };
    let h = host.to_ascii_lowercase();
    const SUFFIXES: [&str; 7] = [
        ".hdslb.com",
        ".bilivideo.com",
        ".bilivideo.cn",
        ".akamaized.net",
        ".szbdyd.com",
        ".biliapi.net",
        ".bilibili.com",
    ];
    SUFFIXES.iter().any(|s| h.ends_with(s))
}

async fn proxy_handler(
    State(core): State<Core>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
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
    let ck = core.cookie_header();
    if !ck.is_empty() {
        rb = rb.header("Cookie", ck);
    }
    if let Some(r) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        rb = rb.header("Range", r);
    }
    match rb.send().await {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut out = Response::builder()
                .status(status)
                .header("Access-Control-Allow-Origin", "*")
                .header("Access-Control-Allow-Headers", "*")
                .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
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
