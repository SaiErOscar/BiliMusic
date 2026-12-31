use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, AtomicU64};
use std::sync::{Arc, Mutex};

use reqwest::Client;

pub const BILI_API: &str = "https://api.bilibili.com";
pub const BILI_PASSPORT: &str = "https://passport.bilibili.com";
pub const BILI_REFERER: &str = "https://www.bilibili.com";
pub const BILI_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/// 进程内共享状态（Tauri manage 为 State<Core>）。
#[derive(Clone)]
pub struct Core {
    pub data_dir: PathBuf,
    pub http: Client,
    /// 无总时长限制的流式客户端（本地代理 / 下载大文件）
    pub http_long: Client,
    /// 本地流式代理端口（解决 WebView2 请求缺少 Referer / CORS 的问题）
    pub proxy_port: Arc<AtomicU16>,
    /// 本地代理一次性随机 token（进程内固定，/proxy /mini /tray 都要校验）
    pub proxy_token: Arc<String>,
    /// 是否正在退出（退出时允许窗口真正关闭）
    pub quitting: Arc<std::sync::atomic::AtomicBool>,
    /// 下载任务计数（用于取消 / 清理）
    pub cancel_epoch: Arc<AtomicU64>,
    pub scan_cancel: Arc<std::sync::atomic::AtomicBool>,
    pub mini: Arc<Mutex<MiniState>>,
    pub login: Arc<Mutex<LoginState>>,
    pub mcp: Arc<Mutex<crate::mcp::McpState>>,
    pub ffmpeg: Arc<crate::ffmpeg::FfmpegState>,
    /// v1.5.2：Linux 托盘样式（"unified" 统一弹窗 / "native" 系统原生菜单），持久化到 data_dir/tray-style.json
    pub tray_style: Arc<Mutex<String>>,
}

#[derive(Default, Clone)]
pub struct MiniState {
    pub state: serde_json::Value,
    pub progress: f64,
    pub duration: f64,
    pub visible: bool,
    pub locked: bool,
    pub now_playing_open: bool,
}

#[derive(Default)]
pub struct LoginState {
    pub resolve: Option<tokio::sync::oneshot::Sender<bool>>,
}

impl Core {
    pub fn new(data_dir: PathBuf) -> Self {
        migrate_from_electron(&data_dir);
        let http = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .user_agent(BILI_UA)
            .build()
            .expect("build http client");
        let http_long = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .user_agent(BILI_UA)
            .build()
            .expect("build streaming http client");
        let tray_style = read_tray_style(&data_dir);
        Self {
            data_dir,
            http,
            http_long,
            proxy_port: Arc::new(AtomicU16::new(0)),
            proxy_token: Arc::new(format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            )),
            quitting: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            cancel_epoch: Arc::new(AtomicU64::new(0)),
            scan_cancel: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            mini: Arc::new(Mutex::new(MiniState::default())),
            login: Arc::new(Mutex::new(LoginState::default())),
            mcp: Arc::new(Mutex::new(crate::mcp::McpState::default())),
            ffmpeg: Arc::new(crate::ffmpeg::FfmpegState::default()),
            tray_style: Arc::new(Mutex::new(tray_style)),
        }
    }

    pub fn store_file(&self) -> PathBuf {
        self.data_dir.join("renderer-persistent-store.json")
    }
    pub fn cookies_file(&self) -> PathBuf {
        self.data_dir.join("bili-cookies.json")
    }
    pub fn read_store(&self) -> HashMap<String, String> {
        match std::fs::read_to_string(self.store_file()) {
            Ok(s) => serde_json::from_str::<HashMap<String, String>>(&s).unwrap_or_default(),
            Err(_) => HashMap::new(),
        }
    }
    pub fn write_store(&self, store: &HashMap<String, String>) {
        let _ = std::fs::create_dir_all(&self.data_dir);
        if let Ok(s) = serde_json::to_string_pretty(store) {
            let _ = std::fs::write(self.store_file(), s);
        }
    }

    pub fn read_cookies(&self) -> HashMap<String, String> {
        match std::fs::read_to_string(self.cookies_file()) {
            Ok(s) => serde_json::from_str::<HashMap<String, String>>(&s).unwrap_or_default(),
            Err(_) => HashMap::new(),
        }
    }
    pub fn write_cookies(&self, cookies: &HashMap<String, String>) {
        let _ = std::fs::create_dir_all(&self.data_dir);
        if let Ok(s) = serde_json::to_string_pretty(cookies) {
            let _ = std::fs::write(self.cookies_file(), s);
        }
    }
    pub fn cookie_header(&self) -> String {
        self.read_cookies()
            .iter()
            .map(|(k, v)| format!("{}={}", k, v))
            .collect::<Vec<_>>()
            .join("; ")
    }
    pub fn set_cookie(&self, name: &str, value: &str) {
        let mut c = self.read_cookies();
        c.insert(name.to_string(), value.to_string());
        self.write_cookies(&c);
    }
    pub fn remove_cookies(&self, names: &[&str]) {
        let mut c = self.read_cookies();
        for n in names {
            c.remove(*n);
        }
        self.write_cookies(&c);
    }
    pub fn proxy_base(&self) -> String {
        let p = self.proxy_port.load(std::sync::atomic::Ordering::Relaxed);
        format!("http://127.0.0.1:{}", p)
    }
    /// 拼接带 token 的代理 URL（`/proxy?u=<encoded>&t=<token>`）。
    pub fn proxy_url(&self, url: &str) -> String {
        format!(
            "{}/proxy?u={}&t={}",
            self.proxy_base(),
            urlencoding::encode(url),
            self.proxy_token
        )
    }
    /// 拼接带 token 的本地页面 URL（`/mini`、`/tray`）。
    pub fn proxy_page_url(&self, path: &str) -> String {
        format!(
            "{}/{}?t={}",
            self.proxy_base(),
            path.trim_start_matches('/'),
            self.proxy_token
        )
    }
    /// v1.5.2：当前托盘样式（"unified" / "native"）。
    pub fn tray_style(&self) -> String {
        self.tray_style
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "unified".to_string())
    }
    /// v1.5.2：保存托盘样式并落盘到 data_dir/tray-style.json。
    pub fn set_tray_style(&self, style: &str) {
        let style = normalize_tray_style(style);
        if let Ok(mut g) = self.tray_style.lock() {
            *g = style.to_string();
        }
        let _ = std::fs::create_dir_all(&self.data_dir);
        let payload = serde_json::json!({ "style": style }).to_string();
        let _ = std::fs::write(self.data_dir.join("tray-style.json"), payload);
    }
}

/// v1.5.2：只接受 "native" / "unified"，其它值一律回落到 "unified"。
pub fn normalize_tray_style(style: &str) -> &'static str {
    if style == "native" {
        "native"
    } else {
        "unified"
    }
}

/// v1.5.2：启动时从 data_dir/tray-style.json 读回托盘样式，缺省 "unified"。
fn read_tray_style(data_dir: &Path) -> String {
    let raw = std::fs::read_to_string(data_dir.join("tray-style.json")).unwrap_or_default();
    let style = serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v.get("style").and_then(|x| x.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    normalize_tray_style(&style).to_string()
}

/// v1.5.0 首次运行迁移：把 Electron 版 userData 的设置存储复制过来（复制而非移动，
/// 旧版数据保持不动）。覆盖设置 / 主题 / 歌词偏移等 persistentStorage 内容；
/// 歌单/收藏在浏览器 localStorage（按网页源隔离），跨外壳无法迁移，请用备份文件导入。
fn migrate_from_electron(data_dir: &Path) {
    let target = data_dir.join("renderer-persistent-store.json");
    if target.exists() {
        return;
    }
    let Some(src) = electron_store_path() else { return };
    if !src.exists() {
        return;
    }
    if let Err(e) = std::fs::copy(&src, &target) {
        eprintln!("[BiliMusic] 迁移 Electron 设置存储失败：{}", e);
        let _ = std::fs::remove_file(&target);
    } else {
        println!("[BiliMusic] 已从 Electron 版迁移设置存储：{}", src.display());
    }
}

fn electron_store_path() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("bilimusic").join("renderer-persistent-store.json"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").map(|p| PathBuf::from(p).join("Library/Application Support/bilimusic/renderer-persistent-store.json"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(x) = std::env::var_os("XDG_CONFIG_HOME") {
            return Some(PathBuf::from(x).join("bilimusic").join("renderer-persistent-store.json"));
        }
        std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".config/bilimusic/renderer-persistent-store.json"))
    }
}
