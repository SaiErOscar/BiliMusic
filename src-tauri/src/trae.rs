//! Trae 中国版（国内版 personal cn）接入：读本机 Trae 中国版登录凭据（desktop storage.json / CLI JWT）、
//! 刷新令牌、拉模型目录、chat、积分查询。参考 I:\BiliMusic\dsh-connect-trae（上游 v4.20.5）。
//! 通道：trae:local-credentials / trae:saved-credential / trae:save-credential /
//!       trae:models / trae:chat / trae:accounts / trae:credits / trae:last-credits
//!
//! 与上游的对应关系（只做国内版 cn，忽略 sg / solo / solo-sg / 企业租户）：
//! - 凭据扫描：`paths.ts` 的 `traeStorageCandidates()` 只取 cn 候选
//!   （Windows `%APPDATA%\Trae CN` / `trae-cn`，macOS `Trae CN`，Linux `trae-cn` 等；
//!   CLI 仅 `~/.trae-cn/trae-jwt-token`）。desktop storage 里 `iCubeAuthInfo://icube.cloudide`
//!   用 `decrypt.ts` 的 AES-128-CBC + SHA-512 派生解密并校验明文前 64 字节 sha512(body)；
//!   CLI 是裸 JWT，读 payload.data.user_id 与 exp。
//! - 区域过滤：`region.ts` 的 `regionOfCredential`（userRegion 声明 → host 后缀 → edition），
//!   仅保留 cn；企业租户（tenantId 非空）不进入本地候选，个人账号才可用。
//! - 刷新：`refresh.ts`。注意：当前客户端契约 `/trae/api/v3/oauth/ExchangeToken` 需要
//!   DeviceProof（ECDSA P-256 签名，密钥在 storage.json 里），本文件没有 P-256 实现，
//!   因此只走上游保留的兜底契约 `/cloudide/api/v3/trae/oauth/ExchangeToken`（无 DeviceProof，
//!   ClientID=ono9krqynydwx5，ClientSecret='-'）；上游实测所有版本都仍应答 200。
//! - 模型目录：`solo.ts` 的 `get_detail_param`（CN agent-v3 名册 function='solo_agent'），
//!   请求体 / 请求头照 `buildTraeHeaders(profile:'model-detail')`。
//! - 对话：`agent-v3.ts` 的 `create_agent_task`（https://api5-normal.mchost.guru），
//!   消息按 `flattenMessagesForAgentV3` 展平，请求体用 AES-256-GCM 加密（base key 前 8 字节
//!   XOR salt，AAD=requestedAt），SSE 取 `thought` / `output` / `message` 的文本。
//! - 积分：`usage.ts` 的 `https://api.trae.cn/trae/api/v2/pay/web_user_ent_usage`，
//!   按 `web-status.ts` 的 `toCredits` 折算可用 / 已用。
//! - 已保存凭据：`core.data_dir/trae.json`，结构对齐 Electron workbuddy.json 风格
//!   （`enc` + 元数据），敏感字段用 Windows DPAPI 加密并加 `enc:` 前缀；读取同时兼容
//!   Electron safeStorage 的 `v10`/`v11` 前缀与 `DPAPI` 前缀。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256, Sha512};
use tauri::AppHandle;

use crate::state::Core;

// ============================================================================
// 常量（逐字对齐上游 dsh-connect-trae v4.20.5）
// ============================================================================

const TRAE_AUTH_STORAGE_KEY: &str = "iCubeAuthInfo://icube.cloudide";
const ICUBE_DC_PREFIX: &str = "iCubeAuthInfo://icube-dc:";

/// REGION_GATEWAYS.cn.chat：get_detail_param（solo_agent 名册）走这里。
const CN_CHAT_BASE: &str = "https://trae-api-cn.mchost.guru";
/// agent-v3 的 create_agent_task 网关（agent-v3.ts TRAE_AGENT_V3_ORIGIN）。
const AGENT_V3_ORIGIN: &str = "https://api5-normal.mchost.guru";
const TRAE_AGENT_TASK_PATH: &str = "/api/agent/v3/create_agent_task";
const TRAE_MODELS_PATH: &str = "/api/ide/v1/get_detail_param";
/// usage.ts TRAE_PAY_BASE。
const TRAE_PAY_BASE: &str = "https://api.trae.cn";
const TRAE_USAGE_PATH: &str = "/trae/api/v2/pay/web_user_ent_usage";
/// refresh.ts：当前契约与旧兜底契约；OAuth 默认主机。
const TRAE_EXCHANGE_TOKEN_PATH: &str = "/trae/api/v3/oauth/ExchangeToken";
const TRAE_LEGACY_EXCHANGE_TOKEN_PATH: &str = "/cloudide/api/v3/trae/oauth/ExchangeToken";
const DESKTOP_CLIENT_ID: &str = "ono9krqynydwx5";
const DEFAULT_REFRESH_HOST: &str = "https://api.trae.cn";
const CLI_DEFAULT_HOST: &str = "https://api.trae.cn";

const TRAE_APP_ID_PLACEHOLDER: &str = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";
/// agent-v3 默认基点（协议常量，非用户凭据；见 agent-v3.ts 注释）。
const AGENT_V3_DEFAULT_BASE_KEY_HEX: &str = "6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955";
const AGENT_V3_FALLBACK_VERSION: &str = "3.4.38";
const TRAE_VERSION_CODE_FALLBACK: &str = "20261124";
const AGENT_V3_AVAILABLE_TOOL_SLOTS: usize = 16;
const AVAILABLE_TERMINAL_TEXT: &str =
    "<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>";
const IMAGE_PLACEHOLDER: &str = "[图片：BiliMusic 当前版本暂不支持向 Trae 发送图片]";

const CRED_FILE: &str = "trae.json";

/// 最近一次对话消耗的积分，供 `trae:last-credits` 取走（f64 位模式存放，同 workbuddy）。
static LAST_CREDITS: AtomicU64 = AtomicU64::new(0);

/// 刷新后的凭据进程内缓存：key = 旧 accessToken（及新 accessToken），value = 新凭据。
/// 渲染层手里可能一直拿着旧 cred 对象；缓存避免同一份过期凭据每次调用都去刷新一次。
static REFRESHED: Mutex<Option<HashMap<String, Cred>>> = Mutex::new(None);

// ============================================================================
// 统一入口
// ============================================================================

pub async fn handle(_app: &AppHandle, core: &Core, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match channel {
        "trae:local-credentials" => Some(Ok(Value::Array(local_credentials_json()))),
        "trae:saved-credential" => Some(Ok(load_saved_credential(core))),
        "trae:save-credential" => Some(Ok(save_credential(core, args.first().unwrap_or(&Value::Null)))),
        "trae:models" => Some(trae_models(core, args).await),
        "trae:chat" => Some(trae_chat(core, args).await),
        "trae:accounts" => Some(Ok(Value::Array(list_accounts(core)))),
        "trae:credits" => Some(trae_credits(core, args).await),
        "trae:last-credits" => Some(Ok(last_credits_json())),
        _ => None,
    }
}

// ============================================================================
// 通用小工具
// ============================================================================

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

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

fn round4(n: f64) -> f64 {
    (n * 10_000.0).round() / 10_000.0
}

fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(h) = std::env::var_os("USERPROFILE") {
            if !h.is_empty() {
                return PathBuf::from(h);
            }
        }
    }
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

fn b64_decode_flexible(s: &str) -> Option<Vec<u8>> {
    let cleaned: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    if let Ok(v) = base64::engine::general_purpose::STANDARD.decode(&cleaned) {
        return Some(v);
    }
    let unpadded = cleaned.trim_end_matches('=');
    base64::engine::general_purpose::STANDARD_NO_PAD.decode(unpadded).ok()
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let mut t = s.replace('-', "+").replace('_', "/");
    while t.len() % 4 != 0 {
        t.push('=');
    }
    base64::engine::general_purpose::STANDARD.decode(t).ok()
}

fn random_hex(bytes: usize) -> String {
    let b = uuid::Uuid::new_v4().into_bytes();
    let mut out = String::new();
    let mut i = 0;
    while out.len() < bytes * 2 {
        out.push_str(&format!("{:02x}", b[i % b.len()]));
        i += 1;
    }
    out
}

fn opt_nonempty_str(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

/// 近似 JS `Number(v)`/`Date.parse(v)` 的时间归一化：数字或数字字符串，>1e12 视为毫秒，
/// 否则视为秒；ISO/RFC3339 字符串走内置解析。
fn time_to_ms(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    match v {
        Value::Number(n) => {
            let f = n.as_f64()?;
            if f.is_finite() && f > 0.0 {
                Some(if f > 1e12 { f as i64 } else { (f * 1000.0) as i64 })
            } else {
                None
            }
        }
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return None;
            }
            if let Ok(f) = t.parse::<f64>() {
                if f.is_finite() && f > 0.0 {
                    return Some(if f > 1e12 { f as i64 } else { (f * 1000.0) as i64 });
                }
            }
            parse_rfc3339_ms(t)
        }
        _ => None,
    }
}

/// 最小 RFC3339 解析（`YYYY-MM-DD[T ]HH:MM:SS[.fff][Z|±HH:MM]`），用于 TokenExpireAt 之类的字符串。
fn parse_rfc3339_ms(s: &str) -> Option<i64> {
    let bytes = s.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let num = |a: usize, b: usize| -> Option<i64> { s.get(a..b)?.parse::<i64>().ok() };
    let y = num(0, 4)?;
    let mo = num(5, 7)?;
    let d = num(8, 10)?;
    let h = num(11, 13)?;
    let mi = num(14, 16)?;
    let se = num(17, 19)?;
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let mut idx = 19usize;
    let mut frac_ms = 0i64;
    if s.as_bytes().get(idx) == Some(&b'.') {
        let start = idx + 1;
        let mut end = start;
        while end < bytes.len() && bytes[end].is_ascii_digit() {
            end += 1;
        }
        let digits = &s[start..end];
        let mut ms_digits = digits.chars().take(3).collect::<String>();
        while ms_digits.len() < 3 {
            ms_digits.push('0');
        }
        frac_ms = ms_digits.parse::<i64>().unwrap_or(0);
        idx = end;
    }
    let mut offset_min = 0i64;
    if idx < bytes.len() {
        match bytes[idx] {
            b'Z' | b'z' => {}
            b'+' | b'-' => {
                let sign = if bytes[idx] == b'-' { -1 } else { 1 };
                let oh = s.get(idx + 1..idx + 3)?.parse::<i64>().ok()?;
                let om = if s.len() >= idx + 6 { s.get(idx + 4..idx + 6)?.parse::<i64>().ok()? } else { 0 };
                offset_min = sign * (oh * 60 + om);
            }
            _ => {}
        }
    }
    let days = days_from_civil(y, mo as u32, d as u32);
    let secs = days * 86400 + h * 3600 + mi * 60 + se - offset_min * 60;
    Some(secs * 1000 + frac_ms)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m as i64 - 3 } else { m as i64 + 9 };
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn platform_str() -> &'static str {
    #[cfg(windows)]
    {
        "windows"
    }
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "linux"
    }
}

fn platform_header() -> &'static str {
    #[cfg(windows)]
    {
        "windows"
    }
    #[cfg(target_os = "macos")]
    {
        "mac"
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "linux"
    }
}

fn system_type() -> &'static str {
    #[cfg(windows)]
    {
        "Windows"
    }
    #[cfg(target_os = "macos")]
    {
        "macOS"
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "Linux"
    }
}

fn host_os_label() -> String {
    #[cfg(windows)]
    {
        windows_product_name().unwrap_or_else(|| "Windows".to_string())
    }
    #[cfg(target_os = "macos")]
    {
        "macOS".to_string()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "Linux".to_string()
    }
}

#[cfg(windows)]
fn windows_product_name() -> Option<String> {
    use winreg::enums::HKEY_LOCAL_MACHINE;
    use winreg::RegKey;
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let key = hklm.open_subkey("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion").ok()?;
    let v: String = key.get_value("ProductName").ok()?;
    let t = v.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

/// 近似 agent-v3.ts `deviceCpuOf`：Intel / AMD（无法识别时回退 Intel）。
fn device_cpu() -> String {
    let raw = std::env::var("PROCESSOR_IDENTIFIER").unwrap_or_default().to_lowercase();
    if raw.contains("amd") {
        "AMD".to_string()
    } else {
        "Intel".to_string()
    }
}

fn device_brand() -> String {
    std::env::var("TRAE_DEVICE_BRAND")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "All Series".to_string())
}

/// 近似 encodeURIComponent（application/x-www-form-urlencoded 的 '+' 不行，必须 %20）。
fn encode_uri_component(s: &str) -> String {
    const SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(s, SET).to_string()
}

// ============================================================================
// 上游 crypto：AES-128-CBC 解密 Trae storage 认证值（decrypt.ts）
// ============================================================================

const SALT_A: [u8; 64] = [
    82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
    84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
];
const SALT_B: [u8; 64] = [
    31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
    160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
];
const SALT_C: [u8; 64] = [
    191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176, 135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156,
    51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6, 18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
];
const SALT_D: [u8; 64] = [
    246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145, 50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106,
    175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154, 86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170,
];

fn xor_salt(a: &[u8; 64], b: &[u8; 64]) -> [u8; 64] {
    let mut out = [0u8; 64];
    for i in 0..64 {
        out[i] = a[i] ^ b[i];
    }
    out
}

fn aes128_cbc_decrypt(key: &[u8], iv: &[u8], ciphertext: &[u8]) -> Option<Vec<u8>> {
    use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
    type Aes128CbcDec = cbc::Decryptor<aes::Aes128>;
    if key.len() != 16 || iv.len() != 16 || ciphertext.is_empty() || ciphertext.len() % 16 != 0 {
        return None;
    }
    let k: [u8; 16] = key.try_into().ok()?;
    let i: [u8; 16] = iv.try_into().ok()?;
    Aes128CbcDec::new(&k.into(), &i.into())
        .decrypt_padded_vec_mut::<Pkcs7>(ciphertext)
        .ok()
}

/// decrypt.ts `decryptTraeStorageValue`：header 判定 aes / aes-private，随机数 32 字节 +
/// AES-128-CBC 密文；key/iv = sha512(sha512(random) || salt) 的前 / 次 16 字节；
/// 明文前 64 字节是 sha512(body)。
fn decrypt_trae_storage_value(encoded: &str) -> Result<String, String> {
    let buffer = b64_decode_flexible(encoded.trim()).ok_or_else(|| "Trae 凭据密文不是有效的 base64".to_string())?;
    if buffer.len() <= 102 {
        return Err("Trae 凭据密文过短".to_string());
    }
    let private = if &buffer[..6] == [0x74, 0x63, 0x05, 0x10, 0x00, 0x00] {
        false
    } else if &buffer[..6] == [18, 57, 32, 32, 2, 3] {
        true
    } else {
        return Err("不支持的 Trae 凭据加密头".to_string());
    };
    let random = &buffer[6..38];
    let encrypted = &buffer[38..];
    let salt = if private { xor_salt(&SALT_C, &SALT_D) } else { xor_salt(&SALT_A, &SALT_B) };
    let first = Sha512::digest(random);
    let mut h = Sha512::new();
    h.update(first);
    h.update(salt);
    let derived = h.finalize();
    let decrypted = aes128_cbc_decrypt(&derived[..16], &derived[16..32], encrypted)
        .ok_or_else(|| "Trae 凭据解密失败（AES-128-CBC）".to_string())?;
    if decrypted.len() < 64 {
        return Err("Trae 凭据明文过短".to_string());
    }
    let expected = &decrypted[..64];
    let body = &decrypted[64..];
    let actual = Sha512::digest(body);
    if expected != &actual[..] {
        return Err("Trae 凭据完整性校验失败".to_string());
    }
    Ok(String::from_utf8_lossy(body).into_owned())
}

/// decrypt.ts `parseTraeAuthValue`：以 `{` 开头视为明文 JSON，否则先解密。
fn parse_trae_auth_value(value: &str) -> Result<Value, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("Trae auth value is empty".to_string());
    }
    let plaintext = if trimmed.starts_with('{') {
        trimmed.to_string()
    } else {
        decrypt_trae_storage_value(trimmed)?
    };
    serde_json::from_str::<Value>(&plaintext).map_err(|e| format!("Trae auth JSON 解析失败：{}", e))
}

/// decrypt.ts `parseTraeStorageDocument`。
fn parse_trae_storage_document(text: &str) -> Result<Value, String> {
    let parsed: Value = serde_json::from_str(text).map_err(|e| format!("Trae storage.json 解析失败：{}", e))?;
    if !parsed.is_object() {
        return Err("Trae storage 文档必须是 JSON 对象".to_string());
    }
    let value = parsed
        .get(TRAE_AUTH_STORAGE_KEY)
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("Trae storage 文档缺少 {}", TRAE_AUTH_STORAGE_KEY))?;
    parse_trae_auth_value(value)
}

struct CliClaims {
    access_token: String,
    user_id: String,
    expires_at_ms: Option<i64>,
}

/// decrypt.ts `parseTraeCliToken`：裸 JWT 或 `{token|accessToken|jwt}` 包装；读 `data.user_id` 与 `exp`。
fn parse_trae_cli_token(text: &str) -> Result<CliClaims, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("Trae CLI token 文件为空".to_string());
    }
    let mut token = trimmed.to_string();
    if trimmed.starts_with('{') {
        let envelope: Value = serde_json::from_str(trimmed).map_err(|_| "Trae CLI token 文件不是有效 JSON".to_string())?;
        let candidate = envelope
            .get("token")
            .or_else(|| envelope.get("accessToken"))
            .or_else(|| envelope.get("jwt"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if candidate.is_empty() {
            return Err("Trae CLI token 文档缺少 token 字段".to_string());
        }
        token = candidate;
    }
    let segments: Vec<&str> = token.split('.').collect();
    if segments.len() != 3 || segments.iter().any(|s| s.is_empty()) {
        return Err("Trae CLI token 不是三段式 JWT".to_string());
    }
    let payload_raw = b64url_decode(segments[1]).ok_or_else(|| "Trae CLI token payload 不是有效的 base64url".to_string())?;
    let payload: Value =
        serde_json::from_slice(&payload_raw).map_err(|_| "Trae CLI token payload 不是有效的 JSON".to_string())?;
    let data = payload.get("data").filter(|v| v.is_object());
    let user_id = data
        .and_then(|d| d.get("user_id"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_default();
    if user_id.is_empty() {
        return Err("Trae CLI token 缺少 data.user_id 声明".to_string());
    }
    let expires_at_ms = payload.get("exp").and_then(|v| v.as_f64()).filter(|n| n.is_finite() && *n > 0.0).map(|n| (n * 1000.0) as i64);
    Ok(CliClaims {
        access_token: token,
        user_id,
        expires_at_ms,
    })
}

// ============================================================================
// 区域判定（region.ts）
// ============================================================================

fn region_of_user_region(value: Option<&Value>) -> Option<&'static str> {
    let raw = match value {
        Some(Value::Object(m)) => m.get("region"),
        Some(Value::String(_)) => value,
        _ => None,
    };
    let s = raw.and_then(|v| v.as_str())?.trim().to_lowercase();
    if s == "cn" {
        Some("cn")
    } else if s == "sg" || s == "ai" {
        Some("ai")
    } else if s == "us" {
        Some("us")
    } else {
        None
    }
}

fn region_of_host(host: &str) -> Option<&'static str> {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.starts_with("http") {
        trimmed.to_string()
    } else {
        format!("https://{}", trimmed)
    };
    let hostname = url::Url::parse(&candidate).ok()?.host_str()?.to_lowercase();
    if hostname == "traeapi.us" || hostname.ends_with(".traeapi.us") {
        Some("us")
    } else if hostname == "trae.ai" || hostname.ends_with(".trae.ai") {
        Some("ai")
    } else if hostname == "trae.cn" || hostname.ends_with(".trae.cn") || hostname.ends_with(".trae.com.cn") {
        Some("cn")
    } else {
        None
    }
}

// ============================================================================
// 凭据模型（auth.ts TraeCredential）
// ============================================================================

#[derive(Clone, Debug)]
struct Cred {
    access_token: String,
    refresh_token: Option<String>,
    user_id: String,
    account_name: Option<String>,
    tenant_id: Option<String>,
    host: String,
    user_region: Option<String>,
    uid_fusion_info: Option<Value>,
    expires_at_ms: i64,
    refresh_expires_at_ms: Option<i64>,
    edition: String,
    source: String,
}

impl Cred {
    fn region(&self) -> &'static str {
        let ur_val = self.user_region.as_ref().map(|s| Value::String(s.clone()));
        if let Some(r) = region_of_user_region(ur_val.as_ref()) {
            return r;
        }
        if let Some(r) = region_of_host(&self.host) {
            return r;
        }
        if self.edition == "sg" || self.edition == "solo-sg" {
            "ai"
        } else {
            "cn"
        }
    }

    fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("accessToken".to_string(), Value::String(self.access_token.clone()));
        if let Some(r) = &self.refresh_token {
            if !r.is_empty() {
                m.insert("refreshToken".to_string(), Value::String(r.clone()));
            }
        }
        m.insert("userId".to_string(), Value::String(self.user_id.clone()));
        let display = self
            .account_name
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| if self.user_id.is_empty() { "(未命名)".to_string() } else { self.user_id.clone() });
        if let Some(a) = &self.account_name {
            if !a.is_empty() {
                m.insert("accountName".to_string(), Value::String(a.clone()));
            }
        }
        // 渲染层不同的显示习惯：name / account 都是 accountName 的别名。
        m.insert("name".to_string(), Value::String(display.clone()));
        m.insert("account".to_string(), Value::String(display));
        if let Some(t) = &self.tenant_id {
            if !t.is_empty() {
                m.insert("tenantId".to_string(), Value::String(t.clone()));
            }
        }
        m.insert("host".to_string(), Value::String(self.host.clone()));
        if let Some(r) = &self.user_region {
            if !r.is_empty() {
                m.insert("userRegion".to_string(), Value::String(r.clone()));
            }
        }
        if let Some(f) = &self.uid_fusion_info {
            m.insert("uidFusionInfo".to_string(), f.clone());
        }
        m.insert("expiresAtMs".to_string(), json!(self.expires_at_ms));
        if let Some(r) = self.refresh_expires_at_ms {
            m.insert("refreshExpiresAtMs".to_string(), json!(r));
        }
        m.insert("edition".to_string(), Value::String("cn".to_string()));
        m.insert("region".to_string(), Value::String("cn".to_string()));
        m.insert("source".to_string(), Value::String(self.source.clone()));
        Value::Object(m)
    }
}

fn normalize_uid_fusion_info(value: Option<&Value>) -> Option<Value> {
    let obj = value?.as_object()?;
    let mut out = Map::new();
    for k in ["businessUid", "oldUid", "newUid"] {
        if let Some(v) = obj.get(k).and_then(|x| x.as_str()) {
            if !v.is_empty() {
                out.insert(k.to_string(), Value::String(v.to_string()));
            }
        }
    }
    if let Some(v) = obj.get("businessStatus").and_then(|x| x.as_f64()) {
        if v.is_finite() {
            out.insert("businessStatus".to_string(), json!(v));
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

fn user_region_of(value: Option<&Value>) -> Option<String> {
    let raw = match value? {
        Value::Object(m) => m.get("region")?,
        other => other,
    };
    let s = raw.as_str()?.trim();
    if s.is_empty() {
        None
    } else {
        Some(s.to_string())
    }
}

fn host_of_credential(value: &Map<String, Value>, account: Option<&Map<String, Value>>) -> String {
    if let Some(h) = opt_nonempty_str(value.get("host")) {
        return h;
    }
    if let Some(acc) = account {
        if let Some(boot) = acc.get("saasBootConfig").and_then(|v| v.as_object()) {
            if let Some(api) = opt_nonempty_str(boot.get("apiHost")) {
                return api;
            }
        }
    }
    String::new()
}

/// auth.ts `normalizeTraeCredential`（仅 cn edition）。
fn normalize_credential(raw: &Value, edition: &str, source: &str) -> Option<Cred> {
    let value = raw.as_object()?;
    let access_token = opt_nonempty_str(value.get("token")).or_else(|| opt_nonempty_str(value.get("accessToken")))?;
    let expires_at_ms = time_to_ms(value.get("expiredAt").or_else(|| value.get("expiresAt"))).unwrap_or(0);
    let refresh_expires_at_ms = time_to_ms(value.get("refreshExpiredAt").or_else(|| value.get("refreshExpiresAt")));
    let refresh_token = opt_nonempty_str(value.get("refreshToken"));
    let user_region = user_region_of(value.get("userRegion"));
    let account = value.get("account").and_then(|v| v.as_object());
    let account_name = account.and_then(|a| opt_nonempty_str(a.get("username")));
    let tenant_id = account.and_then(|a| match a.get("tenant_id") {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    });
    let uid_fusion_info = normalize_uid_fusion_info(value.get("uidFusionInfo"));
    let host = host_of_credential(value, account);
    let user_id = opt_nonempty_str(value.get("userId")).unwrap_or_default();
    Some(Cred {
        access_token,
        refresh_token,
        user_id,
        account_name,
        tenant_id,
        host,
        user_region,
        uid_fusion_info,
        expires_at_ms,
        refresh_expires_at_ms,
        edition: edition.to_string(),
        source: source.to_string(),
    })
}

/// 渲染层传入的 cred JSON → Cred（同时兼容 saved / localCredentials 的字段名）。
fn cred_from_json(v: &Value) -> Result<Cred, String> {
    let obj = v.as_object().ok_or_else(|| "Trae 凭据格式无效".to_string())?;
    let token = obj
        .get("accessToken")
        .or_else(|| obj.get("token"))
        .and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if token.is_empty() {
        return Err("Trae 凭据缺少访问令牌（accessToken）".to_string());
    }
    let edition_in = obj.get("edition").and_then(|x| x.as_str()).unwrap_or("cn");
    if edition_in != "cn" {
        return Err(format!("当前仅支持 Trae 国内版（cn）凭据，收到：{}", edition_in));
    }
    let mut raw = Map::new();
    raw.insert("token".to_string(), Value::String(token));
    if let Some(rt) = obj.get("refreshToken").and_then(|x| x.as_str()) {
        if !rt.is_empty() {
            raw.insert("refreshToken".to_string(), Value::String(rt.to_string()));
        }
    }
    let uid = obj.get("userId").and_then(|x| x.as_str()).unwrap_or("");
    raw.insert("userId".to_string(), Value::String(uid.to_string()));
    if let Some(h) = obj.get("host").and_then(|x| x.as_str()) {
        raw.insert("host".to_string(), Value::String(h.to_string()));
    }
    if let Some(ur) = obj.get("userRegion") {
        if !ur.is_null() {
            raw.insert("userRegion".to_string(), ur.clone());
        }
    }
    if let Some(fi) = obj.get("uidFusionInfo") {
        if fi.is_object() {
            raw.insert("uidFusionInfo".to_string(), fi.clone());
        }
    }
    let mut account = Map::new();
    if let Some(an) = obj
        .get("accountName")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| obj.get("account").and_then(|x| x.as_str()).filter(|s| !s.is_empty()))
    {
        account.insert("username".to_string(), Value::String(an.to_string()));
    }
    if let Some(t) = obj.get("tenantId") {
        if !t.is_null() {
            account.insert("tenant_id".to_string(), t.clone());
        }
    }
    if !account.is_empty() {
        raw.insert("account".to_string(), Value::Object(account));
    }
    if let Some(e) = obj.get("expiresAtMs").or_else(|| obj.get("expiresAt")).or_else(|| obj.get("expiredAt")) {
        if !e.is_null() {
            raw.insert("expiredAt".to_string(), e.clone());
        }
    }
    if let Some(e) = obj
        .get("refreshExpiresAtMs")
        .or_else(|| obj.get("refreshExpiresAt"))
        .or_else(|| obj.get("refreshExpiredAt"))
    {
        if !e.is_null() {
            raw.insert("refreshExpiredAt".to_string(), e.clone());
        }
    }
    let source = obj
        .get("source")
        .and_then(|x| x.as_str())
        .filter(|s| matches!(*s, "desktop" | "cli" | "dsh"))
        .unwrap_or("dsh");
    let cred = normalize_credential(&Value::Object(raw), "cn", source).ok_or_else(|| "Trae 凭据格式无效".to_string())?;
    if cred.region() != "cn" {
        return Err("该 Trae 凭据不属于国内版（cn）".to_string());
    }
    Ok(cred)
}

// ============================================================================
// 本机候选路径（paths.ts traeStorageCandidates，只取 cn）
// ============================================================================

#[derive(Clone, Copy, PartialEq, Eq)]
enum CandSource {
    Desktop,
    Cli,
}

struct Candidate {
    source: CandSource,
    path: PathBuf,
}

fn trae_cn_candidates() -> Vec<Candidate> {
    let home = home_dir();
    let mut out: Vec<Candidate> = Vec::new();
    let mut push_unique = |source: CandSource, path: PathBuf| {
        if !out.iter().any(|c| c.path == path) {
            out.push(Candidate { source, path });
        }
    };

    // desktop storage.json
    #[cfg(windows)]
    {
        let mut roots: Vec<PathBuf> = Vec::new();
        if let Some(v) = std::env::var_os("APPDATA") {
            if !v.is_empty() {
                roots.push(PathBuf::from(v));
            }
        }
        let fallback = home.join("AppData").join("Roaming");
        if !roots.iter().any(|r| *r == fallback) {
            roots.push(fallback);
        }
        let app_names = ["Trae CN", "trae-cn"];
        for root in &roots {
            for app in app_names {
                push_unique(
                    CandSource::Desktop,
                    root.join(app).join("User").join("globalStorage").join("storage.json"),
                );
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let root = home.join("Library").join("Application Support");
        push_unique(
            CandSource::Desktop,
            root.join("Trae CN").join("User").join("globalStorage").join("storage.json"),
        );
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let root = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        for app in ["trae-cn", "Trae CN", "trae", "Trae"] {
            push_unique(
                CandSource::Desktop,
                root.join(app).join("User").join("globalStorage").join("storage.json"),
            );
        }
    }

    // CLI 裸 JWT：只取 `.trae-cn`（cn）；`.trae` 是国际版 CLI home，忽略。
    let mut cli_roots: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        if let Some(v) = std::env::var_os("USERPROFILE") {
            if !v.is_empty() {
                cli_roots.push(PathBuf::from(v));
            }
        }
    }
    if !cli_roots.iter().any(|r| *r == home) {
        cli_roots.push(home);
    }
    for root in &cli_roots {
        push_unique(CandSource::Cli, root.join(".trae-cn").join("trae-jwt-token"));
    }

    out
}

/// 读取本机全部可用的国内版（personal cn）凭据：desktop storage.json + CLI JWT。
/// 过滤：非 cn 区域 / 非 cn edition（仅 cn 候选目录） / 企业租户（tenantId 非空）。
fn read_local_credentials() -> Vec<Cred> {
    let mut found: Vec<Cred> = Vec::new();
    for cand in trae_cn_candidates() {
        let Ok(text) = std::fs::read_to_string(&cand.path) else { continue };
        let cred = match cand.source {
            CandSource::Desktop => {
                let Ok(doc) = parse_trae_storage_document(&text) else { continue };
                normalize_credential(&doc, "cn", "desktop")
            }
            CandSource::Cli => {
                let Ok(claims) = parse_trae_cli_token(&text) else { continue };
                let raw = json!({
                    "token": claims.access_token,
                    "userId": claims.user_id,
                    "host": CLI_DEFAULT_HOST,
                    "expiredAt": claims.expires_at_ms,
                });
                normalize_credential(&raw, "cn", "cli")
            }
        };
        let Some(cred) = cred else { continue };
        if cred.region() != "cn" {
            continue;
        }
        if cred.tenant_id.as_deref().map(|t| !t.trim().is_empty()).unwrap_or(false) {
            // 企业租户账号不走个人池（上游 consumer 面板的 hideTenantAccounts 口径）。
            continue;
        }
        // 同一账号多处出现时保留过期时间更晚的那个（与上游 readDesktopAll 合并规则一致）。
        let key = account_dedup_key(&cred);
        if let Some(slot) = found.iter_mut().find(|c| account_dedup_key(c) == key) {
            if cred.expires_at_ms > slot.expires_at_ms {
                *slot = cred;
            }
        } else {
            found.push(cred);
        }
    }
    // 未过期的优先，其次过期时间晚的（稳定排序，与 workbuddy 的本地凭据排序一致）。
    let now = now_ms();
    found.sort_by(|a, b| {
        let av = if a.expires_at_ms > now { 1 } else { 0 };
        let bv = if b.expires_at_ms > now { 1 } else { 0 };
        if av != bv {
            return bv.cmp(&av);
        }
        b.expires_at_ms.cmp(&a.expires_at_ms)
    });
    found
}

fn account_dedup_key(c: &Cred) -> String {
    if !c.user_id.is_empty() {
        format!("uid:{}", c.user_id)
    } else if let Some(a) = &c.account_name {
        if !a.is_empty() {
            return format!("name:{}", a);
        }
        format!("token:{}", c.access_token)
    } else {
        format!("token:{}", c.access_token)
    }
}

fn local_credentials_json() -> Vec<Value> {
    read_local_credentials().iter().map(|c| c.to_json()).collect()
}

// ============================================================================
// DPAPI（Windows 当前用户作用域；密文 = enc: + base64(DPAPI blob)）
// 与 workbuddy.rs 里的实现同源（那份是私有的，这里复制一份，不改其它文件）。
// ============================================================================

#[cfg(windows)]
mod dpapi {
    use std::ffi::c_void;

    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };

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
// 已保存凭据（core.data_dir/trae.json）
// ============================================================================

fn cred_path(core: &Core) -> PathBuf {
    core.data_dir.join(CRED_FILE)
}

/// 解 `enc:` 字段：兼容本模块写出的纯 DPAPI blob，也兼容 Electron safeStorage 的
/// `v10`/`v11` 前缀与旧式 `DPAPI` 前缀（与 workbuddy.rs 同口径）。
fn decrypt_token_field(enc: &str) -> Option<String> {
    let b64 = enc.strip_prefix("enc:").unwrap_or(enc);
    let blob = b64_decode_flexible(b64)?;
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

/// 读取已保存凭据（内部 Cred 形态）；不存在 / 损坏 / 解不开 / 非 cn 一律 None。
fn load_saved_cred_internal(core: &Core) -> Option<Cred> {
    let text = std::fs::read_to_string(cred_path(core)).ok()?;
    let raw: Value = serde_json::from_str(&text).ok()?;
    let obj = raw.as_object()?;
    let enc = obj.get("enc").and_then(|v| v.as_str()).filter(|s| !s.is_empty())?;
    let mut token = decrypt_token_field(enc)?;
    let mut refresh: Option<String> = None;
    let mut user_id_override: Option<String> = None;
    let trimmed = token.trim().to_string();
    if trimmed.starts_with('{') {
        if let Ok(doc) = serde_json::from_str::<Value>(&trimmed) {
            if let Some(d) = doc.as_object() {
                let at = d
                    .get("accessToken")
                    .or_else(|| d.get("token"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if at.is_empty() {
                    return None;
                }
                token = at;
                refresh = d.get("refreshToken").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from);
                user_id_override = d.get("userId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from);
            }
        }
    }
    if refresh.is_none() {
        if let Some(renc) = obj
            .get("refreshEnc")
            .or_else(|| obj.get("refresh_enc"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            if let Some(rt) = decrypt_token_field(renc) {
                let rt = rt.trim().to_string();
                if rt.starts_with('{') {
                    if let Ok(d) = serde_json::from_str::<Value>(&rt) {
                        refresh = d.get("refreshToken").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from);
                    }
                } else if !rt.is_empty() {
                    refresh = Some(rt);
                }
            }
        }
    }
    let mut raw2 = Map::new();
    raw2.insert("token".to_string(), Value::String(token));
    if let Some(r) = refresh {
        raw2.insert("refreshToken".to_string(), Value::String(r));
    }
    let uid = obj
        .get("userId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(user_id_override)
        .unwrap_or_default();
    raw2.insert("userId".to_string(), Value::String(uid));
    if let Some(h) = obj.get("host").and_then(|v| v.as_str()) {
        raw2.insert("host".to_string(), Value::String(h.to_string()));
    }
    if let Some(ur) = obj.get("userRegion") {
        if !ur.is_null() {
            raw2.insert("userRegion".to_string(), ur.clone());
        }
    }
    if let Some(fi) = obj.get("uidFusionInfo") {
        if fi.is_object() {
            raw2.insert("uidFusionInfo".to_string(), fi.clone());
        }
    }
    let mut account = Map::new();
    if let Some(an) = obj.get("accountName").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        account.insert("username".to_string(), Value::String(an.to_string()));
    }
    if let Some(t) = obj.get("tenantId") {
        if !t.is_null() {
            account.insert("tenant_id".to_string(), t.clone());
        }
    }
    if !account.is_empty() {
        raw2.insert("account".to_string(), Value::Object(account));
    }
    if let Some(e) = obj.get("expiresAtMs").or_else(|| obj.get("expiresAt")) {
        if !e.is_null() {
            raw2.insert("expiredAt".to_string(), e.clone());
        }
    }
    if let Some(e) = obj.get("refreshExpiresAtMs").or_else(|| obj.get("refreshExpiresAt")) {
        if !e.is_null() {
            raw2.insert("refreshExpiredAt".to_string(), e.clone());
        }
    }
    let source = obj
        .get("source")
        .and_then(|v| v.as_str())
        .filter(|s| matches!(*s, "desktop" | "cli" | "dsh"))
        .unwrap_or("dsh");
    let cred = normalize_credential(&Value::Object(raw2), "cn", source)?;
    if cred.region() != "cn" {
        return None;
    }
    Some(cred)
}

fn load_saved_credential(core: &Core) -> Value {
    match load_saved_cred_internal(core) {
        Some(c) => c.to_json(),
        None => Value::Null,
    }
}

fn save_credential_file(core: &Core, cred: &Cred) -> Result<(), String> {
    let Some(blob) = dpapi::protect(cred.access_token.as_bytes()) else {
        return Err("系统加密不可用，拒绝以明文保存 Trae 凭据".to_string());
    };
    let enc = format!("enc:{}", base64::engine::general_purpose::STANDARD.encode(blob));
    let mut payload = Map::new();
    payload.insert("enc".to_string(), Value::String(enc));
    if let Some(rt) = cred.refresh_token.as_deref().filter(|s| !s.is_empty()) {
        if let Some(rb) = dpapi::protect(rt.as_bytes()) {
            payload.insert(
                "refreshEnc".to_string(),
                Value::String(format!("enc:{}", base64::engine::general_purpose::STANDARD.encode(rb))),
            );
        }
    }
    payload.insert("edition".to_string(), Value::String("cn".to_string()));
    payload.insert("region".to_string(), Value::String("cn".to_string()));
    payload.insert("userId".to_string(), Value::String(cred.user_id.clone()));
    payload.insert("accountName".to_string(), Value::String(cred.account_name.clone().unwrap_or_default()));
    if let Some(t) = &cred.tenant_id {
        if !t.is_empty() {
            payload.insert("tenantId".to_string(), Value::String(t.clone()));
        }
    }
    payload.insert("host".to_string(), Value::String(cred.host.clone()));
    if let Some(r) = &cred.user_region {
        if !r.is_empty() {
            payload.insert("userRegion".to_string(), Value::String(r.clone()));
        }
    }
    if let Some(f) = &cred.uid_fusion_info {
        payload.insert("uidFusionInfo".to_string(), f.clone());
    }
    payload.insert("expiresAtMs".to_string(), json!(cred.expires_at_ms));
    if let Some(r) = cred.refresh_expires_at_ms {
        payload.insert("refreshExpiresAtMs".to_string(), json!(r));
    }
    payload.insert("source".to_string(), Value::String(cred.source.clone()));
    std::fs::create_dir_all(&core.data_dir).map_err(|e| format!("创建数据目录失败：{}", e))?;
    let text = serde_json::to_string_pretty(&Value::Object(payload)).unwrap_or_default();
    std::fs::write(cred_path(core), text.as_bytes()).map_err(|e| format!("写入 Trae 凭据失败：{}", e))?;
    Ok(())
}

/// `trae:save-credential`：返回 `{ok:true}` 或 `{ok:false, message}`（与 wb:save-credential 同风格）。
fn save_credential(core: &Core, v: &Value) -> Value {
    let cred = match cred_from_json(v) {
        Ok(c) => c,
        Err(msg) => return json!({ "ok": false, "message": msg }),
    };
    match save_credential_file(core, &cred) {
        Ok(()) => json!({ "ok": true }),
        Err(msg) => json!({ "ok": false, "message": msg }),
    }
}

// ============================================================================
// 令牌刷新（refresh.ts：旧兜底契约 /cloudide/api/v3/trae/oauth/ExchangeToken）
// ============================================================================

fn refreshed_cache_lock() -> std::sync::MutexGuard<'static, Option<HashMap<String, Cred>>> {
    REFRESHED.lock().unwrap_or_else(|e| e.into_inner())
}

fn remember_refreshed(old_token: &str, newc: &Cred) {
    let mut guard = refreshed_cache_lock();
    let map = guard.get_or_insert_with(HashMap::new);
    map.insert(old_token.to_string(), newc.clone());
    map.insert(newc.access_token.clone(), newc.clone());
}

fn lookup_refreshed(token: &str) -> Option<Cred> {
    let guard = refreshed_cache_lock();
    guard.as_ref().and_then(|m| m.get(token).cloned())
}

/// 按上游旧契约换新令牌（无 DeviceProof；ClientID 为桌面客户端；ClientSecret='-'）。
async fn refresh_credential(core: &Core, cred: &Cred) -> Result<Cred, String> {
    let refresh_token = cred
        .refresh_token
        .clone()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "缺少 refreshToken".to_string())?;
    let host = {
        let claimed = cred.host.trim();
        let base = if claimed.is_empty() { DEFAULT_REFRESH_HOST } else { claimed };
        base.trim_end_matches('/').to_string()
    };
    let url = format!("{}{}", host, TRAE_LEGACY_EXCHANGE_TOKEN_PATH);
    let body = json!({
        "ClientID": DESKTOP_CLIENT_ID,
        "ClientSecret": "-",
        "RefreshToken": refresh_token,
        "UserID": cred.user_id,
    });
    let resp = core
        .http_long
        .post(&url)
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| format!("Trae 令牌刷新请求失败：{}", e))?;
    let status = resp.status();
    if !status.is_success() {
        // 顺带尝试当前契约仅作诊断提示（无 P-256 签名必然失败，不实际发送）。
        return Err(format!("Trae 令牌刷新失败（HTTP {}）", status.as_u16()));
    }
    let text = resp.text().await.map_err(|e| format!("Trae 令牌刷新响应读取失败：{}", e))?;
    let doc: Value = serde_json::from_str(&text).map_err(|_| "Trae 令牌刷新返回非 JSON".to_string())?;
    let result = doc
        .get("Result")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "Trae 令牌刷新响应缺少 Result".to_string())?;
    let token = result
        .get("Token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Trae 令牌刷新未返回 Token".to_string())?;
    let expires_at_ms = time_to_ms(result.get("TokenExpireAt")).ok_or_else(|| "Trae 令牌刷新返回了无效的 TokenExpireAt".to_string())?;
    let refresh_expires_at_ms = time_to_ms(result.get("RefreshExpireAt"));
    let new_refresh = result
        .get("RefreshToken")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| cred.refresh_token.clone());
    let mut out = cred.clone();
    out.access_token = token.to_string();
    out.refresh_token = new_refresh;
    out.expires_at_ms = expires_at_ms;
    if let Some(r) = refresh_expires_at_ms {
        out.refresh_expires_at_ms = Some(r);
    }
    out.source = "dsh".to_string();
    Ok(out)
}

/// 刷新成功后回写已保存凭据（仅当 trae.json 存在且指向同一账号，或本次凭据本就来自 trae.json）。
fn persist_refreshed(core: &Core, refreshed: &Cred, old: &Cred) {
    let saved = load_saved_cred_internal(core);
    match saved {
        Some(s) => {
            let same_account = (!s.user_id.is_empty() && s.user_id == old.user_id)
                || s.access_token == old.access_token
                || s.refresh_token.as_deref().map(|r| !r.is_empty()).unwrap_or(false)
                    && s.refresh_token == old.refresh_token;
            if same_account {
                if let Err(e) = save_credential_file(core, refreshed) {
                    eprintln!("[trae] 回写已保存凭据失败：{}", e);
                }
            }
        }
        None => {
            if old.source == "dsh" {
                if let Err(e) = save_credential_file(core, refreshed) {
                    eprintln!("[trae] 回写已保存凭据失败：{}", e);
                }
            }
        }
    }
}

/// 凭据过期（或 30 秒内到期）时刷新；没有可用 refreshToken 且令牌仍有效则原样返回。
async fn ensure_fresh(core: &Core, cred: &Cred) -> Result<Cred, String> {
    let now = now_ms();
    if cred.expires_at_ms > now + 30_000 {
        return Ok(cred.clone());
    }
    if let Some(cached) = lookup_refreshed(&cred.access_token) {
        if cached.expires_at_ms > now + 30_000 {
            return Ok(cached);
        }
    }
    let has_refresh = cred.refresh_token.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false);
    let refresh_alive = cred.refresh_expires_at_ms.map(|r| r > now).unwrap_or(true);
    if !has_refresh || !refresh_alive {
        if cred.expires_at_ms > now {
            return Ok(cred.clone());
        }
        return Err("Trae 访问令牌已过期且没有可用的刷新令牌，请在 Trae 客户端重新登录".to_string());
    }
    match refresh_credential(core, cred).await {
        Ok(newc) => {
            remember_refreshed(&cred.access_token, &newc);
            persist_refreshed(core, &newc, cred);
            Ok(newc)
        }
        Err(e) => {
            if cred.expires_at_ms > now {
                Ok(cred.clone())
            } else {
                Err(format!("Trae 令牌刷新失败且访问令牌已过期：{}；请在 Trae 客户端重新登录", e))
            }
        }
    }
}

/// `trae:models(region, token)` 只有 token 没有 cred 对象：按 token 找到本机凭据，过期则刷新。
async fn ensure_fresh_token(core: &Core, token: &str) -> Result<String, String> {
    let now = now_ms();
    if let Some(c) = lookup_refreshed(token) {
        if c.expires_at_ms > now + 30_000 {
            return Ok(c.access_token);
        }
    }
    if let Some(saved) = load_saved_cred_internal(core) {
        if saved.access_token == token && saved.expires_at_ms <= now + 30_000 {
            let c = ensure_fresh(core, &saved).await?;
            return Ok(c.access_token);
        }
    }
    for c in read_local_credentials() {
        if c.access_token == token {
            if c.expires_at_ms <= now + 30_000 {
                let nc = ensure_fresh(core, &c).await?;
                return Ok(nc.access_token);
            }
            break;
        }
    }
    Ok(token.to_string())
}

fn find_cred_by_token(core: &Core, token: &str) -> Option<Cred> {
    if let Some(c) = lookup_refreshed(token) {
        return Some(c);
    }
    if let Some(saved) = load_saved_cred_internal(core) {
        if saved.access_token == token {
            return Some(saved);
        }
    }
    read_local_credentials().into_iter().find(|c| c.access_token == token)
}

// ============================================================================
// 本机身份（identity.ts）
// ============================================================================

#[derive(Clone)]
struct Identity {
    machine_id: String,
    device_id: String,
    app_version: Option<String>,
    build_version: Option<String>,
    device_brand: Option<String>,
    device_cpu: Option<String>,
    os_version: Option<String>,
}

fn nonempty_trimmed(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?.trim();
    if s.is_empty() {
        None
    } else {
        Some(s.to_string())
    }
}

fn product_json_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        let home = home_dir();
        let local = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        for spelling in ["Trae CN", "trae-cn"] {
            out.push(
                local
                    .join("Programs")
                    .join(spelling)
                    .join("resources")
                    .join("app")
                    .join("product.json"),
            );
        }
    }
    #[cfg(target_os = "macos")]
    {
        out.push(PathBuf::from("/Applications/Trae CN.app/Contents/Resources/app/product.json"));
    }
    out
}

fn read_product_app_version() -> Option<String> {
    for p in product_json_candidates() {
        let Ok(text) = std::fs::read_to_string(&p) else { continue };
        let Ok(doc) = serde_json::from_str::<Value>(&text) else { continue };
        if let Some(v) = nonempty_trimmed(doc.get("appVersion")) {
            return Some(v);
        }
    }
    None
}

fn canonical_dc_entry(storage: &Map<String, Value>) -> Option<(String, String)> {
    let mut numeric: Vec<(String, String)> = Vec::new();
    let mut all: Vec<(String, String)> = Vec::new();
    for key in storage.keys() {
        if let Some(suffix) = key.strip_prefix(ICUBE_DC_PREFIX) {
            if !suffix.is_empty() {
                all.push((key.clone(), suffix.to_string()));
                if suffix.chars().all(|c| c.is_ascii_digit()) {
                    numeric.push((key.clone(), suffix.to_string()));
                }
            }
        }
    }
    if numeric.len() == 1 {
        Some(numeric.remove(0))
    } else if all.len() == 1 {
        Some(all.remove(0))
    } else {
        None
    }
}

fn read_storage_identity(path: &Path) -> Option<Identity> {
    let text = std::fs::read_to_string(path).ok()?;
    let storage: Value = serde_json::from_str(&text).ok()?;
    let obj = storage.as_object()?;
    let app_root = path.parent()?.parent()?.parent()?; // globalStorage -> User -> app root
    let machine_file = std::fs::read_to_string(app_root.join("machineid"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let telemetry_machine = nonempty_trimmed(obj.get("telemetry.machineId"));
    let machine_id = telemetry_machine.or(machine_file)?;
    let dev_device = nonempty_trimmed(obj.get("telemetry.devDeviceId"));
    let dc_entry = canonical_dc_entry(obj);
    let device_id = dc_entry
        .as_ref()
        .map(|(_, suffix)| suffix.clone())
        .or(dev_device)
        .unwrap_or_else(|| {
            let h = Sha256::digest(machine_id.as_bytes());
            hex::encode(&h[..16])
        });
    let build_version = nonempty_trimmed(obj.get("iCubeLastVersion"));
    let app_version = read_product_app_version();
    Some(Identity {
        machine_id,
        device_id,
        app_version,
        build_version,
        device_brand: Some(device_brand()),
        device_cpu: Some(device_cpu()),
        os_version: Some(host_os_label()),
    })
}

fn read_json_obj(path: &Path) -> Option<Map<String, Value>> {
    let text = std::fs::read_to_string(path).ok()?;
    let doc: Value = serde_json::from_str(&text).ok()?;
    doc.as_object().cloned()
}

fn read_cli_identity(cli_home: &Path) -> Identity {
    let argv = read_json_obj(&cli_home.join("argv.json"));
    let version_doc = read_json_obj(&cli_home.join("builtin").join("ide_version.json"));
    let crash_id = argv.as_ref().and_then(|m| nonempty_trimmed(m.get("crash-reporter-id")));
    let host = std::env::var("HOSTNAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("COMPUTERNAME").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "unknown-host".to_string());
    let user = std::env::var("USER")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("USERNAME").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "unknown-user".to_string());
    let device_id = crash_id.unwrap_or_else(|| {
        let h = Sha256::digest(format!("trae-cli\0{}\0{}", host, user).as_bytes());
        hex::encode(&h[..16])
    });
    let machine_id = hex::encode(Sha256::digest(format!("trae-cli-machine\0{}\0{}", device_id, host).as_bytes()));
    let app_version = version_doc.as_ref().and_then(|m| nonempty_trimmed(m.get("version")));
    Identity {
        machine_id,
        device_id,
        app_version,
        build_version: None,
        device_brand: Some(device_brand()),
        device_cpu: Some(device_cpu()),
        os_version: Some(host_os_label()),
    }
}

/// 依次尝试 cn desktop storage.json，全不存在时回退 `~/.trae-cn` 的 CLI 身份（上游 resolveTraeIdentity）。
fn resolve_identity() -> Result<Identity, String> {
    for cand in trae_cn_candidates() {
        if cand.source != CandSource::Desktop || !cand.path.exists() {
            continue;
        }
        if let Some(id) = read_storage_identity(&cand.path) {
            return Ok(id);
        }
    }
    let cli_home = home_dir().join(".trae-cn");
    if cli_home.exists() {
        return Ok(read_cli_identity(&cli_home));
    }
    Err("未找到 Trae 国内版本机安装（storage.json 或 ~/.trae-cn）".to_string())
}

// ============================================================================
// 请求头（protocol.ts buildTraeHeaders + agent-v3.ts buildAgentV3Headers）
// ============================================================================

fn set_header(headers: &mut Vec<(String, String)>, key: &str, value: impl Into<String>) {
    let val = value.into();
    let kl = key.to_ascii_lowercase();
    if let Some(slot) = headers.iter_mut().find(|(k, _)| k.to_ascii_lowercase() == kl) {
        slot.1 = val;
    } else {
        headers.push((key.to_string(), val));
    }
}

fn identity_headers(identity: &Identity) -> Vec<(String, String)> {
    let mut h: Vec<(String, String)> = Vec::new();
    h.push(("x-machine-id".to_string(), identity.machine_id.clone()));
    h.push(("x-device-id".to_string(), identity.device_id.clone()));
    h.push(("x-device-type".to_string(), platform_header().to_string()));
    if let Some(b) = &identity.device_brand {
        h.push(("x-device-brand".to_string(), b.clone()));
    }
    if let Some(c) = &identity.device_cpu {
        h.push(("x-device-cpu".to_string(), c.clone()));
    }
    if let Some(o) = &identity.os_version {
        h.push(("x-os-version".to_string(), o.clone()));
    }
    if let Some(a) = &identity.app_version {
        h.push(("x-app-version".to_string(), a.clone()));
        h.push(("x-ide-version".to_string(), a.clone()));
    }
    if let Some(b) = &identity.build_version {
        h.push(("x-app-version-code".to_string(), b.clone()));
        h.push(("x-ide-version-code".to_string(), b.clone()));
    }
    h.push(("x-ide-version-type".to_string(), "stable".to_string()));
    h
}

/// protocol.ts `normalizeTraeVersionCode`：纯数字保留，否则回退 cn 实测版本码。
fn normalize_version_code(build_version: Option<&str>) -> String {
    match build_version.map(|s| s.trim()) {
        Some(v) if !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()) => v.to_string(),
        _ => TRAE_VERSION_CODE_FALLBACK.to_string(),
    }
}

fn trace_parent(trace: &str) -> String {
    let prefix: String = trace.chars().take(16).collect();
    format!("04-{}-{}-01", trace, prefix)
}

fn build_trae_headers(token: &str, user_id: &str, identity: &Identity, profile: &str) -> Vec<(String, String)> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let trace_id: String = request_id.replace('-', "").chars().take(32).collect();
    let mut h: Vec<(String, String)> = Vec::new();
    set_header(&mut h, "Authorization", format!("Cloud-IDE-JWT {}", token));
    set_header(&mut h, "X-Ide-Token", token);
    set_header(&mut h, "x-plugin-channel", "icube-ai");
    let ua_version = identity
        .app_version
        .clone()
        .or_else(|| identity.build_version.clone())
        .unwrap_or_else(|| "unknown".to_string());
    set_header(&mut h, "User-Agent", format!("Trae/{}", ua_version));
    set_header(&mut h, "x-app-id", TRAE_APP_ID_PLACEHOLDER);
    for (k, v) in identity_headers(identity) {
        set_header(&mut h, &k, v);
    }
    let code = normalize_version_code(identity.build_version.as_deref());
    set_header(&mut h, "x-app-version-code", code.clone());
    set_header(&mut h, "x-ide-version-code", code);
    set_header(&mut h, "x-custom-trace-id", trace_id.clone());
    set_header(&mut h, "x-flow-traceparent", trace_parent(&trace_id));
    set_header(&mut h, "request-traffic-type", "prod");
    set_header(&mut h, "Content-Type", "application/json");
    if profile == "model-detail" {
        set_header(&mut h, "Accept", "application/json");
        return h;
    }
    if profile == "raw-chat" {
        set_header(&mut h, "Accept", "text/event-stream");
        return h;
    }
    set_header(&mut h, "X-Cloudide-Token", token);
    set_header(&mut h, "x-uid", user_id);
    set_header(&mut h, "x-request-id", request_id.clone());
    set_header(&mut h, "x-trae-request-id", request_id);
    set_header(&mut h, "Accept", "text/event-stream");
    h
}

fn build_agent_v3_headers(cred: &Cred, identity: &Identity, pin: &str, requested_at: &str) -> Vec<(String, String)> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let trace_id: String = request_id.replace('-', "").chars().take(32).collect();
    let prefix: String = trace_id.chars().take(16).collect();
    let version = identity.app_version.clone().unwrap_or_else(|| AGENT_V3_FALLBACK_VERSION.to_string());
    let mut h = build_trae_headers(&cred.access_token, &cred.user_id, identity, "agent-task");
    set_header(&mut h, "Accept", "text/event-stream");
    set_header(&mut h, "User-Agent", "TraeClient/TTNet");
    set_header(&mut h, "x-plugin-channel", "stable_cn");
    set_header(&mut h, "Package-Type", "stable_cn");
    let cpu = identity.device_cpu.clone().unwrap_or_else(|| "Intel".to_string());
    set_header(&mut h, "x-device-cpu", cpu);
    let brand = identity.device_brand.clone().unwrap_or_else(|| "All Series".to_string());
    set_header(&mut h, "x-device-brand", encode_uri_component(&brand));
    let osv = identity.os_version.clone().unwrap_or_else(host_os_label);
    set_header(&mut h, "x-os-version", encode_uri_component(&osv));
    set_header(&mut h, "x-app-version", version.clone());
    set_header(&mut h, "x-ide-version", version.clone());
    set_header(&mut h, "App-Version", version);
    set_header(&mut h, "X-User-Region", "CN");
    set_header(&mut h, "X-Harness", "1");
    set_header(&mut h, "X-Bridge-Transport", "aha");
    set_header(&mut h, "X-Agent-Host-Type", "0");
    set_header(&mut h, "X-Lgw-Req-Sdk-Type", "3");
    set_header(&mut h, "Traceparent", format!("00-{}-{}-01", trace_id, prefix));
    set_header(&mut h, "X-Request-Pin", pin);
    set_header(&mut h, "X-Requested-At", requested_at);
    set_header(&mut h, "X-Requested-At-Ms", now_ms().to_string());
    h
}

// ============================================================================
// 纯 Rust AES-256-GCM 加密（仅 agent-v3 请求体；与上游 encryptAgentV3Body 对应）
// ============================================================================

mod aes_gcm_enc {
    //! AES-256-GCM 加密：CTR 密钥流 + GHASH 认证标签（16 字节）。
    //! GHASH 与 workbuddy.rs 里的解密实现同源；AES 单块加密直接用 aes crate。

    use aes::cipher::{BlockEncrypt, KeyInit};

    fn enc_block(cipher: &aes::Aes256, input: &[u8; 16]) -> [u8; 16] {
        let mut block = aes::Block::default();
        block.copy_from_slice(input);
        cipher.encrypt_block(&mut block);
        let mut out = [0u8; 16];
        out.copy_from_slice(&block);
        out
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

    /// 返回 (ciphertext, tag16)；key 固定 32 字节、nonce 固定 12 字节。
    pub fn encrypt(key: &[u8; 32], nonce: &[u8; 12], aad: &[u8], plaintext: &[u8]) -> (Vec<u8>, [u8; 16]) {
        let cipher = aes::Aes256::new_from_slice(key).expect("AES-256 key");
        let h = u128::from_be_bytes(enc_block(&cipher, &[0u8; 16]));
        let mut j0 = [0u8; 16];
        j0[..12].copy_from_slice(nonce);
        j0[15] = 1;
        let e_j0 = u128::from_be_bytes(enc_block(&cipher, &j0));
        let mut counter = j0;
        let mut out = Vec::with_capacity(plaintext.len());
        let mut off = 0usize;
        while off < plaintext.len() {
            let c = u32::from_be_bytes([counter[12], counter[13], counter[14], counter[15]]).wrapping_add(1);
            counter[12..16].copy_from_slice(&c.to_be_bytes());
            let ks = enc_block(&cipher, &counter);
            let n = (plaintext.len() - off).min(16);
            for i in 0..n {
                out.push(plaintext[off + i] ^ ks[i]);
            }
            off += n;
        }
        let s = ghash(h, aad, &out);
        let tag = (e_j0 ^ s).to_be_bytes();
        (out, tag)
    }
}

/// agent-v3.ts `encryptAgentV3Body`：salt 8B、nonce 12B、requestedAt=秒；
/// key = baseKey XOR salt（前 8 字节）；AAD=requestedAt；blob = nonce || ct || tag。
fn encrypt_agent_v3_body(plaintext: &str) -> (String, String, String) {
    let base = hex::decode(AGENT_V3_DEFAULT_BASE_KEY_HEX).expect("base key hex");
    let mut key = [0u8; 32];
    key.copy_from_slice(&base);
    let rnd = uuid::Uuid::new_v4().into_bytes();
    let mut salt = [0u8; 8];
    salt.copy_from_slice(&rnd[..8]);
    let mut nonce = [0u8; 12];
    nonce.copy_from_slice(&rnd[8..20]);
    for i in 0..8 {
        key[i] ^= salt[i];
    }
    let requested_at = (now_ms() / 1000).to_string();
    let (ct, tag) = aes_gcm_enc::encrypt(&key, &nonce, requested_at.as_bytes(), plaintext.as_bytes());
    let mut blob = Vec::with_capacity(12 + ct.len() + 16);
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&ct);
    blob.extend_from_slice(&tag);
    (
        base64::engine::general_purpose::STANDARD.encode(blob),
        hex::encode(salt),
        requested_at,
    )
}

// ============================================================================
// 模型目录（solo.ts fetchModels：get_detail_param，function=solo_agent）
// ============================================================================

async fn trae_models(core: &Core, args: &[Value]) -> Result<Value, String> {
    let region = args.first().and_then(|v| v.as_str()).unwrap_or("cn").trim();
    if !region.is_empty() && region != "cn" {
        return Err(format!("当前仅支持 Trae 国内版（cn），不支持区域：{}", region));
    }
    let token_in = args.get(1).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if token_in.is_empty() {
        return Err("缺少 Trae 访问令牌".to_string());
    }
    let token = ensure_fresh_token(core, &token_in).await?;
    let found = find_cred_by_token(core, &token).or_else(|| find_cred_by_token(core, &token_in));
    let user_id = found.as_ref().map(|c| c.user_id.clone()).unwrap_or_default();
    let identity = resolve_identity()?;
    let list = fetch_models(core, &token, &user_id, &identity).await?;
    Ok(Value::Array(list))
}

async fn fetch_models(core: &Core, token: &str, user_id: &str, identity: &Identity) -> Result<Vec<Value>, String> {
    let headers = build_trae_headers(token, user_id, identity, "model-detail");
    let url = format!("{}{}", CN_CHAT_BASE, TRAE_MODELS_PATH);
    let body = json!({
        "function": "solo_agent",
        "config_names": null,
        "need_prompt": false,
        "current_config_info": null,
        "poly_prompt": true,
        "mode_type": null,
        "agent_type": null,
    });
    let mut rb = core.http_long.post(&url).timeout(Duration::from_secs(30));
    for (k, v) in &headers {
        rb = rb.header(k.as_str(), v.as_str());
    }
    let resp = rb.body(body.to_string()).send().await.map_err(|e| format!("读取 Trae 模型目录失败：{}", e))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let suffix = if text.trim().is_empty() { String::new() } else { format!("：{}", utf16_slice(&text, 160)) };
        return Err(format!("读取 Trae 模型目录失败（HTTP {}）{}", status.as_u16(), suffix));
    }
    let doc: Value = serde_json::from_str(&text).map_err(|_| "Trae 模型目录返回非 JSON".to_string())?;
    let rows = doc.get("config_info_list").and_then(|v| v.as_array()).cloned().unwrap_or_default();

    let mut all_rows: Vec<(String, String, String, Option<f64>)> = Vec::new();
    for row in &rows {
        let Some(cfg) = row.as_object() else { continue };
        let id = cfg.get("config_name").and_then(|v| v.as_str()).map(|s| s.trim().to_string()).unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        let raw_name = cfg
            .get("display_config")
            .and_then(|v| v.get("display_name"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let usage = cfg.get("usage").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_lowercase();
        let config_source = cfg.get("config_source").and_then(|v| v.as_f64());
        all_rows.push((id, raw_name, usage, config_source));
    }
    if all_rows.is_empty() {
        return Err("Trae 模型目录为空（solo_agent 名册没有可用模型）".to_string());
    }

    // 过滤规则对齐上游 isPromotableWireModel + 仅个人预置模型：
    // usage 为空或 chat_completion；config_source 为空或 1（2=企业自定义，3=账户自定义模型，不在个人池展示）；
    // 显示名不是 "-"、不等于 id、不是未带空格的下划线标识符。
    let mut filtered: Vec<(String, String)> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for (id, raw_name, usage, config_source) in &all_rows {
        if !(usage.is_empty() || usage == "chat_completion") {
            continue;
        }
        if let Some(cs) = config_source {
            if (*cs - 1.0).abs() > f64::EPSILON {
                continue;
            }
        }
        let name = if raw_name.is_empty() || raw_name == "-" { id.clone() } else { raw_name.clone() };
        if name == "-" || name == *id {
            continue;
        }
        if !name.contains(' ') && name.contains('_') {
            continue;
        }
        if id.starts_with("search_agent") || id.starts_with("computer_use_subagent") {
            continue;
        }
        if seen.iter().any(|s| s == id) {
            continue;
        }
        seen.push(id.clone());
        filtered.push((id.clone(), name));
    }

    let final_rows: Vec<(String, String)> = if filtered.is_empty() {
        // 过滤过严时退回未过滤名册（至少让渲染层能看到 id）。
        let mut out: Vec<(String, String)> = Vec::new();
        for (id, raw_name, _, _) in &all_rows {
            if out.iter().any(|(x, _)| x == id) {
                continue;
            }
            let name = if raw_name.is_empty() || raw_name == "-" { id.clone() } else { raw_name.clone() };
            out.push((id.clone(), name));
        }
        out
    } else {
        filtered
    };

    Ok(final_rows.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect())
}

// ============================================================================
// 对话（agent-v3.ts：flattenMessagesForAgentV3 + create_agent_task + SSE）
// ============================================================================

fn utf16_slice(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

fn text_value(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(|part| match part {
                Value::String(s) => s.clone(),
                Value::Object(m) => m.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string(),
                _ => String::new(),
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn content_parts_of(content: Option<&Value>) -> Vec<Value> {
    match content {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::String(s)) => vec![json!({ "type": "text", "text": s })],
        Some(Value::Array(arr)) => arr.clone(),
        Some(other) if other.is_object() => vec![other.clone()],
        Some(other) => vec![json!({ "type": "text", "text": value_to_display(other) })],
    }
}

fn value_to_display(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => if *b { "true".to_string() } else { "false".to_string() },
        other => other.to_string(),
    }
}

fn text_of_part(part: &Value) -> String {
    if let Value::String(s) = part {
        return s.clone();
    }
    let Some(rec) = part.as_object() else { return String::new() };
    let type_l = rec.get("type").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
    if type_l == "text" || type_l == "input_text" || type_l == "output_text" {
        let value = rec.get("text").or_else(|| rec.get("content"));
        return match value {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(other) => value_to_display(other),
        };
    }
    if type_l.is_empty() {
        if let Some(v) = rec.get("text") {
            return match v {
                Value::String(s) => s.clone(),
                Value::Null => String::new(),
                other => value_to_display(other),
            };
        }
    }
    String::new()
}

fn image_url_of_part(part: &Value) -> Option<String> {
    let rec = part.as_object()?;
    if let Some(img) = rec.get("image_url") {
        if let Value::String(s) = img {
            return Some(s.clone());
        }
        if let Some(u) = img.as_object().and_then(|m| m.get("url")).and_then(|v| v.as_str()) {
            return Some(u.to_string());
        }
    }
    let type_l = rec.get("type").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
    if type_l == "image_url" || type_l == "image" || type_l == "input_image" || rec.contains_key("image_url") {
        for key in ["url", "image", "data"] {
            if let Some(v) = rec.get(key) {
                if let Value::String(s) = v {
                    if !s.is_empty() {
                        return Some(s.clone());
                    }
                }
                if let Some(u) = v.as_object().and_then(|m| m.get("url")).and_then(|x| x.as_str()) {
                    return Some(u.to_string());
                }
            }
        }
    }
    None
}

/// renderContent：文本部分拼接（\n），图片部分用占位符（本版本不支持上传图片）。
fn render_content(content: Option<&Value>) -> String {
    let mut pieces: Vec<String> = Vec::new();
    for part in content_parts_of(content) {
        if image_url_of_part(&part).is_some() {
            pieces.push(IMAGE_PLACEHOLDER.to_string());
            continue;
        }
        let text = text_of_part(&part);
        if !text.is_empty() {
            pieces.push(text);
        }
    }
    pieces.join("\n").trim().to_string()
}

fn role_of(message: &Map<String, Value>) -> String {
    message
        .get("role")
        .and_then(|v| v.as_str())
        .unwrap_or("user")
        .trim()
        .to_ascii_lowercase()
}

fn is_system_role(role: &str) -> bool {
    role == "system" || role == "developer"
}

/// 普通用户末轮的展平（flattenMessages）。
fn flatten_messages_plain(messages: &[Value]) -> Result<(String, String), String> {
    let mut turn_start = messages.len();
    if let Some(last) = messages.last().and_then(|v| v.as_object()) {
        if role_of(last) == "user" {
            turn_start = messages.len() - 1;
            while turn_start > 0 {
                if let Some(prev) = messages[turn_start - 1].as_object() {
                    if role_of(prev) == "user" {
                        turn_start -= 1;
                        continue;
                    }
                }
                break;
            }
        }
    }
    // call_id -> tool name（来自 assistant tool_calls）
    let mut call_names: HashMap<String, String> = HashMap::new();
    for msg in messages {
        let Some(m) = msg.as_object() else { continue };
        if let Some(calls) = m.get("tool_calls").and_then(|v| v.as_array()) {
            for call in calls {
                let Some(c) = call.as_object() else { continue };
                let Some(f) = c.get("function").and_then(|v| v.as_object()) else { continue };
                let id = c.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if !id.is_empty() && !name.is_empty() {
                    call_names.insert(id.to_string(), name.to_string());
                }
            }
        }
    }
    let mut blocks: Vec<String> = Vec::new();
    let mut system_texts: Vec<String> = Vec::new();
    let mut saw_non_system = false;
    for msg in messages {
        let Some(m) = msg.as_object() else { continue };
        let role = role_of(m);
        if is_system_role(&role) {
            let text = render_content(m.get("content"));
            if !text.is_empty() {
                system_texts.push(text);
            }
            continue;
        }
        saw_non_system = true;
        if role == "user" {
            blocks.push(format!("User: {}", render_content(m.get("content"))));
        } else if role == "assistant" {
            let text = render_content(m.get("content"));
            let mut block = format!("Assistant: {}", text);
            if text.is_empty() && m.get("tool_calls").is_none() && m.get("function_call").is_none() {
                block = "Assistant:".to_string();
            }
            let mut calls: Vec<Value> = Vec::new();
            if let Some(arr) = m.get("tool_calls").and_then(|v| v.as_array()) {
                calls.extend(arr.iter().cloned());
            }
            if let Some(fc) = m.get("function_call") {
                if !fc.is_null() {
                    calls.push(json!({ "id": m.get("tool_call_id").cloned().unwrap_or(Value::Null), "function": fc }));
                }
            }
            for call in &calls {
                let Some(c) = call.as_object() else { continue };
                let Some(f) = c.get("function").and_then(|v| v.as_object()) else { continue };
                let name = f
                    .get("name")
                    .and_then(|v| v.as_str())
                    .or_else(|| c.get("name").and_then(|v| v.as_str()))
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let raw_args = f.get("arguments").or_else(|| c.get("arguments"));
                let args = match raw_args {
                    None | Some(Value::Null) => String::new(),
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                };
                let id = c
                    .get("id")
                    .and_then(|v| v.as_str())
                    .or_else(|| c.get("call_id").and_then(|v| v.as_str()))
                    .unwrap_or("");
                block.push_str(&format!("\n[Assistant called tool {} (call_id={}) with arguments: {}]", name, id, args));
            }
            blocks.push(block);
        } else if role == "tool" || role == "function" {
            let text = render_content(m.get("content"));
            let id = m
                .get("tool_call_id")
                .and_then(|v| v.as_str())
                .or_else(|| m.get("call_id").and_then(|v| v.as_str()))
                .unwrap_or("");
            let name = m
                .get("name")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| call_names.get(id).cloned())
                .unwrap_or_default();
            let name_part = if name.is_empty() { String::new() } else { format!(", name={}", name) };
            blocks.push(format!("Tool result (call_id={}{}):\n{}", id, name_part, text));
        } else {
            let r = if role.is_empty() { "user".to_string() } else { role };
            blocks.push(format!("{}: {}", r, render_content(m.get("content"))));
        }
    }
    if !saw_non_system || blocks.is_empty() {
        return Err("messages 需要包含至少一条非 system 消息".to_string());
    }
    Ok((blocks.join("\n\n"), system_texts.join("\n\n")))
}

fn first_user_basis(messages: &[Value], scope: &str) -> String {
    let mut first = String::new();
    for msg in messages {
        let Some(m) = msg.as_object() else { continue };
        if role_of(m) != "user" {
            continue;
        }
        let content = m.get("content");
        match content {
            Some(Value::String(s)) => {
                if !s.trim().is_empty() {
                    first = s.trim().to_string();
                    break;
                }
            }
            Some(arr @ Value::Array(_)) => {
                let mut parts: Vec<String> = Vec::new();
                if let Some(items) = arr.as_array() {
                    for part in items {
                        if let Value::String(s) = part {
                            parts.push(s.clone());
                            continue;
                        }
                        let text = text_of_part(part);
                        if !text.is_empty() {
                            parts.push(text);
                            continue;
                        }
                        if let Some(url) = image_url_of_part(part) {
                            let h = Sha256::digest(url.as_bytes());
                            parts.push(format!("[image:{}]", &hex::encode(h)[..16]));
                        }
                    }
                }
                let joined = parts.join("\n").trim().to_string();
                if !joined.is_empty() {
                    first = joined;
                    break;
                }
            }
            Some(obj) if obj.is_object() => {
                let t = text_of_part(obj);
                let t = if !t.is_empty() { t } else { obj.get("content").and_then(|v| v.as_str()).unwrap_or("").to_string() };
                let t = t.trim().to_string();
                if !t.is_empty() {
                    first = t;
                    break;
                }
            }
            _ => {}
        }
    }
    if first.is_empty() {
        let head: Vec<Value> = messages.iter().take(1).cloned().collect();
        first = serde_json::to_string(&head).unwrap_or_else(|_| "[]".to_string());
    }
    format!("agent-v3-first|{}|{}", scope, first)
}

fn derive_conversation_id(messages: &[Value], scope: &str) -> String {
    let basis = first_user_basis(messages, scope);
    let digest = Sha256::digest(basis.as_bytes());
    let mut raw = [0u8; 16];
    raw.copy_from_slice(&digest[..16]);
    raw[6] = (raw[6] & 0x0f) | 0x40;
    raw[8] = (raw[8] & 0x3f) | 0x80;
    let hx = hex::encode(raw);
    format!("{}-{}-{}-{}-{}", &hx[0..8], &hx[8..12], &hx[12..16], &hx[16..20], &hx[20..32])
}

/// flattenMessagesForAgentV3：system/developer 抽成 systemPrompt；末轮为 user 时用普通展平；
/// 否则把工具回合拼成带续写指令的 transcript。
fn flatten_for_agent_v3(messages: &[Value]) -> Result<(String, String), String> {
    let mut system_texts: Vec<String> = Vec::new();
    let mut turns: Vec<&Map<String, Value>> = Vec::new();
    for msg in messages {
        let Some(m) = msg.as_object() else { continue };
        let role = role_of(m);
        if is_system_role(&role) {
            let text = render_content(m.get("content"));
            if !text.is_empty() {
                system_texts.push(text);
            }
        } else {
            turns.push(m);
        }
    }
    if turns.is_empty() {
        return Err("messages 需要包含至少一条非 system 消息".to_string());
    }
    let last = turns[turns.len() - 1];
    if role_of(last) == "user" {
        return flatten_messages_plain(messages);
    }
    let mut formatted: Vec<String> = Vec::new();
    for m in &turns {
        let role = role_of(m);
        let text = render_content(m.get("content"));
        if role == "assistant" {
            let mut parts: Vec<String> = Vec::new();
            if !text.is_empty() {
                parts.push(format!("Assistant: {}", text));
            }
            let mut calls: Vec<Value> = Vec::new();
            if let Some(arr) = m.get("tool_calls").and_then(|v| v.as_array()) {
                calls.extend(arr.iter().cloned());
            }
            if let Some(fc) = m.get("function_call") {
                if !fc.is_null() {
                    calls.push(json!({ "id": m.get("tool_call_id").cloned().unwrap_or(Value::Null), "function": fc }));
                }
            }
            for call in &calls {
                let Some(c) = call.as_object() else { continue };
                let f = c.get("function").and_then(|v| v.as_object());
                let name = f
                    .and_then(|x| x.get("name"))
                    .and_then(|v| v.as_str())
                    .or_else(|| c.get("name").and_then(|v| v.as_str()))
                    .unwrap_or("tool");
                let raw_args = f.and_then(|x| x.get("arguments")).or_else(|| c.get("arguments"));
                let args = match raw_args {
                    None | Some(Value::Null) => "{}".to_string(),
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                };
                let id = c
                    .get("id")
                    .and_then(|v| v.as_str())
                    .or_else(|| c.get("call_id").and_then(|v| v.as_str()))
                    .unwrap_or("");
                parts.push(format!("Assistant [tool_call {}({})]: {}", name, id, args));
            }
            if parts.is_empty() {
                parts.push("Assistant:".to_string());
            }
            formatted.push(parts.join("\n\n"));
        } else if role == "tool" || role == "function" {
            let id = m
                .get("tool_call_id")
                .and_then(|v| v.as_str())
                .or_else(|| m.get("call_id").and_then(|v| v.as_str()))
                .unwrap_or("");
            formatted.push(format!("Tool({}): {}", id, text));
        } else if role == "user" {
            formatted.push(format!("User: {}", text));
        } else {
            let r = if role.is_empty() { "user".to_string() } else { role };
            formatted.push(format!("{}: {}", r, text));
        }
    }
    let transcript = formatted.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n");
    let prompt = format!(
        "## Conversation Transcript\n\n{}\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.",
        transcript
    );
    Ok((prompt, system_texts.join("\n\n")))
}

fn shanghai_now() -> (String, String) {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let local = secs + 8 * 3600;
    let days = local.div_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    let weekday_idx = (days + 4).rem_euclid(7) as usize;
    let names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    (format!("{:04}-{:02}-{:02}", y, m, d), names[weekday_idx].to_string())
}

fn render_variables(
    uid: &str,
    device_id: &str,
    model_key: &str,
    prompt: &str,
    system_prompt: &str,
    identity: &Identity,
) -> Value {
    let (date, weekday) = shanghai_now();
    let current_time = format!("{} 00:00:00, {}", date.replace('-', ""), weekday);
    let system_type_v = system_type();
    let os_version = identity.os_version.clone().unwrap_or_else(host_os_label);
    let shell = {
        #[cfg(windows)]
        {
            "powershell7+"
        }
        #[cfg(target_os = "macos")]
        {
            "zsh"
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            "bash"
        }
    };
    let unique_user_id = if device_id.is_empty() { uid } else { device_id };
    let custom_agent_prompt = if system_prompt.is_empty() { Value::Null } else { Value::String(system_prompt.to_string()) };
    json!({
        "agent_name": "Agent",
        "agent_type": "solo_agent",
        "is_solo_mode": true,
        "is_in_chat_mode": false,
        "is_in_plan_v2": true,
        "finish_tool_name": "finish",
        "response_can_be_text": true,
        "native_function_call": true,
        "is_auto_mode": false,
        "powered_by": model_key,
        "date": date,
        "current_time": current_time,
        "user_timezone": "Asia/Shanghai",
        "workspace_folder": "",
        "workspace_folders": "",
        "workspace_rule": "",
        "global_rule": "",
        "left_turns": null,
        "enable_multi_agent_reader": false,
        "sub_agents": null,
        "parent_agent_instruction": null,
        "user_auto_run_prompt": null,
        "custom_agent_prompt": custom_agent_prompt,
        "system_type": system_type_v,
        "locale": "zh-cn",
        "language_settings": "zh-cn",
        "environment_context": "",
        "os_version": os_version,
        "available_commands": null,
        "actived_environments": "",
        "supported_environments": "",
        "init_env_enabled": "true",
        "has_terminal_info": true,
        "max_terminals_count": 5,
        "available_terminals_count": 0,
        "available_terminals": AVAILABLE_TERMINAL_TEXT,
        "terminal_shell_type": shell,
        "memory_info": null,
        "project_chat_memory_folder": "",
        "chat_memory_folder": "",
        "project_id_for_chat_memory": "",
        "enable_chat_memory_with_history": false,
        "enable_todo_list": true,
        "empty_todo_list": true,
        "current_filename": "",
        "brand": "Trae",
        "hash_workspace": false,
        "hash_code": 0,
        "hash_file": 0,
        "hash_folder": 0,
        "is_command": false,
        "identifier": "",
        "is_inline_chat": false,
        "badge_clickable": true,
        "workspace_path": "",
        "file_path": null,
        "is_workspace_folder_changed": false,
        "is_worktree": false,
        "home_dir": "",
        "unique_user_id": unique_user_id,
        "workspace_id": "",
        "user_data_dir": "",
        "skills_dir": null,
        "vm_session_base_dir": null,
        "work_dir": null,
        "upload_dir": null,
        "design_libraries_dir": null,
        "enable_terminal_tool": null,
        "enable_plan_mode": null,
        "language": "",
        "raw_input": prompt,
        "input": prompt,
        "user_input": prompt,
        "doc_type": "",
        "sandbox_mode_enabled": "true",
        "sandbox_filesystem_config": "",
        "sandbox_network_config": null,
        "ralph_loop_context": null,
        "is_scheduled_task": null
    })
}

fn build_agent_v3_task_body(
    messages: &[Value],
    prompt: &str,
    system_prompt: &str,
    model_key: &str,
    cred: &Cred,
    identity: &Identity,
) -> Result<Value, String> {
    let uid = cred.user_id.as_str();
    let device_id = identity.device_id.as_str();
    if uid.is_empty() {
        return Err("Trae 凭据缺少 userId".to_string());
    }
    if device_id.is_empty() {
        return Err("Trae 身份缺少 deviceId".to_string());
    }
    let query = json!([{ "type": "text", "data": { "content": prompt } }]).to_string();
    let variables = render_variables(uid, device_id, model_key, prompt, system_prompt, identity);
    let raw_rules: Vec<Value> = if system_prompt.is_empty() {
        Vec::new()
    } else {
        vec![json!({ "file_path": "SYSTEM_INSTRUCTIONS.md", "content": system_prompt, "rule_type": "always_apply" })]
    };
    let available_tool_list: Vec<String> = (0..AGENT_V3_AVAILABLE_TOOL_SLOTS)
        .map(|i| format!("__trae_client_tool_slot_{}", i))
        .collect();
    let ide_version = identity
        .app_version
        .clone()
        .unwrap_or_else(|| AGENT_V3_FALLBACK_VERSION.to_string());
    let body = json!({
        "agent_id": null,
        "tunnel_id": null,
        "is_custom_model": false,
        "provider": "",
        "conversation_id": derive_conversation_id(messages, uid),
        "session_id": random_hex(12),
        "user_id": uid,
        "device_id": device_id,
        "ide_version": ide_version,
        "plugin_channel": "stable_cn",
        "agent_type": "solo_agent",
        "function": "solo_agent",
        "config_name": model_key,
        "model_name": model_key,
        "config_source": 1,
        "agent_version": "v3",
        "mode_type": 2,
        "is_solo_mode": true,
        "session_type": "side_chat",
        "permission_profile_id": "auto_approval",
        "extra": { "auth_token": cred.access_token, "user_scope": "marscode" },
        "query": query,
        "user_input": {
            "id": random_hex(12),
            "messages": [{ "type": "text", "text_content": prompt }],
            "query": query,
        },
        "history_id_list": [],
        "missing_history": null,
        "available_tool_list": available_tool_list,
        "mcp_tool_list": [],
        "mcp_tool_name": {},
        "render_context": {
            "variables": variables.to_string(),
            "references": {},
        },
        "request_seq": 1,
        "queue_id": null,
        "custom_agent_list": [],
        "custom_subagent_info": {},
        "extra_config": {
            "disable_parallel_agent": true,
            "enable_todo_list": true,
            "enable_core_memory": false,
            "enable_ask_user_question_tool_user_config": true,
            "enable_init_command_user_config": false,
            "enable_chat_memory_user_config": false,
            "enable_cloud_memory_client_config": false,
            "disable_exit_plan_mode_tool": true,
            "visible_session_ids": null,
            "hooks_configured": false,
        },
        "skill_list": [],
        "skill_list_changed": false,
        "access_type": 0,
        "is_remote_req": false,
        "mcp_folder_base_path": "",
        "enable_decouple_model_extra_config": true,
        "history_message_limit": 600,
        "raw_rules": raw_rules,
    });
    Ok(body)
}

fn map_finish_reason(reason: &str) -> String {
    let v = reason.trim().to_ascii_lowercase();
    match v.as_str() {
        "end_turn" => "stop".to_string(),
        "tool_use" => "tool_calls".to_string(),
        "max_tokens" => "length".to_string(),
        "stop" | "length" | "tool_calls" | "content_filter" | "network_error" => v,
        _ => "stop".to_string(),
    }
}

struct ChatAcc {
    text: String,
    error: Option<String>,
    terminal: bool,
    finish_reason: Option<String>,
    task_completion: Option<bool>,
    credits: Option<f64>,
}

fn parse_credits_from(v: &Value) -> Option<f64> {
    let source = v.get("usage").filter(|x| x.is_object()).unwrap_or(v);
    for k in ["credits", "credit", "original_credits"] {
        if let Some(n) = source.get(k).and_then(|x| x.as_f64()) {
            if n.is_finite() {
                return Some(n);
            }
        }
    }
    None
}

fn json_error_message(v: &Value) -> String {
    if let Some(m) = v.as_object() {
        for k in ["message", "msg", "error_msg"] {
            if let Some(s) = m.get(k).and_then(|x| x.as_str()) {
                if !s.is_empty() {
                    return s.to_string();
                }
            }
        }
        if let Some(err) = m.get("error") {
            if let Some(s) = err.as_str() {
                return s.to_string();
            }
            return utf16_slice(&err.to_string(), 300);
        }
    }
    utf16_slice(&v.to_string(), 300)
}

fn handle_sse_event(name: &str, data_text: &str, acc: &mut ChatAcc) {
    if acc.error.is_some() || acc.terminal {
        return;
    }
    let parsed: Value = serde_json::from_str(data_text).unwrap_or_else(|_| Value::String(data_text.to_string()));
    let rec = parsed.as_object();
    if name.is_empty() {
        if let Some(r) = rec {
            if r.contains_key("code") || r.contains_key("error") {
                acc.error = Some(json_error_message(&parsed));
            }
        }
        return;
    }
    match name {
        "thought" => {
            // 上游 sse.ts 口径：thought 事件只贡献思考内容，不计入正文
            let _ = rec;
        }
        "output" | "message" => {
            if let Some(r) = rec {
                let v = r.get("response").or_else(|| r.get("content")).or_else(|| r.get("message"));
                if let Some(v) = v {
                    let text = if v.is_array() { text_value(v) } else { text_value(v) };
                    if !text.is_empty() {
                        acc.text.push_str(&text);
                    }
                }
            }
        }
        "token_usage" => {
            if let Some(c) = parse_credits_from(&parsed) {
                acc.credits = Some(c);
            }
        }
        "turn_completion" | "done" | "chat_done" => {
            acc.terminal = true;
            if let Some(r) = rec {
                if name == "turn_completion" {
                    if let Some(tc) = r.get("task_completion") {
                        acc.task_completion = Some(tc.as_bool().unwrap_or(!tc.is_null()));
                    }
                }
                let reason = r
                    .get("finish_reason")
                    .or_else(|| r.get("stop_reason"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !reason.is_empty() {
                    acc.finish_reason = Some(map_finish_reason(reason));
                }
            }
        }
        "error" => {
            let msg = match &parsed {
                Value::Object(_) => json_error_message(&parsed),
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            acc.error = Some(msg);
        }
        _ => {}
    }
}

/// 解析整段 agent-v3 SSE 文本（命名事件 + data 多行 + 空行分派；兼容 HTTP 200 裸 JSON 错误体）。
fn parse_agent_v3_sse(raw: &str) -> ChatAcc {
    let mut acc = ChatAcc {
        text: String::new(),
        error: None,
        terminal: false,
        finish_reason: None,
        task_completion: None,
        credits: None,
    };
    let mut event_name = String::new();
    let mut data_lines: Vec<String> = Vec::new();
    let mut saw_field = false;

    let dispatch = |event_name: &mut String, data_lines: &mut Vec<String>, acc: &mut ChatAcc| {
        if data_lines.is_empty() {
            event_name.clear();
            return;
        }
        let data = data_lines.join("\n");
        let name = event_name.clone();
        event_name.clear();
        data_lines.clear();
        handle_sse_event(&name, &data, acc);
    };

    for raw_line in raw.split('\n') {
        if acc.error.is_some() || acc.terminal {
            break;
        }
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() {
            dispatch(&mut event_name, &mut data_lines, &mut acc);
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        let (field, value) = match line.find(':') {
            Some(i) => (&line[..i], &line[i + 1..]),
            None => (line, ""),
        };
        let value = value.strip_prefix(' ').unwrap_or(value);
        if field == "event" {
            event_name = value.to_string();
            saw_field = true;
        } else if field == "data" {
            data_lines.push(value.to_string());
            saw_field = true;
        } else if field == "id" || field == "retry" {
            // 不需要断点续传元数据
        } else if !saw_field && line.trim_start().starts_with('{') {
            data_lines.push(line.trim().to_string());
        }
    }
    if acc.error.is_none() && !acc.terminal {
        dispatch(&mut event_name, &mut data_lines, &mut acc);
    }
    acc
}

async fn trae_chat(core: &Core, args: &[Value]) -> Result<Value, String> {
    let cred_in = args.first().cloned().unwrap_or(Value::Null);
    let cred = cred_from_json(&cred_in)?;
    let model = args
        .get(1)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if model.is_empty() {
        return Err("缺少 Trae 模型 id".to_string());
    }
    let messages: Vec<Value> = args
        .get(2)
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if messages.is_empty() {
        return Err("messages 不能为空".to_string());
    }
    // 参数 4 是 temperature：agent-v3 协议不发送 temperature（上游同样不转发），此处忽略。
    let _ = args.get(3);

    let cred = ensure_fresh(core, &cred).await?;
    let identity = resolve_identity()?;
    let (prompt, system_prompt) = flatten_for_agent_v3(&messages)?;
    let body = build_agent_v3_task_body(&messages, &prompt, &system_prompt, &model, &cred, &identity)?;
    let plaintext = body.to_string();
    let (encrypted_body, pin, requested_at) = encrypt_agent_v3_body(&plaintext);
    let headers = build_agent_v3_headers(&cred, &identity, &pin, &requested_at);
    let url = format!("{}{}", AGENT_V3_ORIGIN, TRAE_AGENT_TASK_PATH);
    let mut rb = core.http_long.post(&url).timeout(Duration::from_secs(180));
    for (k, v) in &headers {
        rb = rb.header(k.as_str(), v.as_str());
    }
    let resp = rb.body(encrypted_body).send().await.map_err(|e| format!("Trae 网络请求失败：{}", e))?;
    let status = resp.status();
    if !status.is_success() {
        let body_text = resp.text().await.unwrap_or_default();
        let suffix = if body_text.trim().is_empty() {
            String::new()
        } else {
            format!("：{}", utf16_slice(&body_text, 400))
        };
        return Err(format!("Trae 请求失败（HTTP {}）{}", status.as_u16(), suffix));
    }
    let raw = resp.text().await.map_err(|e| format!("Trae 响应读取失败：{}", e))?;
    let acc = parse_agent_v3_sse(&raw);
    if let Some(err) = acc.error {
        return Err(format!("Trae 返回错误：{}", err));
    }
    if acc.text.trim().is_empty() {
        let fr = acc.finish_reason.clone().unwrap_or_else(|| "unknown".to_string());
        let extra = if acc.task_completion == Some(false) { "，task_completion=false" } else { "" };
        return Err(format!("Trae 返回内容为空（finish_reason={}{}）", fr, extra));
    }
    if let Some(c) = acc.credits {
        LAST_CREDITS.store(c.to_bits(), Ordering::Relaxed);
    }
    Ok(Value::String(acc.text))
}

// ============================================================================
// 账号池
// ============================================================================

fn trae_account_id(c: &Cred) -> String {
    let canonical = c
        .uid_fusion_info
        .as_ref()
        .and_then(|f| {
            f.get("newUid")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .or_else(|| f.get("businessUid").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
        })
        .map(String::from)
        .unwrap_or_else(|| {
            if !c.user_id.is_empty() {
                c.user_id.clone()
            } else if let Some(a) = &c.account_name {
                if !a.is_empty() {
                    a.clone()
                } else {
                    "unknown".to_string()
                }
            } else {
                "unknown".to_string()
            }
        });
    let mut h = Sha256::new();
    h.update(format!("cn\0{}", canonical).as_bytes());
    hex::encode(h.finalize())[..24].to_string()
}

fn account_json(c: &Cred, origin: &str) -> Value {
    let display = c
        .account_name
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| if c.user_id.is_empty() { "(未命名)".to_string() } else { c.user_id.clone() });
    let mut m = Map::new();
    m.insert("id".to_string(), Value::String(trae_account_id(c)));
    m.insert("edition".to_string(), Value::String("cn".to_string()));
    m.insert("region".to_string(), Value::String("cn".to_string()));
    m.insert("accountName".to_string(), Value::String(display.clone()));
    m.insert("account".to_string(), Value::String(display.clone()));
    m.insert("name".to_string(), Value::String(display));
    m.insert("userId".to_string(), Value::String(c.user_id.clone()));
    m.insert("expiresAtMs".to_string(), json!(c.expires_at_ms));
    m.insert("tokenExpiresAtMs".to_string(), json!(c.expires_at_ms));
    if let Some(r) = c.refresh_expires_at_ms {
        m.insert("refreshExpiresAtMs".to_string(), json!(r));
    }
    m.insert("source".to_string(), Value::String(c.source.clone()));
    m.insert("origin".to_string(), Value::String(origin.to_string()));
    m.insert("enterprise".to_string(), Value::Bool(false));
    m.insert("selected".to_string(), Value::Bool(false));
    m.insert("active".to_string(), Value::Bool(false));
    Value::Object(m)
}

/// 账号列表：本机（desktop + CLI）+ 已保存的 trae.json；同一账号以本机为准。
fn list_accounts(core: &Core) -> Vec<Value> {
    let local = read_local_credentials();
    let saved = load_saved_cred_internal(core);
    let mut out: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for cred in &local {
        let key = account_dedup_key(cred);
        if seen.iter().any(|k| *k == key) {
            continue;
        }
        seen.push(key);
        out.push(account_json(cred, "local"));
    }
    if let Some(s) = saved {
        let key = account_dedup_key(&s);
        if !seen.iter().any(|k| *k == key) {
            out.push(account_json(&s, "saved"));
        }
    }
    out
}

// ============================================================================
// 积分（usage.ts snapshot → web-status.ts toCredits）
// ============================================================================

async fn trae_credits(core: &Core, args: &[Value]) -> Result<Value, String> {
    let cred_in = args.first().cloned().unwrap_or(Value::Null);
    let cred = cred_from_json(&cred_in)?;
    let cred = ensure_fresh(core, &cred).await?;
    Ok(fetch_credits(core, &cred).await)
}

async fn fetch_credits(core: &Core, cred: &Cred) -> Value {
    let url = format!("{}{}", TRAE_PAY_BASE, TRAE_USAGE_PATH);
    let resp = match core
        .http_long
        .post(&url)
        .header("Authorization", format!("Cloud-IDE-JWT {}", cred.access_token))
        .header("Content-Type", "application/json")
        .header("User-Agent", "Mozilla/5.0")
        .header("Origin", "https://www.trae.cn")
        .header("Referer", "https://www.trae.cn/")
        .body(json!({ "require_usage": true }).to_string())
        .timeout(Duration::from_secs(30))
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return Value::Null,
    };
    if !resp.status().is_success() {
        return Value::Null;
    }
    let Ok(text) = resp.text().await else { return Value::Null };
    let Ok(doc) = serde_json::from_str::<Value>(&text) else { return Value::Null };
    let Some(obj) = doc.as_object() else { return Value::Null };

    let summary = obj.get("usage_summary").and_then(|v| v.as_object());
    let total = summary.and_then(|s| s.get("total_amount")).and_then(|v| v.as_f64()).filter(|v| v.is_finite());
    let consumed = summary.and_then(|s| s.get("consumed_amount")).and_then(|v| v.as_f64()).filter(|v| v.is_finite());

    let mut general_remaining = 0.0f64;
    let mut work_remaining = 0.0f64;
    let mut pack_remaining_sum = 0.0f64;
    let mut pack_consumed_sum = 0.0f64;
    let mut pack_count = 0usize;
    if let Some(packs) = obj.get("user_entitlement_pack_list").and_then(|v| v.as_array()) {
        for raw in packs {
            let Some(pack) = raw.as_object() else { continue };
            let base = pack.get("entitlement_base_info").and_then(|v| v.as_object());
            let quota = base.and_then(|b| b.get("quota")).and_then(|v| v.as_object());
            let usage = pack.get("usage").and_then(|v| v.as_object());
            let package_quota = base
                .and_then(|b| b.get("product_extra"))
                .and_then(|v| v.as_object())
                .and_then(|p| p.get("package_extra"))
                .and_then(|v| v.as_object())
                .and_then(|p| p.get("quota"))
                .and_then(|v| v.as_object());
            let limit = package_quota
                .and_then(|q| q.get("credits_limit"))
                .and_then(|v| v.as_f64())
                .or_else(|| quota.and_then(|q| q.get("credits_limit")).and_then(|v| v.as_f64()))
                .unwrap_or(0.0);
            let used = usage.and_then(|u| u.get("credits_amount")).and_then(|v| v.as_f64()).unwrap_or(0.0);
            let remain = round4((limit - used).max(0.0));
            pack_count += 1;
            pack_remaining_sum += remain;
            pack_consumed_sum += used.max(0.0);
            let endpoint = base.and_then(|b| b.get("available_endpoint")).and_then(|v| v.as_f64());
            match endpoint {
                Some(e) if (e - 1.0).abs() < f64::EPSILON => work_remaining += remain,
                Some(e) if e.abs() < f64::EPSILON => general_remaining += remain,
                _ => {}
            }
        }
    }
    if total.is_none() && consumed.is_none() && pack_count == 0 {
        return Value::Null;
    }
    let total_v = total.unwrap_or(0.0);
    let consumed_v = consumed.unwrap_or(pack_consumed_sum);
    let available = if total.is_some() && consumed.is_some() {
        total_v - consumed_v
    } else {
        pack_remaining_sum
    };
    json!({
        "remaining": json_num_f64(round4(available)),
        "used": json_num_f64(round4(consumed_v)),
        "total": json_num_f64(round4(total_v)),
        "available": json_num_f64(round4(available)),
        "generalAvailable": json_num_f64(round4(general_remaining)),
        "workAvailable": json_num_f64(round4(work_remaining)),
    })
}

fn last_credits_json() -> Value {
    let v = f64::from_bits(LAST_CREDITS.load(Ordering::Relaxed));
    if v.fract() == 0.0 && v.abs() < 9e15 {
        json!(v as i64)
    } else {
        json!(v)
    }
}
