//! WorkBuddy 接入（国内 / 国际版）：本地凭据、网页登录、模型目录、chat、账号池、积分。
//! 行为对齐 dsh-connect-workbuddy v5.43.4（auth.ts / at-rest.ts / oauth.ts / catalog.ts /
//! upstream.ts / host-environment.ts），实现 wb:* 通道（参数 / 返回结构逐项保持 BiliMusic 契约）。
//!
//! 与 v5.43.4 的对应关系与取舍：
//! - HTTP：chat 走 `core.http_long`（SSE 长响应不设总时长）；其余 30s 级请求走 `core.http`。
//! - `core.data_dir/workbuddy.json` 与 Electron 同文件名 / 同结构 `{enc, region, account, expiresAt}`；
//!   另附加可选字段（`refreshEnc` / `refreshExpiresAt` / `domain` / `uid` / `enterpriseId` /
//!   `lastRefreshAt`）供插件自有副本按上游规则刷新令牌，Electron 读端会忽略未知字段。
//!   令牌用 Windows DPAPI（当前用户作用域、无额外熵）加密，密文为 `enc:` + base64(DPAPI blob)。
//! - 本机桌面端凭据（`workbuddy-desktop.info` / `workbuddy-desktop-ai.info` 及 `.info` 备份）里的
//!   `{$wbEncrypted:1, envelope}` 字段是 AES-256-GCM（AAD 为字段框架转录），密钥来自桌面端
//!   可执行文件自身：以 ELECTRON_RUN_AS_NODE=1 跑一行 JS 调它的原生模块 loggerGet() 取
//!   atRestSecretKey，再 sha256 得到 32 字节密钥。AES-256-GCM 在本文件内用纯 Rust 实现。
//!   GCM 标签校验失败一律按「解不开」处理，绝不把截断的 token 交出去。
//! - 网页登录会话（key → state）与 lastCredits 保存在进程内静态表；凭据元数据（uid / domain /
//!   enterpriseId / refreshToken）按 accessToken 缓存在进程内，供模型目录身份头、chat 头与计费分支。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::state::Core;

// ============================================================================
// 常量（与 electron/workbuddy.ts 逐字一致）
// ============================================================================

/// 网页登录（auth/state、auth/token）挂在 /v2/plugin 下；模型目录与对话**不在**这个前缀里。
const API_PREFIX: &str = "/v2/plugin";

/// 读模型目录 / 查积分必须用 App 自己的客户端身份：
/// /v3/config 按 UA 里的客户端通道裁剪答案（CLI 通道不发布 modelPromotions/modelTiers，名册是 App 通道的子集）。
const PRODUCT_UA: &str = "WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0";

/// 国际版网关的 App 通道（无 CLI 段）：global `/v3/config` 用它读第二份文档。
const APP_CHANNEL_UA: &str = "WorkBuddy/5.8.3";

/// 国际版网关的 CLI 通道（主名册，价格以它为准）。
const CATALOG_CLI_UA: &str = "CLI/2.63.2 CodeBuddy/2.63.2";

/// 对话网关的客户端身份（不同于模型目录的 PRODUCT_UA）。
const CHAT_UA: &str = "CLI/2.63.2 CodeBuddy/2.63.2";

/// App 版本（与 PRODUCT_UA 内的版本一致；X-IDE-Version 与 billing UA 使用）。
const APP_VERSION: &str = "5.8.3";

/// 国内版计费基址 / 对话网关；国际版基址跟随凭据 domain（默认 workbuddy.ai）。
const CN_BILLING_BASE: &str = "https://www.codebuddy.cn";
const CN_CHAT_BASE: &str = "https://copilot.tencent.com";
const GLOBAL_BASE: &str = "https://www.workbuddy.ai";
const GLOBAL_CODEBUDDY_BASE: &str = "https://www.codebuddy.ai";

/// 已保存凭据文件名（与 Electron 一致，位于 core.data_dir）。
const CRED_FILE: &str = "workbuddy.json";

/// 桌面端 at-rest 密钥读取脚本（与 Electron 逐字一致；桌面端当纯 Node 跑）。
const AT_REST_SOURCE: &str = "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}";

/// 桌面端 auth 文件名（v5.43.4：5.7.x 起新增 workbuddy-desktop-ai.info；其余 .info 视为备份）。
const LIVE_AUTH_FILENAMES: &[&str] = &["workbuddy-desktop.info", "workbuddy-desktop-ai.info"];

/// 模型静态回落表（取自 v5.43.4 catalog.ts 的 FALLBACK_WORKBUDDY_MODELS，快照 2026-12-10）。
const FALLBACK_MODELS_CN: &[(&str, &str)] = &[
    ("hy4std", "Hy4"),
    ("hy4flash-free", "Hy4 flash"),
    ("hy4flash", "Hy4 flash"),
    ("minimax-m4", "MiniMax-M4"),
    ("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash"),
    ("glm-5.4", "GLM-5.4"),
    ("glm-5.3", "GLM-5.3"),
    ("glm-5.3-flash", "GLM-5.3-Flash"),
    ("glm-5.2", "GLM-5.2"),
    ("space-bunny", "Space-Bunny"),
    ("minimax-m3.1-flash", "MiniMax-M3.1-Flash"),
    ("kimi-k3.1-pro", "Kimi-K3.1-Pro"),
    ("kimi-k3-1", "Kimi-K3"),
    ("kimi-k2.8-preview", "Kimi-K2.8-Preview"),
    ("deepseek-v4-pro", "DeepSeek-V4-Pro"),
    ("step-5", "Step-5"),
    ("mimo-v2.6-pro", "Xiaomi MiMo-V2.6-Pro"),
];

const FALLBACK_MODELS_GLOBAL: &[(&str, &str)] = &[
    ("fast-model", "Fast"),
    ("balanced-model", "Balanced"),
    ("primary-model", "Primary"),
    ("hy4-preview", "Hy4 Preview"),
    ("hy3", "Hy3"),
    ("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash"),
    ("deepseek-v4.1-flash-sg", "DeepSeek-V4.1-Flash"),
    ("gpt-6-astra", "GPT-6-Astra"),
    ("gpt-6.1-sol", "GPT-6.1-Sol"),
    ("gpt-6-sol", "GPT-6-Sol"),
    ("gpt-6-luna", "GPT-6-Luna"),
    ("gpt-5.6-sol", "GPT-5.6-Sol"),
    ("gpt-5.6-terra", "GPT-5.6-Terra"),
    ("gpt-5.6-luna", "GPT-5.6-Luna"),
    ("gpt-5.5", "GPT-5.5"),
    ("gpt-5.4", "GPT-5.4"),
    ("grok-4.7", "Grok-4.7"),
    ("gemini-3.8-flash", "Gemini-3.8-Flash"),
    ("glm-5.3-flash", "GLM-5.3-Flash"),
    ("glm-5.3", "GLM-5.3"),
    ("glm-5.2", "GLM-5.2"),
    ("minimax-m3.1-flash", "MiniMax-M3.1-Flash"),
    ("kimi-k3.1-pro", "Kimi-K3.1-Pro"),
    ("kimi-k3.1-pro-highspeed", "Kimi-K3.1-Pro-Highspeed"),
    ("kimi-k3", "Kimi-K3"),
    ("max-model", "Max"),
    ("hy4std", "Hy4"),
    ("hy4flash", "Hy4 flash"),
    ("hy4flash-free", "Hy4 flash"),
    ("minimax-m4", "MiniMax-M4"),
    ("gpt-6.2-astra", "GPT-6.2-Astra"),
    ("gpt-6.2-sol", "GPT-6.2-Sol"),
    ("gpt-6.1-terra", "GPT-6.1-Terra"),
    ("gemini-4-hydrogen", "Gemini-4-Hydrogen"),
    ("gemini-4-argon", "Gemini-4-Argon"),
    ("glm-5.4", "GLM-5.4"),
    ("step-5", "Step-5"),
];

/// v1.4.13-pre11：最近一次对话消耗的积分，供渲染层 wb:last-credits 取走（f64 位模式存放）。
static LAST_CREDITS: AtomicU64 = AtomicU64::new(0);

// ============================================================================
// 统一入口
// ============================================================================

pub async fn handle(app: &AppHandle, core: &Core, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match channel {
        "wb:local-credentials" => Some(Ok(Value::Array(read_local_credentials().await))),
        "wb:saved-credential" => Some(Ok(load_saved_credential(core))),
        "wb:start-login" => Some(Ok(wb_start_login(app, core, args).await)),
        "wb:poll-login" => Some(wb_poll_login(core, args).await),
        "wb:save-credential" => Some(Ok(wb_save_credential(core, args.first().unwrap_or(&Value::Null)))),
        "wb:models" => Some(Ok(wb_models(core, args).await)),
        "wb:chat" => Some(wb_chat(core, args).await),
        "wb:accounts" => Some(Ok(wb_accounts(core).await)),
        "wb:credits" => Some(Ok(fetch_credits(core, args.first().unwrap_or(&Value::Null)).await)),
        "wb:last-credits" => Some(Ok(last_credits_json())),
        _ => None,
    }
}

// ============================================================================
// 区域与通用小工具
// ============================================================================

#[derive(Clone, Copy, PartialEq, Eq)]
enum Region {
    Cn,
    Global,
}

impl Region {
    fn as_str(self) -> &'static str {
        match self {
            Region::Cn => "cn",
            Region::Global => "global",
        }
    }
    /// 登录基址（oauth.ts：CN www.codebuddy.cn；国际默认 www.workbuddy.ai）
    fn base(self) -> &'static str {
        match self {
            Region::Cn => CN_BILLING_BASE,
            Region::Global => GLOBAL_BASE,
        }
    }
}

/// 国际版网关跟随凭据 domain：codebuddy.ai 的令牌只被 www.codebuddy.ai 接受，
/// 其余（含空）回落到桌面端网关 www.workbuddy.ai（upstream.ts globalBase）。
fn global_base_for_domain(domain: &str) -> &'static str {
    let d = domain.trim().to_lowercase();
    if d == "codebuddy.ai" || d.ends_with(".codebuddy.ai") {
        GLOBAL_CODEBUDDY_BASE
    } else {
        GLOBAL_BASE
    }
}

/// 对话网关（upstream.ts chatBase）：国内版 copilot.tencent.com（codebuddy.cn 是 401），
/// 国际版跟随 domain。
fn chat_base(region: Region, domain: &str) -> &'static str {
    match region {
        Region::Cn => CN_CHAT_BASE,
        Region::Global => global_base_for_domain(domain),
    }
}

/// 计费基址（upstream.ts billingBase）：国内版 www.codebuddy.cn，国际版跟随 domain。
fn billing_base(region: Region, domain: &str) -> &'static str {
    match region {
        Region::Cn => CN_BILLING_BASE,
        Region::Global => global_base_for_domain(domain),
    }
}

/// Origin / Referer 的基址（upstream.ts originReferer）：国内版固定 codebuddy.cn。
fn origin_referer(region: Region, domain: &str) -> &'static str {
    match region {
        Region::Cn => CN_BILLING_BASE,
        Region::Global => global_base_for_domain(domain),
    }
}

/// 与 Electron 的 `region === 'global' ? 'global' : 'cn'` 同口径（未知值按国内版处理）。
fn parse_region(v: Option<&str>) -> Region {
    if v == Some("global") {
        Region::Global
    } else {
        Region::Cn
    }
}

/// upstream.ts regionOf：只认 workbuddy.ai / codebuddy.ai 及其子域为国际版，其余（含空）为国内版。
fn region_of_domain(domain: &str) -> Region {
    let d = domain.trim().to_lowercase();
    if d == "workbuddy.ai"
        || d.ends_with(".workbuddy.ai")
        || d == "codebuddy.ai"
        || d.ends_with(".codebuddy.ai")
    {
        Region::Global
    } else {
        Region::Cn
    }
}

/// JS `typeof v === 'object' && v !== null`（数组也算）。
fn is_js_object_nonnull(v: &Value) -> bool {
    matches!(v, Value::Object(_) | Value::Array(_))
}

fn empty_object() -> &'static Value {
    static EMPTY: OnceLock<Value> = OnceLock::new();
    EMPTY.get_or_init(|| Value::Object(Map::new()))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 近似 JS 真值判断（`v ? ... : ...`）：null / false / 0 / "" 为假，其余为真。
fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0 && !x.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// 近似 JS 真值转字符串：假值返回 None，真值按 `String(v)` 转文本。
fn js_truthy_string(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::Bool(b) => {
            if *b {
                Some("true".to_string())
            } else {
                None
            }
        }
        Value::Number(n) => {
            let x = n.as_f64().unwrap_or(0.0);
            if x == 0.0 || x.is_nan() {
                None
            } else {
                Some(fmt_js_num(x))
            }
        }
        Value::String(s) => {
            if s.is_empty() {
                None
            } else {
                Some(s.clone())
            }
        }
        Value::Array(_) => Some(String::new()),
        Value::Object(_) => Some("[object Object]".to_string()),
    }
}

/// 近似 JS `String(number)`（整数不带小数点）。
fn fmt_js_num(n: f64) -> String {
    if !n.is_finite() {
        return "0".to_string();
    }
    if n.fract() == 0.0 && n.abs() < 9e15 {
        (n as i64).to_string()
    } else {
        format!("{}", n)
    }
}

/// 把 f64 写成 JSON 数字：整数写整数（与 JS 数字序列化一致），否则写浮点。
fn json_num_f64(n: f64) -> Value {
    if !n.is_finite() {
        return json!(0);
    }
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        json!(n as i64)
    } else {
        serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(json!(0))
    }
}

/// 按 UTF-16 码元截取（近似 JS `str.slice(0, n)`），用于错误正文截断。
fn utf16_slice(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `a[k1] ?? b[k2] ?? ...`：跳过缺失与 null，返回第一个非 null 值。
fn first_non_null<'a>(pairs: &[(&'a Value, &str)]) -> Option<&'a Value> {
    for (obj, key) in pairs {
        if let Some(v) = obj.get(*key) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

fn to_base36(mut n: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".to_string();
    }
    let mut buf = Vec::new();
    while n > 0 {
        buf.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    buf.reverse();
    String::from_utf8(buf).unwrap_or_default()
}

// ============================================================================
// JSON / 时间 / JWT 小工具（与 upstream.ts / oauth.ts / auth.ts 同口径）
// ============================================================================

/// upstream.ts / oauth.ts 的 `envelopeData`：data 是非数组对象才取，否则空对象。
fn envelope_data<'a>(doc: &'a Value) -> &'a Value {
    match doc.get("data") {
        Some(v @ Value::Object(_)) => v,
        _ => empty_object(),
    }
}

/// `firstString(obj, keys)`（oauth.ts）：字符串 trim 后非空，或有限数字转文本，取第一个。
fn first_string(obj: &Value, keys: &[&str]) -> String {
    for k in keys {
        match obj.get(*k) {
            Some(Value::String(s)) => {
                let t = s.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
            Some(Value::Number(n)) => {
                if let Some(x) = n.as_f64() {
                    if x.is_finite() {
                        return fmt_js_num(x);
                    }
                }
            }
            _ => {}
        }
    }
    String::new()
}

/// auth.ts `expiryToMs`：≤0 → 0；>1e12 视为毫秒，否则视为秒。
fn expiry_to_ms(v: f64) -> i64 {
    if !v.is_finite() || v <= 0.0 {
        return 0;
    }
    let ms = if v > 1e12 { v } else { v * 1000.0 };
    if ms > 0.0 && ms < (i64::MAX as f64) {
        ms as i64
    } else {
        0
    }
}

/// oauth.ts `expiryMs`：先看绝对时间戳（数字或数字字符串，s/ms），再看相对 TTL（秒）。
fn expiry_ms(source: &Value, absolute_keys: &[&str], ttl_keys: &[&str]) -> Option<i64> {
    for k in absolute_keys {
        match source.get(*k) {
            Some(Value::Number(n)) => {
                if let Some(v) = n.as_f64() {
                    if v > 0.0 {
                        let ms = if v > 1e12 { v } else { v * 1000.0 };
                        return Some(ms as i64);
                    }
                }
            }
            Some(Value::String(s)) => {
                let t = s.trim();
                if !t.is_empty() {
                    if let Ok(v) = t.parse::<f64>() {
                        if v.is_finite() {
                            let ms = if v > 1e12 { v } else { v * 1000.0 };
                            return Some(ms as i64);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    for k in ttl_keys {
        if let Some(v) = source.get(*k).and_then(|x| x.as_f64()) {
            if v > 0.0 {
                return Some(now_ms() + (v * 1000.0) as i64);
            }
        }
    }
    None
}

/// 从凭据对象里取 token（兼容 accessToken / access_token / token 字段名）。
fn pick_token(v: &Value) -> String {
    first_string(v, &["accessToken", "access_token", "token"])
}

/// 从凭据对象里取过期时间（毫秒）：绝对时间戳 expiresAt / expiryMs，或相对 TTL expiresIn。
fn pick_expiry(v: &Value) -> i64 {
    expiry_ms(
        v,
        &["expiresAt", "expires_at", "expiryMs", "expiry_ms"],
        &["expiresIn", "expires_in"],
    )
    .unwrap_or(0)
}

/// 容忍 padding 的 base64url 解码（Node Buffer.from(s, 'base64url') 宽容形态）。
fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let trimmed = s.trim_end_matches('=');
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(trimmed.as_bytes())
        .ok()
}

/// auth.ts `issuanceFromJwt`：取 accessToken 的 JWT payload 里的 iat（秒 → ms）。
fn issuance_from_jwt(access_token: &str) -> Option<i64> {
    let dot = access_token.find('.')?;
    if dot == 0 {
        return None;
    }
    let rest = &access_token[dot + 1..];
    let second = rest.find('.')?;
    if second == 0 {
        return None;
    }
    let payload = b64url_decode(&rest[..second])?;
    let doc: Value = serde_json::from_slice(&payload).ok()?;
    let iat = doc.get("iat").and_then(|v| v.as_f64())?;
    if !iat.is_finite() || iat <= 0.0 {
        return None;
    }
    let issued_at_ms = iat * 1000.0;
    if issued_at_ms > 0.0 && issued_at_ms < 8.64e15 {
        Some(issued_at_ms as i64)
    } else {
        None
    }
}

struct JwtIdentity {
    sub: String,
    nickname: String,
    uin: String,
    preferred_username: String,
}

/// oauth.ts `jwtIdentityOf`：只读未签名的 JWT payload 取展示/身份字段。
fn jwt_identity_of(token: &str) -> JwtIdentity {
    let empty = || JwtIdentity {
        sub: String::new(),
        nickname: String::new(),
        uin: String::new(),
        preferred_username: String::new(),
    };
    let mut parts = token.split('.');
    let _ = parts.next();
    let Some(payload) = parts.next() else { return empty() };
    let Some(decoded) = b64url_decode(payload) else { return empty() };
    let Ok(doc) = serde_json::from_slice::<Value>(&decoded) else { return empty() };
    if !doc.is_object() {
        return empty();
    }
    JwtIdentity {
        sub: first_string(&doc, &["sub", "Sub"]),
        nickname: first_string(&doc, &["nickname", "NickName"]),
        uin: first_string(&doc, &["uin", "Uin"]),
        preferred_username: first_string(
            &doc,
            &["preferred_username", "preferredUsername", "PreferredUsername"],
        ),
    }
}

// ============================================================================
// 本机桌面端凭据（desktop auth 目录 + 加密字段解密）
// ============================================================================

fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(h) = std::env::var_os("USERPROFILE") {
            return PathBuf::from(h);
        }
    }
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

/// 本地桌面端的 auth 目录（Windows / macOS / Linux）
fn desktop_auth_dirs() -> Vec<PathBuf> {
    let home = home_dir();
    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        let roaming = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        let mk = |base: PathBuf| {
            base.join("CodeBuddyExtension")
                .join("Data")
                .join("Public")
                .join("auth")
        };
        vec![mk(local), mk(roaming)]
    }
    #[cfg(target_os = "macos")]
    {
        vec![home
            .join("Library")
            .join("Application Support")
            .join("CodeBuddyExtension")
            .join("Data")
            .join("Public")
            .join("auth")]
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let config = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        vec![config
            .join("CodeBuddyExtension")
            .join("Data")
            .join("Public")
            .join("auth")]
    }
}

/// 桌面端可执行文件候选（不含注册表项：注册表查询是异步的，见 compute_at_rest_key）。
///
/// 真实安装名可能是 WorkBuddyAI.exe（安装器写在 Uninstall 的 DisplayIcon 里），
/// 也可能在 C 盘之外（LOCALAPPDATA 指向 C 盘），所以还要再读注册表的卸载项。
fn app_executable_candidates() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(env) = std::env::var_os("WORKBUDDY_APP_EXECUTABLE") {
        if !env.is_empty() {
            out.push(env.to_string_lossy().into_owned());
        }
    }
    #[cfg(windows)]
    {
        let home = home_dir();
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        let pf = std::env::var_os("ProgramFiles")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:\\Program Files"));
        let pf86 = std::env::var_os("ProgramFiles(x86)")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:\\Program Files (x86)"));
        let dirs = [local.join("Programs"), pf, pf86];
        let names = ["WorkBuddyAI", "WorkBuddy", "CodeBuddy"];
        for base in &dirs {
            for name in names {
                out.push(base.join(name).join(format!("{}.exe", name)).to_string_lossy().into_owned());
                out.push(base.join(name).join("WorkBuddy.exe").to_string_lossy().into_owned());
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        out.push("/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy".to_string());
        out.push("/Applications/WorkBuddyAI.app/Contents/MacOS/WorkBuddyAI".to_string());
    }
    out
}

/// 解析注册表 `reg query` 输出里的一行 DisplayIcon 值。
/// 对应 Electron 的 `/DisplayIcon\s+REG_SZ\s+(.+)$/i` + 去引号 + 去结尾 `,-?\d+`。
fn parse_display_icon_line(line: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    let idx = lower.find("displayicon")?;
    let after_name = &line[idx + "displayicon".len()..];
    let after_ws1 = after_name.trim_start();
    if after_ws1.len() == after_name.len() {
        return None; // \s+ 至少一个空白
    }
    if after_ws1.len() < 6 || !after_ws1.is_char_boundary(6) {
        return None;
    }
    if !after_ws1[..6].eq_ignore_ascii_case("REG_SZ") {
        return None;
    }
    let after_type = &after_ws1[6..];
    let value = after_type.trim_start();
    if value.len() == after_type.len() {
        return None; // REG_SZ 后必须有空白
    }
    let value = value.trim_end();
    if value.is_empty() {
        return None; // (.+) 至少一个字符
    }
    let mut raw = value;
    if let Some(s) = raw.strip_prefix('"') {
        raw = s;
    }
    if let Some(s) = raw.strip_suffix('"') {
        raw = s;
    }
    Some(strip_icon_index(raw).to_string())
}

/// 去掉 `"D:\...\App.exe,0"` 结尾的 `,-?\d+` 图标序号。
fn strip_icon_index(s: &str) -> &str {
    if let Some(pos) = s.rfind(',') {
        let tail = &s[pos + 1..];
        let digits = tail.strip_prefix('-').unwrap_or(tail);
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            return &s[..pos];
        }
    }
    s
}

#[cfg(windows)]
async fn run_reg_query(hive: &str) -> Option<String> {
    let mut cmd = tokio::process::Command::new("reg");
    cmd.args(["query", hive, "/s", "/f", "WorkBuddy", "/t", "REG_SZ"]);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.kill_on_drop(true);
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let child = cmd.spawn().ok()?;
    let out = match tokio::time::timeout(Duration::from_secs(8), child.wait_with_output()).await {
        Ok(Ok(o)) => o,
        _ => return None, // 超时（子进程被 kill_on_drop 结束）或等待失败
    };
    if !out.status.success() {
        return None; // reg query 没有匹配时退出码非 0（对应 Electron execFileSync 抛错 → 跳过该 hive）
    }
    if out.stdout.len() > 4 * 1024 * 1024 {
        return None; // maxBuffer: 4MB
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// 从注册表卸载项里取 WorkBuddy 的可执行文件路径（读不到返回空数组——不猜路径）。
#[cfg(windows)]
async fn registry_installed_executables() -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let hives = [
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    ];
    for hive in hives {
        let Some(text) = run_reg_query(hive).await else { continue };
        for line in text.split('\n') {
            let line = line.trim_end_matches('\r').trim();
            if let Some(raw) = parse_display_icon_line(line) {
                if raw.to_ascii_lowercase().ends_with(".exe") {
                    found.push(raw);
                }
            }
        }
    }
    found
}

/// 把桌面端当纯 Node 跑一行代码，读它自己的原生模块返回的密钥 payload。
async fn run_electron_node(exe: &str) -> Option<String> {
    let mut cmd = tokio::process::Command::new(exe);
    cmd.arg("-e").arg(AT_REST_SOURCE);
    cmd.env("ELECTRON_RUN_AS_NODE", "1");
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW（windowsHide: true）
    let child = cmd.spawn().ok()?;
    let out = match tokio::time::timeout(Duration::from_secs(20), child.wait_with_output()).await {
        Ok(Ok(o)) => o,
        _ => return None, // 超时或等待失败
    };
    if !out.status.success() {
        return None; // 对应 execFile 的 err 非空
    }
    if out.stdout.len() > 1024 * 1024 {
        return None; // maxBuffer: 1MB
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn compute_at_rest_key() -> Option<Vec<u8>> {
    let mut candidates = app_executable_candidates();
    #[cfg(windows)]
    candidates.extend(registry_installed_executables().await);
    for exe in candidates {
        if std::fs::metadata(&exe).is_err() {
            continue; // fs.access 失败 → 换下一个候选
        }
        let Some(payload) = run_electron_node(&exe).await else { continue };
        let payload = payload.trim();
        if payload.is_empty() {
            continue;
        }
        if let Ok(doc) = serde_json::from_str::<Value>(payload) {
            if let Some(secret) = doc.get("atRestSecretKey").and_then(|v| v.as_str()) {
                if !secret.is_empty() {
                    let mut h = Sha256::new();
                    h.update(secret.as_bytes());
                    return Some(h.finalize().to_vec());
                }
            }
        }
    }
    None
}

/// 取桌面端的 at-rest 密钥（进程级缓存；失败缓存 None，不反复 spawn）。
async fn read_at_rest_key() -> Option<Vec<u8>> {
    static CACHE: Mutex<Option<Option<Vec<u8>>>> = Mutex::new(None); // 外层 None = 尚未尝试
    {
        let guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.as_ref() {
            return cached.clone();
        }
    }
    let key = compute_at_rest_key().await;
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = Some(key);
    }
    guard.as_ref().and_then(|v| v.clone())
}

/// 加密字段：`{$wbEncrypted: 1, envelope: "<base64(JSON)>"}`。
fn encrypted_envelope(v: &Value) -> Option<&str> {
    if !v.is_object() {
        return None;
    }
    if v.get("$wbEncrypted").and_then(|x| x.as_f64()) != Some(1.0) {
        return None;
    }
    v.get("envelope").and_then(|x| x.as_str())
}

/// 加密字段的 AAD 转录（逐字节照抄 Electron 的 fieldAad()：AAD 差一个字节 GCM 校验就会失败）。
/// 字段框架是 2，格式标识 WBEV1，方案名 sym-v1。
fn field_aad(key_id: &str, suite: u32) -> Vec<u8> {
    fn lp(out: &mut Vec<u8>, s: &str) {
        out.extend_from_slice(&(s.len() as u32).to_be_bytes());
        out.extend_from_slice(s.as_bytes());
    }
    let mut out: Vec<u8> = Vec::with_capacity(64 + key_id.len());
    out.extend_from_slice(b"WB-AAD\0");
    out.push(1);
    lp(&mut out, "WBEV1");
    lp(&mut out, "sym-v1");
    out.extend_from_slice(&suite.to_be_bytes());
    lp(&mut out, key_id);
    out.push(2);
    out.push(0);
    out.push(0);
    out
}

/// 打开一个加密字段；打不开返回空串（GCM 校验失败绝不当成截断的 token）。
fn open_encrypted_field(envelope: &str, key: &[u8]) -> String {
    let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(envelope) else {
        return String::new();
    };
    let text = String::from_utf8_lossy(&raw);
    let Ok(env) = serde_json::from_str::<Value>(&text) else {
        return String::new();
    };
    if !env.is_object() {
        return String::new();
    }
    let suite = env.get("suite").and_then(|v| v.as_f64());
    let key_id = env.get("keyId").and_then(|v| v.as_str());
    let nonce_b64 = env.get("nonce").and_then(|v| v.as_str());
    let tag_b64 = env.get("authTag").and_then(|v| v.as_str());
    let ct_b64 = env.get("ciphertext").and_then(|v| v.as_str());
    let (Some(suite), Some(key_id), Some(nonce_b64), Some(tag_b64), Some(ct_b64)) =
        (suite, key_id, nonce_b64, tag_b64, ct_b64)
    else {
        return String::new();
    };
    // Buffer.writeUInt32BE：必须是 0..=0xffffffff 的整数，否则抛错被吞
    if !(suite.is_finite() && suite.fract() == 0.0 && suite >= 0.0 && suite <= u32::MAX as f64) {
        return String::new();
    }
    // keyId 必须等于 sha256(key).hex().slice(0, 16)
    let digest = sha256_hex(key);
    if digest.len() < 16 || &digest[..16] != key_id {
        return String::new();
    }
    let Ok(nonce) = base64::engine::general_purpose::STANDARD.decode(nonce_b64) else {
        return String::new();
    };
    let Ok(tag) = base64::engine::general_purpose::STANDARD.decode(tag_b64) else {
        return String::new();
    };
    let Ok(ct) = base64::engine::general_purpose::STANDARD.decode(ct_b64) else {
        return String::new();
    };
    if tag.len() != 16 || nonce.is_empty() {
        return String::new();
    }
    let aad = field_aad(key_id, suite as u32);
    match aes_gcm::decrypt(key, &nonce, &ct, &aad, &tag) {
        Some(plain) => String::from_utf8_lossy(&plain).into_owned(),
        None => String::new(),
    }
}

fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex::encode(h.finalize())
}

/// 取字符串字段，遇到加密包装就解密。
fn credential_field(v: Option<&Value>, key: Option<&[u8]>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(other) => match (encrypted_envelope(other), key) {
            (Some(env), Some(k)) => open_encrypted_field(env, k),
            _ => String::new(),
        },
        None => String::new(),
    }
}

struct LocalCred {
    access_token: String,
    region: Region,
    account: Option<String>,
    expires_at: i64,
}

impl LocalCred {
    fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("accessToken".to_string(), Value::String(self.access_token.clone()));
        m.insert("region".to_string(), Value::String(self.region.as_str().to_string()));
        if let Some(a) = &self.account {
            m.insert("account".to_string(), Value::String(a.clone()));
        }
        m.insert("expiresAt".to_string(), json_num_f64(self.expires_at as f64));
        Value::Object(m)
    }
}

/// 扫描本地桌面端凭据（与 Electron readLocalCredentials 逐分支对应）。
///
/// 同一目录下会留下多份 workbuddy-desktop.<stamp>.info，各持不同账号；全部扫出来，
/// 未过期的优先，其次过期时间晚的。
async fn read_local_credentials() -> Vec<Value> {
    let mut found: Vec<LocalCred> = Vec::new();
    // 密钥只在真的遇到加密字段时才去取（要 spawn 桌面端，有成本）；None = 尚未尝试
    let mut at_rest: Option<Option<Vec<u8>>> = None;
    let empty_obj = Value::Object(Map::new());
    for dir in desktop_auth_dirs() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut names: Vec<String> = Vec::new();
        for entry in rd.flatten() {
            if let Some(n) = entry.file_name().to_str() {
                names.push(n.to_string());
            }
        }
        for name in names {
            if !name.starts_with("workbuddy-desktop") || !name.ends_with(".info") {
                continue;
            }
            let Ok(buf) = std::fs::read(dir.join(&name)) else { continue };
            let text = String::from_utf8_lossy(&buf);
            let Ok(obj) = serde_json::from_str::<Value>(&text) else { continue };
            if !obj.is_object() {
                continue;
            }
            // 桌面端把登录态嵌在 auth 下（auth.accessToken / auth.domain / auth.expiresAt / account.uid），
            // 不在顶层；两层都要看。非对象按空对象处理（对应 JS 的 `x && typeof x === 'object' ? x : {}`）。
            let auth = obj.get("auth").filter(|v| v.is_object()).unwrap_or(&empty_obj);
            let account = obj.get("account").filter(|v| v.is_object()).unwrap_or(&empty_obj);
            let raw_token = first_non_null(&[(auth, "accessToken"), (&obj, "accessToken")]);
            let Some(raw_token) = raw_token else { continue };
            if !js_truthy(raw_token) {
                continue;
            }
            let is_enc = encrypted_envelope(raw_token).is_some();
            if is_enc && at_rest.is_none() {
                at_rest = Some(read_at_rest_key().await);
            }
            let key_ref: Option<&[u8]> = at_rest.as_ref().and_then(|o| o.as_deref());
            let token = if is_enc {
                credential_field(Some(raw_token), key_ref)
            } else {
                let t = pick_token(auth);
                if t.is_empty() {
                    pick_token(&obj)
                } else {
                    t
                }
            };
            // 解不开就跳过这一份：宁可不显示账号，也不能拿半个 token 去请求
            if token.is_empty() {
                continue;
            }
            let domain = credential_field(
                first_non_null(&[(auth, "domain"), (&obj, "domain"), (&obj, "site")]),
                key_ref,
            );
            let region = region_of_domain(&domain);
            let account_name = credential_field(
                first_non_null(&[
                    (account, "nickname"),
                    (account, "uin"),
                    (&obj, "nickname"),
                    (&obj, "uin"),
                ]),
                key_ref,
            );
            let exp_auth = pick_expiry(auth);
            let expires_at = if exp_auth != 0 { exp_auth } else { pick_expiry(&obj) };
            found.push(LocalCred {
                access_token: token,
                region,
                account: if account_name.is_empty() { None } else { Some(account_name) },
                expires_at,
            });
        }
    }
    // 未过期的优先，其次过期时间晚的（稳定排序，与 JS Array.prototype.sort 一致）
    let now = now_ms();
    found.sort_by(|a, b| {
        let av = if a.expires_at > now { 1 } else { 0 };
        let bv = if b.expires_at > now { 1 } else { 0 };
        if av != bv {
            return bv.cmp(&av);
        }
        b.expires_at.cmp(&a.expires_at)
    });
    found.iter().map(|c| c.to_json()).collect()
}

// ============================================================================
// 网页登录（OAuth 轮询）
// ============================================================================

struct LoginSession {
    region: Region,
    state: String,
    expires_at: i64,
}

static SESSIONS: Mutex<Option<HashMap<String, LoginSession>>> = Mutex::new(None);

fn sessions_lock() -> std::sync::MutexGuard<'static, Option<HashMap<String, LoginSession>>> {
    SESSIONS.lock().unwrap_or_else(|e| e.into_inner())
}

/// 近似 JS `Math.random().toString(36).slice(2)`：不透明随机 key（仅作为会话表的键）。
fn random_session_key() -> String {
    let b = uuid::Uuid::new_v4().into_bytes();
    let mut n: u64 = 0;
    for x in &b[..8] {
        n = (n << 8) | (*x as u64);
    }
    to_base36(n % 36u64.pow(11))
}

/// 近似 Electron 的 randomId()：8-4-4-4-12 的小写十六进制（网关只校验形状，不校验来源）。
fn random_id() -> String {
    let b = uuid::Uuid::new_v4().into_bytes();
    let hx = |sl: &[u8]| -> String { sl.iter().map(|x| format!("{:02x}", x)).collect() };
    format!("{}-{}-{}-{}-{}", hx(&b[0..4]), hx(&b[4..6]), hx(&b[6..8]), hx(&b[8..10]), hx(&b[10..16]))
}

/// 申请登录态：POST auth/state（插件用 POST + body '{}'，GET 会被网关拒）→ 返回 (key, 授权地址)。
async fn start_web_login(core: &Core, region: Region) -> Result<(String, String), String> {
    let base = region.base();
    let url = format!("{}{}/auth/state?platform=workbuddy", base, API_PREFIX);
    let resp = core
        .http_long
        .post(&url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .body("{}")
        .send()
        .await
        .map_err(|e| format!("登录服务请求失败：{}", e))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let Ok(doc) = serde_json::from_str::<Value>(&text) else {
        return Err(format!("登录服务返回非 JSON（HTTP {}）", status));
    };
    let doc = if doc.is_object() { doc } else { Value::Object(Map::new()) };
    let data = envelope_data(&doc);
    let state = first_string(data, &["state", "State"]);
    if state.is_empty() {
        let msg = first_string(&doc, &["message", "msg", "error_msg"]);
        let suffix = if msg.is_empty() { String::new() } else { format!("：{}", msg) };
        return Err(format!("申请登录态失败（HTTP {}）{}", status, suffix));
    }
    let mut auth_url = first_string(data, &["authUrl", "auth_url", "url", "Url"]);
    if auth_url.is_empty() {
        auth_url = format!("{}/login?state={}", base, urlencoding::encode(&state));
    }
    let key = random_session_key();
    let expires_at = now_ms() + 10 * 60 * 1000;
    {
        let mut guard = sessions_lock();
        guard.get_or_insert_with(HashMap::new).insert(
            key.clone(),
            LoginSession {
                region,
                state,
                expires_at,
            },
        );
    }
    Ok((key, auth_url))
}

async fn wb_start_login(app: &AppHandle, core: &Core, args: &[Value]) -> Value {
    let region = parse_region(args.first().and_then(|v| v.as_str()));
    let (key, url) = match start_web_login(core, region).await {
        Ok(r) => r,
        Err(msg) => return json!({ "ok": false, "message": msg }),
    };
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        let mut guard = sessions_lock();
        if let Some(map) = guard.as_mut() {
            map.remove(&key);
        }
        return json!({ "ok": false, "message": "登录地址无效，已取消登录" });
    }
    match app.opener().open_url(url, None::<&str>) {
        Ok(_) => json!({ "ok": true, "key": key }),
        Err(e) => {
            let mut guard = sessions_lock();
            if let Some(map) = guard.as_mut() {
                map.remove(&key);
            }
            json!({ "ok": false, "message": format!("打开浏览器失败：{}", e) })
        }
    }
}

/// 轮询换取凭据；未完成时返回 pending，凭据换到后会话即删除（再轮询为 expired）。
async fn wb_poll_login(core: &Core, args: &[Value]) -> Result<Value, String> {
    let key = args.first().and_then(|v| v.as_str()).unwrap_or("");
    let active: Option<(Region, String)> = {
        let mut guard = sessions_lock();
        let Some(map) = guard.as_mut() else {
            return Ok(json!({ "status": "expired" }));
        };
        let entry = map.get(key).map(|s| (s.region, s.state.clone(), s.expires_at));
        match entry {
            None => None,
            Some((region, state, expires_at)) => {
                if now_ms() > expires_at {
                    map.remove(key);
                    None
                } else {
                    Some((region, state))
                }
            }
        }
    };
    let Some((region, state)) = active else {
        return Ok(json!({ "status": "expired" }));
    };
    let url = format!(
        "{}{}/auth/token?state={}",
        region.base(),
        API_PREFIX,
        urlencoding::encode(&state)
    );
    let resp = core
        .http_long
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("登录服务请求失败：{}", e))?;
    let text = resp.text().await.unwrap_or_default();
    let Ok(doc) = serde_json::from_str::<Value>(&text) else {
        return Ok(json!({ "status": "pending" }));
    };
    // 插件口径：pending 时返回业务错误码，只有 code 0 / 200 才带数据
    let code = doc.get("code").and_then(|v| v.as_f64());
    if !matches!(code, Some(c) if c == 0.0 || c == 200.0) {
        return Ok(json!({ "status": "pending" }));
    }
    let data = envelope_data(&doc);
    let token = pick_token(data);
    if token.is_empty() {
        return Ok(json!({ "status": "pending" }));
    }
    let account = first_string(data, &["uin", "nickname", "NickName"]);
    let expires_at = pick_expiry(data);
    let mut cred = Map::new();
    cred.insert("accessToken".to_string(), Value::String(token));
    cred.insert("region".to_string(), Value::String(region.as_str().to_string()));
    if !account.is_empty() {
        cred.insert("account".to_string(), Value::String(account));
    }
    cred.insert("expiresAt".to_string(), json_num_f64(expires_at as f64));
    {
        let mut guard = sessions_lock();
        if let Some(map) = guard.as_mut() {
            map.remove(key);
        }
    }
    Ok(json!({ "status": "ok", "credential": Value::Object(cred) }))
}

// ============================================================================
// 凭据持久化（core.data_dir/workbuddy.json；令牌用 DPAPI 加密）
// ============================================================================

fn cred_path(core: &Core) -> PathBuf {
    core.data_dir.join(CRED_FILE)
}

/// 解开 workbuddy.json 里的 `enc`。
/// 写入端固定为 `enc:` + base64(DPAPI blob)（与 extras.rs 的 ai.json 同格式）；
/// 读取端另外兼容 Electron safeStorage 的 `v10`/`v11`（DPAPI 段）与旧式 `DPAPI` 前缀，便于迁移。
fn decrypt_saved_token(enc: &str) -> Option<String> {
    let b64 = enc.strip_prefix("enc:").unwrap_or(enc);
    let blob = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    let mut attempts: Vec<&[u8]> = vec![&blob];
    if blob.len() > 3 && (&blob[..3] == b"v10" || &blob[..3] == b"v11") {
        attempts.push(&blob[3..]);
    }
    if blob.len() > 5 && &blob[..5] == b"DPAPI" {
        attempts.push(&blob[5..]);
    }
    for candidate in attempts {
        if let Some(plain) = dpapi::unprotect(candidate) {
            return Some(String::from_utf8_lossy(&plain).into_owned());
        }
    }
    None
}

/// 读取已保存凭据；不存在 / 损坏 / 解不开一律返回 null。
fn load_saved_credential(core: &Core) -> Value {
    let Ok(text) = std::fs::read_to_string(cred_path(core)) else {
        return Value::Null;
    };
    let Ok(raw) = serde_json::from_str::<Value>(&text) else {
        return Value::Null;
    };
    let Some(enc) = raw.get("enc").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return Value::Null;
    };
    let Some(token) = decrypt_saved_token(enc) else {
        return Value::Null;
    };
    let region = if raw.get("region").and_then(|v| v.as_str()) == Some("global") {
        "global"
    } else {
        "cn"
    };
    let mut out = Map::new();
    out.insert("accessToken".to_string(), Value::String(token));
    out.insert("region".to_string(), Value::String(region.to_string()));
    if let Some(acc) = raw.get("account") {
        if !acc.is_null() {
            out.insert("account".to_string(), acc.clone());
        }
    }
    if let Some(exp) = raw.get("expiresAt") {
        if !exp.is_null() {
            out.insert("expiresAt".to_string(), json_num_f64(exp.as_f64().unwrap_or(0.0)));
        }
    }
    Value::Object(out)
}

fn wb_save_credential(core: &Core, cred: &Value) -> Value {
    let Some(token) = cred.get("accessToken").and_then(|v| v.as_str()) else {
        return json!({ "ok": false, "message": "凭据格式无效：缺少访问令牌（accessToken）" });
    };
    // 与 Electron 一致：系统加密不可用时拒绝落明文
    let Some(blob) = dpapi::protect(token.as_bytes()) else {
        return json!({ "ok": false, "message": "系统加密不可用，拒绝以明文保存 WorkBuddy 凭据" });
    };
    let enc = format!("enc:{}", base64::engine::general_purpose::STANDARD.encode(&blob));
    let mut payload = Map::new();
    payload.insert("enc".to_string(), Value::String(enc));
    if let Some(r) = cred.get("region") {
        if !r.is_null() {
            payload.insert("region".to_string(), r.clone());
        }
    }
    // cred.account || '' ：非空字符串保留，其余写空串
    let account = match cred.get("account") {
        Some(v) => js_truthy_string(v).unwrap_or_default(),
        None => String::new(),
    };
    payload.insert("account".to_string(), Value::String(account));
    // cred.expiresAt || 0
    let expires = match cred.get("expiresAt") {
        Some(v) if js_truthy(v) => v.clone(),
        _ => json!(0),
    };
    payload.insert("expiresAt".to_string(), expires);
    if let Err(e) = std::fs::create_dir_all(&core.data_dir) {
        return json!({ "ok": false, "message": format!("创建数据目录失败：{}", e) });
    }
    let text = serde_json::to_string_pretty(&Value::Object(payload)).unwrap_or_default();
    if let Err(e) = std::fs::write(cred_path(core), text.as_bytes()) {
        return json!({ "ok": false, "message": format!("写入 WorkBuddy 凭据失败：{}", e) });
    }
    json!({ "ok": true })
}

// ============================================================================
// 模型与对话
// ============================================================================

fn fallback_models(region: Region) -> Vec<Value> {
    let list = match region {
        Region::Cn => FALLBACK_MODELS_CN,
        Region::Global => FALLBACK_MODELS_GLOBAL,
    };
    list.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect()
}

/// 拉取区域模型列表；失败返回 None（由调用方回落静态表）。
///
/// 三点与插件对齐：
/// 1. 裸 /v3/config，**不带** /v2/plugin 前缀（带前缀是 404 Route Not Found）；
/// 2. 必须用 App 的 UA（PRODUCT_UA）—— 否则 CLI 通道只给子集名册；
/// 3. 名册优先取 `data.agents` 里 name === 'cli' 的 models 数组（「当前账号可用」口径），
///    data.models 是全量目录（用于 id → name 映射）。
async fn try_fetch_models(core: &Core, region: Region, token: &str) -> Option<Vec<Value>> {
    let url = format!("{}/v3/config", region.base());
    let resp = core
        .http_long
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/json")
        .header("User-Agent", PRODUCT_UA)
        .header("X-Product", "SaaS")
        .header("X-Requested-With", "XMLHttpRequest")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = resp.text().await.ok()?;
    let doc: Value = serde_json::from_str(&text).ok()?;
    let data = envelope_data(&doc);

    // catalog：Map<string,string>（set 已存在的 key 时保留原插入位置、覆盖值）
    let mut catalog: Vec<(String, String)> = Vec::new();
    if let Some(arr) = data.get("models").and_then(|v| v.as_array()) {
        for m in arr {
            if !m.is_object() {
                continue;
            }
            let id = match js_truthy_string(m.get("id").unwrap_or(&Value::Null))
                .or_else(|| js_truthy_string(m.get("model").unwrap_or(&Value::Null)))
            {
                Some(s) => s,
                None => continue,
            };
            if id.is_empty() {
                continue;
            }
            let name = js_truthy_string(m.get("name").unwrap_or(&Value::Null))
                .or_else(|| js_truthy_string(m.get("displayName").unwrap_or(&Value::Null)))
                .unwrap_or_else(|| id.clone());
            if let Some(slot) = catalog.iter_mut().find(|(k, _)| *k == id) {
                slot.1 = name;
            } else {
                catalog.push((id, name));
            }
        }
    }

    let mut ids: Vec<String> = Vec::new();
    if let Some(arr) = data.get("agents").and_then(|v| v.as_array()) {
        for a in arr {
            if !a.is_object() {
                continue;
            }
            if a.get("name").and_then(|v| v.as_str()) == Some("cli") {
                if let Some(ms) = a.get("models").and_then(|v| v.as_array()) {
                    ids = ms.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect();
                    break;
                }
            }
        }
    }
    if ids.is_empty() {
        ids = catalog.iter().map(|(k, _)| k.clone()).collect();
    }
    let models: Vec<Value> = ids
        .iter()
        .filter(|id| !matches!(id.as_str(), "auto" | "default-model"))
        .map(|id| {
            let name = catalog
                .iter()
                .find(|(k, _)| k == id)
                .map(|(_, n)| n.clone())
                .unwrap_or_else(|| id.clone());
            json!({ "id": id, "name": name })
        })
        .collect();
    if models.is_empty() {
        None
    } else {
        Some(models)
    }
}

async fn wb_models(core: &Core, args: &[Value]) -> Value {
    let region = parse_region(args.first().and_then(|v| v.as_str()));
    let token = args.get(1).and_then(|v| v.as_str()).unwrap_or("");
    match try_fetch_models(core, region, token).await {
        Some(list) => Value::Array(list),
        None => Value::Array(fallback_models(region)),
    }
}

// ===== 账号池与积分（v1.4.13-pre11）=====

/// 稳定 id：region + 账号标识的哈希，用于选中与删除（逐位模拟 JS 的 32 位有符号哈希）。
fn account_id(region: &str, account: &str) -> String {
    let seed = format!("{}|{}", region, account);
    let mut hash: i32 = 0;
    for u in seed.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(u as i32);
    }
    let abs: u64 = if hash == i32::MIN { 2_147_483_648 } else { hash.unsigned_abs() as u64 };
    format!("wb_{}", to_base36(abs))
}

fn account_json(region: &str, account: &str, expires_at: f64, origin: &str) -> Value {
    json!({
        "id": account_id(region, account),
        "region": region,
        "account": if account.is_empty() { "(未命名)" } else { account },
        "expiresAt": json_num_f64(expires_at),
        "origin": origin,
        "active": false
    })
}

/// 列出全部可用账号（本机桌面端 + 已保存的网页登录）。
/// 同一账号在多处出现时以「本机桌面端」为准——它的 token 是活的。
async fn wb_accounts(core: &Core) -> Value {
    let local = read_local_credentials().await;
    let saved = load_saved_credential(core);
    let mut out: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for cred in &local {
        let region = cred.get("region").and_then(|v| v.as_str()).unwrap_or("cn").to_string();
        let account = cred.get("account").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let expires_at = cred.get("expiresAt").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let key = format!("{}|{}", region, account);
        if seen.iter().any(|k| *k == key) {
            continue;
        }
        seen.push(key);
        out.push(account_json(&region, &account, expires_at, "local"));
    }
    if !saved.is_null() {
        let region = saved.get("region").and_then(|v| v.as_str()).unwrap_or("cn").to_string();
        let account = saved.get("account").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let expires_at = saved.get("expiresAt").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let key = format!("{}|{}", region, account);
        if !seen.iter().any(|k| *k == key) {
            out.push(account_json(&region, &account, expires_at, "saved"));
        }
    }
    Value::Array(out)
}

/// 查账号积分。走上游的 credits 接口；上游不提供 / 失败一律返回 null——不猜、不用本地统计冒充。
async fn fetch_credits(core: &Core, cred: &Value) -> Value {
    let region = parse_region(cred.get("region").and_then(|v| v.as_str()));
    let token = cred.get("accessToken").and_then(|v| v.as_str()).unwrap_or("");
    let url = format!("{}/v2/billing/meter/get-user-resource", region.base());
    let resp = match core
        .http_long
        .post(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .header("User-Agent", PRODUCT_UA)
        .header("X-Product", "SaaS")
        .header("X-Requested-With", "XMLHttpRequest")
        .body("{}")
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if !resp.status().is_success() {
        return Value::Null;
    }
    let Ok(text) = resp.text().await else {
        return Value::Null;
    };
    let Ok(doc) = serde_json::from_str::<Value>(&text) else {
        return Value::Null;
    };
    let data = envelope_data(&doc);
    // 上游字段名不稳定，按已知的几个候选取；取不到就当没有
    let num = |keys: &[&str]| -> Option<f64> {
        for k in keys {
            if let Some(v) = data.get(*k).and_then(|x| x.as_f64()) {
                if v.is_finite() {
                    return Some(v);
                }
            }
        }
        None
    };
    let remaining = num(&["remainCredit", "remainingCredit", "credit", "balance", "remain"]);
    let used = num(&["usedCredit", "used", "consume", "usedCredits"]);
    if remaining.is_none() && used.is_none() {
        return Value::Null;
    }
    json!({
        "remaining": json_num_f64(remaining.unwrap_or(0.0)),
        "used": json_num_f64(used.unwrap_or(0.0))
    })
}

/// 最近一次对话消耗的积分。
fn last_credits_json() -> Value {
    let v = f64::from_bits(LAST_CREDITS.load(Ordering::Relaxed));
    if v.fract() == 0.0 && v.abs() < 9e15 {
        json!(v as i64)
    } else {
        json!(v)
    }
}

/// 发一次 chat；返回首个 choice 的文本（SSE 流式响应整段读完后按行拼）。
///
/// 网关有两道门，缺一即 400 / code 11128：
/// 1. messages[0] 必须是 system（ensureSystemHead）；
/// 2. 必须带官方客户端的对话身份三元组 X-Conversation-ID / -Request-ID / -Message-ID
///    （每个请求都重新生成）。
/// 国内版还要带 X-Product: SaaS 和 copilot.tencent.com 这个网关（codebuddy.cn 是 401）。
async fn wb_chat(core: &Core, args: &[Value]) -> Result<Value, String> {
    let cred = args.first().cloned().unwrap_or(Value::Null);
    let model = args.get(1).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let messages = args.get(2).cloned().unwrap_or(Value::Null);
    // Electron 里 temperature 省略时走默认参数 0.7；经 JSON 桥接的 undefined 会变成 null，同样按 0.7 处理
    let temperature: Value = match args.get(3) {
        None | Some(Value::Null) => json!(0.7),
        Some(v) => v.clone(),
    };
    let region = parse_region(cred.get("region").and_then(|v| v.as_str()));
    let domain = cred.get("domain").and_then(|v| v.as_str()).unwrap_or("").to_string();
    // 与 Electron 的 regionOfCredential 同口径：凭据带 domain 时以 domain 判区域，否则看 region 字段
    let region = if domain.trim().is_empty() {
        region
    } else {
        region_of_domain(&domain)
    };
    let origin = origin_referer(region, &domain);
    let token = cred.get("accessToken").and_then(|v| v.as_str()).unwrap_or("").to_string();

    let mut wire: Vec<Value> = match messages {
        Value::Array(arr) => arr,
        _ => Vec::new(),
    };
    let head_is_system =
        wire.first().and_then(|h| h.get("role")).and_then(|r| r.as_str()) == Some("system");
    if !head_is_system {
        wire.insert(0, json!({ "role": "system", "content": "You are a helpful assistant." }));
    }
    let message_id = random_id();
    let body = json!({
        "model": model,
        "messages": wire,
        "temperature": temperature,
        "stream": true
    });
    let url = format!("{}/v2/chat/completions", chat_base(region, &domain));
    let resp = core
        .http_long
        .post(&url)
        .header("Content-Type", "application/json")
        .header("Accept", "text/event-stream")
        .header("Authorization", format!("Bearer {}", token))
        .header("User-Agent", CHAT_UA)
        .header("X-Product", "SaaS")
        .header("X-Requested-With", "XMLHttpRequest")
        .header("Origin", origin)
        .header("Referer", format!("{}/", origin))
        .header("X-Conversation-ID", random_id())
        .header("X-Conversation-Request-ID", random_id())
        .header("X-Conversation-Message-ID", message_id)
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("WorkBuddy 网络请求失败：{}", e))?;

    let status = resp.status();
    if !status.is_success() {
        let body_text = resp.text().await.unwrap_or_default();
        let suffix = if body_text.is_empty() {
            String::new()
        } else {
            format!("：{}", utf16_slice(&body_text, 160))
        };
        return Err(format!("WorkBuddy 请求失败（{}）{}", status.as_u16(), suffix));
    }
    let raw = resp
        .text()
        .await
        .map_err(|e| format!("WorkBuddy 响应读取失败：{}", e))?;
    let mut text = String::new();
    let mut credits_used = 0.0f64;
    for line in raw.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some(rest) = line.strip_prefix("data:") else { continue };
        let payload = rest.trim();
        if payload.is_empty() || payload == "[DONE]" {
            continue;
        }
        let Ok(chunk) = serde_json::from_str::<Value>(payload) else {
            continue; // 单块解析失败不致命
        };
        // 业务错误也可能以 SSE 块的形式回来
        if let Some(code) = chunk.get("code").and_then(|v| v.as_f64()) {
            if code != 0.0 {
                let suffix = match chunk.get("msg").and_then(js_truthy_string) {
                    Some(m) => format!("：{}", m),
                    None => String::new(),
                };
                return Err(format!("WorkBuddy 返回错误 {}{}", fmt_js_num(code), suffix));
            }
        }
        if let Some(usage) = chunk.get("usage") {
            let c = usage
                .get("credit")
                .filter(|v| !v.is_null())
                .or_else(|| usage.get("credits").filter(|v| !v.is_null()));
            if let Some(c) = c.and_then(|v| v.as_f64()) {
                if c > 0.0 {
                    credits_used += c;
                }
            }
        }
        if let Some(content) = chunk
            .get("choices")
            .and_then(|c| c.get(0))
            .and_then(|c| c.get("delta"))
            .and_then(|d| d.get("content"))
        {
            match content {
                Value::String(s) => text.push_str(s),
                Value::Number(n) => text.push_str(&n.to_string()),
                Value::Bool(b) => text.push_str(if *b { "true" } else { "false" }),
                _ => {}
            }
        }
    }
    if text.trim().is_empty() {
        return Err("WorkBuddy 返回内容为空".to_string());
    }
    // 积分随最后一次调用累积到进程内，由 wb:last-credits 取走（不污染返回值）
    LAST_CREDITS.store(credits_used.to_bits(), Ordering::Relaxed);
    Ok(Value::String(text))
}

// ============================================================================
// DPAPI（Windows 当前用户作用域；密文 = enc: + base64(DPAPI blob)）
// 与 extras.rs 里的实现同源（那份是私有的，这里复制一份，不改 extras.rs）。
// ============================================================================

#[cfg(windows)]
mod dpapi {
    use std::ffi::c_void;

    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };

    // LocalFree 在 windows-sys 里属于 Win32_System_Memory（Cargo.toml 未启用该 feature），
    // 直接声明 kernel32 导入，避免新增 feature/依赖。
    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(hmem: *mut c_void) -> *mut c_void;
    }

    pub fn protect(plain: &[u8]) -> Option<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: plain.len() as u32,
            pbData: plain.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        // 与 Electron safeStorage（Windows 上直接调 DPAPI）一致：无额外熵、禁止 UI 提示
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let out = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            LocalFree(output.pbData as *mut c_void);
        }
        Some(out)
    }

    pub fn unprotect(blob: &[u8]) -> Option<Vec<u8>> {
        if blob.is_empty() {
            return None;
        }
        let input = CRYPT_INTEGER_BLOB {
            cbData: blob.len() as u32,
            pbData: blob.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let out = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            LocalFree(output.pbData as *mut c_void);
        }
        Some(out)
    }
}

#[cfg(not(windows))]
mod dpapi {
    pub fn protect(_plain: &[u8]) -> Option<Vec<u8>> {
        None
    }
    pub fn unprotect(_blob: &[u8]) -> Option<Vec<u8>> {
        None
    }
}

// ============================================================================
// 纯 Rust AES-256-GCM 解密（仅用于解开桌面端凭据的加密字段；不引入新依赖）
// ============================================================================

mod aes_gcm {
    //! AES-256-GCM 解密并校验 16 字节认证标签；任何校验失败都返回 None。
    //! 只做 GCM 需要的两件事：AES 单块前向加密（CTR 密钥流 / E(J0)）与 GHASH。
    //! AES S 盒不抄表：由 GF(2^8) 逆元 + 仿射变换现场推导，避免手抄常量出错。

    fn gf_mul(mut a: u8, mut b: u8) -> u8 {
        let mut p = 0u8;
        for _ in 0..8 {
            if b & 1 != 0 {
                p ^= a;
            }
            let hi = a & 0x80;
            a <<= 1;
            if hi != 0 {
                a ^= 0x1b;
            }
            b >>= 1;
        }
        p
    }

    fn gf_pow(mut a: u8, mut e: u32) -> u8 {
        let mut r = 1u8;
        while e > 0 {
            if e & 1 == 1 {
                r = gf_mul(r, a);
            }
            a = gf_mul(a, a);
            e >>= 1;
        }
        r
    }

    fn build_sbox() -> [u8; 256] {
        let mut s = [0u8; 256];
        for (x, slot) in s.iter_mut().enumerate() {
            let inv = if x == 0 { 0u8 } else { gf_pow(x as u8, 254) };
            *slot = inv
                ^ inv.rotate_left(1)
                ^ inv.rotate_left(2)
                ^ inv.rotate_left(3)
                ^ inv.rotate_left(4)
                ^ 0x63;
        }
        s
    }

    struct Aes256 {
        rk: [[u8; 16]; 15],
        sbox: [u8; 256],
    }

    impl Aes256 {
        fn new(key: &[u8; 32]) -> Self {
            let sbox = build_sbox();
            let mut w = [[0u8; 4]; 60];
            for i in 0..8 {
                w[i] = [key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]];
            }
            let mut rcon = 1u8;
            for i in 8..60 {
                let mut t = w[i - 1];
                if i % 8 == 0 {
                    // RotWord + SubWord + Rcon
                    t = [
                        sbox[t[1] as usize] ^ rcon,
                        sbox[t[2] as usize],
                        sbox[t[3] as usize],
                        sbox[t[0] as usize],
                    ];
                    rcon = gf_mul(rcon, 2);
                } else if i % 8 == 4 {
                    // SubWord
                    t = [
                        sbox[t[0] as usize],
                        sbox[t[1] as usize],
                        sbox[t[2] as usize],
                        sbox[t[3] as usize],
                    ];
                }
                for j in 0..4 {
                    w[i][j] = w[i - 8][j] ^ t[j];
                }
            }
            let mut rk = [[0u8; 16]; 15];
            for r in 0..15 {
                for c in 0..4 {
                    for j in 0..4 {
                        rk[r][4 * c + j] = w[4 * r + c][j];
                    }
                }
            }
            Self { rk, sbox }
        }

        fn encrypt_block(&self, input: &[u8; 16]) -> [u8; 16] {
            let mut s = *input;
            for i in 0..16 {
                s[i] ^= self.rk[0][i];
            }
            for r in 1..15 {
                for b in s.iter_mut() {
                    *b = self.sbox[*b as usize];
                }
                // ShiftRows：state[4c + row]，每行左移 row 列
                let t = s;
                for c in 0..4 {
                    for row in 0..4 {
                        s[4 * c + row] = t[4 * ((c + row) % 4) + row];
                    }
                }
                if r != 14 {
                    // MixColumns
                    for c in 0..4 {
                        let a0 = s[4 * c];
                        let a1 = s[4 * c + 1];
                        let a2 = s[4 * c + 2];
                        let a3 = s[4 * c + 3];
                        s[4 * c] = gf_mul(a0, 2) ^ gf_mul(a1, 3) ^ a2 ^ a3;
                        s[4 * c + 1] = a0 ^ gf_mul(a1, 2) ^ gf_mul(a2, 3) ^ a3;
                        s[4 * c + 2] = a0 ^ a1 ^ gf_mul(a2, 2) ^ gf_mul(a3, 3);
                        s[4 * c + 3] = gf_mul(a0, 3) ^ a1 ^ a2 ^ gf_mul(a3, 2);
                    }
                }
                for i in 0..16 {
                    s[i] ^= self.rk[r][i];
                }
            }
            s
        }
    }

    /// GF(2^128) 乘法（多项式 x^128 + x^7 + x^2 + x + 1，块按大端位序）。
    fn gf128_mul(x: u128, y: u128) -> u128 {
        let mut z = 0u128;
        let mut v = y;
        for i in (0..128).rev() {
            if (x >> i) & 1 == 1 {
                z ^= v;
            }
            let lsb = v & 1;
            v >>= 1;
            if lsb == 1 {
                v ^= 0xe100_0000_0000_0000_0000_0000_0000_0000u128;
            }
        }
        z
    }

    fn ghash(h: u128, aad: &[u8], ct: &[u8]) -> u128 {
        let mut x = 0u128;
        for data in [aad, ct] {
            let mut off = 0usize;
            while off < data.len() {
                let n = (data.len() - off).min(16);
                let mut block = [0u8; 16];
                block[..n].copy_from_slice(&data[off..off + n]);
                x = gf128_mul(x ^ u128::from_be_bytes(block), h);
                off += 16;
            }
        }
        let mut len_block = [0u8; 16];
        len_block[..8].copy_from_slice(&((aad.len() as u64).wrapping_mul(8)).to_be_bytes());
        len_block[8..].copy_from_slice(&((ct.len() as u64).wrapping_mul(8)).to_be_bytes());
        gf128_mul(x ^ u128::from_be_bytes(len_block), h)
    }

    /// AES-256-GCM 解密：key 32B、nonce 任意长度（12B 走快速路径）、tag 16B；
    /// 标签不符（含数据被改）返回 None。
    pub fn decrypt(key: &[u8], nonce: &[u8], ciphertext: &[u8], aad: &[u8], tag: &[u8]) -> Option<Vec<u8>> {
        if key.len() != 32 || nonce.is_empty() || tag.len() != 16 {
            return None;
        }
        let key_arr: [u8; 32] = key.try_into().ok()?;
        let aes = Aes256::new(&key_arr);
        let h = u128::from_be_bytes(aes.encrypt_block(&[0u8; 16]));
        // J0：96 位 nonce 直接拼接计数器 1；否则 GHASH(H, {}, nonce)
        let j0: [u8; 16] = if nonce.len() == 12 {
            let mut b = [0u8; 16];
            b[..12].copy_from_slice(nonce);
            b[15] = 1;
            b
        } else {
            ghash(h, &[], nonce).to_be_bytes()
        };
        // 先验标签再解密：T = E_K(J0) XOR GHASH(H, AAD, C)
        let s = ghash(h, aad, ciphertext);
        let e_j0 = u128::from_be_bytes(aes.encrypt_block(&j0));
        let expected = (e_j0 ^ s).to_be_bytes();
        let mut diff = 0u8;
        for i in 0..16 {
            diff |= expected[i] ^ tag[i];
        }
        if diff != 0 {
            return None;
        }
        let mut out = Vec::with_capacity(ciphertext.len());
        let mut counter = j0;
        let mut off = 0usize;
        while off < ciphertext.len() {
            let c = u32::from_be_bytes([counter[12], counter[13], counter[14], counter[15]])
                .wrapping_add(1);
            counter[12..16].copy_from_slice(&c.to_be_bytes());
            let ks = aes.encrypt_block(&counter);
            let n = (ciphertext.len() - off).min(16);
            for i in 0..n {
                out.push(ciphertext[off + i] ^ ks[i]);
            }
            off += n;
        }
        Some(out)
    }
}
