//! 歌词多源：QQ 官方 + OIAPI + 网易云 + LRCLIB + 本地 .lrc（参考 electron/lyricsApi.ts）
//!
//! 与 Electron 行为对齐：
//! - 网络请求 12 秒超时；失败 / 非 2xx / 非 JSON 一律静默降级（返回空数组或 null），不抛错；
//! - `lyrics:search` / `lyrics:get` 优先 QQ 官方接口（~250ms），失败或空结果再退回 OIAPI；
//! - 网易云带浏览器 UA + Referer（裸请求易触发风控），LRCLIB 无自定义头；
//! - 本地歌词只读 .lrc / .txt 且 ≤ 2MB，`read-local` 不遍历目录，只试「同目录同名」两个候选。
use std::time::Duration;

use serde_json::{json, Map, Value};
use tauri::AppHandle;

use crate::state::Core;

const OIAPI_QQ_LYRIC: &str = "https://www.oiapi.net/api/QQMusicLyric";
const NETEASE_SEARCH: &str = "https://music.163.com/api/search/get";
const NETEASE_LYRIC: &str = "https://music.163.com/api/song/lyric";
const LRCLIB_SEARCH: &str = "https://lrclib.net/api/search";
const LRCLIB_GET: &str = "https://lrclib.net/api/get";
// v1.4.21-pre1：QQ 官方接口（实测 ~250ms，OIAPI 已降到 ~9s 且返回结构变更）
const QQ_SEARCH: &str = "https://c.y.qq.com/soso/fcgi-bin/client_search_cp";
const QQ_LYRIC: &str = "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg";

/// 本地歌词文件：只认这两种扩展名，且拒绝超大文件（歌词文本不会这么大）
const MAX_LYRIC_BYTES: u64 = 2 * 1024 * 1024;
/// 网易云 / QQ 官方接口对裸请求（默认 UA）可能触发风控，统一伪装 Chrome 浏览器
const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);

pub async fn handle(app: &AppHandle, core: &Core, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match channel {
        "lyrics:search" => Some(Ok(lyrics_search(core, args).await)),
        "lyrics:get" => Some(Ok(lyrics_get(core, args).await)),
        "lyrics:search-netease" => Some(Ok(lyrics_search_netease(core, args).await)),
        "lyrics:get-netease" => Some(Ok(lyrics_get_netease(core, args).await)),
        "lyrics:search-lrclib" => Some(Ok(lyrics_search_lrclib(core, args).await)),
        "lyrics:get-lrclib" => Some(Ok(lyrics_get_lrclib(core, args).await)),
        "lyrics:read-local" => Some(Ok(lyrics_read_local(args).await)),
        "lyrics:pick-local" => Some(Ok(lyrics_pick_local(app).await)),
        _ => None,
    }
}

// ===== JS 语义辅助（严格照抄 Electron 侧的隐式转换口径） =====

/// 模拟 `String(value || '')`：null / undefined / false / 0 / '' 都是空串。
fn js_str_or_empty(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => {
            if n.as_f64() == Some(0.0) {
                String::new()
            } else {
                n.to_string()
            }
        }
        Some(Value::Bool(b)) => {
            if *b {
                "true".to_string()
            } else {
                String::new()
            }
        }
        _ => String::new(),
    }
}

/// 模拟 `Number(value)`：解析失败给 NaN。
fn js_number(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Null) | None => 0.0,
        Some(Value::Array(a)) => {
            if a.is_empty() {
                0.0
            } else if a.len() == 1 {
                js_number(a.first())
            } else {
                f64::NAN
            }
        }
        _ => f64::NAN,
    }
}

/// 可选数值参数：null / 缺失走默认值，其它按 `Number(value)` 解析。
fn arg_number(args: &[Value], i: usize, default: f64) -> f64 {
    match args.get(i) {
        None | Some(Value::Null) => default,
        other => js_number(other),
    }
}

/// 模拟 `String(Number)`：整数不带小数点。
fn js_num_string(f: f64) -> String {
    if !f.is_finite() {
        return "NaN".to_string();
    }
    if f.fract() == 0.0 && f.abs() < 9.0e15 {
        format!("{}", f as i64)
    } else {
        format!("{}", f)
    }
}

/// 写入 JSON 的数字：NaN / Infinity → 0（对齐 `Number(x) || 0`），整数值输出整数。
fn json_num(f: f64) -> Value {
    if !f.is_finite() {
        return json!(0);
    }
    if f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 {
        json!(f as i64)
    } else {
        json!(f)
    }
}

/// JS 的 `isObject`：`Boolean(value) && typeof value === 'object'`（数组也算）。
fn is_object(v: &Value) -> bool {
    v.is_object() || v.is_array()
}

fn build_url(base: &str, params: &[(&str, String)]) -> String {
    match url::Url::parse(base) {
        Ok(mut u) => {
            {
                let mut qp = u.query_pairs_mut();
                for (k, v) in params {
                    qp.append_pair(k, v);
                }
            }
            u.to_string()
        }
        Err(_) => base.to_string(),
    }
}

/// 与 Electron 的 `fetchJson` 同语义：12s 超时；非 2xx、网络错误、非 JSON 都返回 None。
async fn fetch_json(core: &Core, url: &str, headers: &[(&str, &str)]) -> Option<Value> {
    let mut rb = core.http.get(url).timeout(REQUEST_TIMEOUT);
    for (k, v) in headers {
        rb = rb.header(*k, *v);
    }
    match rb.send().await {
        Ok(resp) => {
            if !resp.status().is_success() {
                eprintln!("[lyricsApi] fetchJson HTTP {}: {}", resp.status().as_u16(), url);
                return None;
            }
            match resp.json::<Value>().await {
                Ok(v) => Some(v),
                Err(e) => {
                    eprintln!("[lyricsApi] fetchJson decode failed: {} ({})", url, e);
                    None
                }
            }
        }
        Err(e) => {
            eprintln!("[lyricsApi] fetchJson failed: {} ({})", url, e);
            None
        }
    }
}

const QQ_SEARCH_HEADERS: [(&str, &str); 2] = [("User-Agent", BROWSER_UA), ("Referer", "https://y.qq.com/")];
const QQ_LYRIC_HEADERS: [(&str, &str); 2] = [
    ("User-Agent", BROWSER_UA),
    ("Referer", "https://y.qq.com/portal/player.html"),
];
const NETEASE_HEADERS: [(&str, &str); 2] = [("User-Agent", BROWSER_UA), ("Referer", "https://music.163.com/")];

// ===== QQ 音乐（官方优先，OIAPI 兜底） =====

async fn lyrics_search(core: &Core, args: &[Value]) -> Value {
    let q = js_str_or_empty(args.first()).trim().to_string();
    if q.is_empty() {
        return json!([]);
    }
    let page = arg_number(args, 1, 1.0);
    let limit = arg_number(args, 2, 10.0);
    let page_s = js_num_string(page);
    let limit_s = js_num_string(limit);

    // v1.4.21-pre1：优先 QQ 官方搜索（实测 ~250ms）
    let qurl = build_url(
        QQ_SEARCH,
        &[
            ("w", q.clone()),
            ("p", page_s.clone()),
            ("n", limit_s.clone()),
            ("format", "json".to_string()),
        ],
    );
    if let Some(qj) = fetch_json(core, &qurl, &QQ_SEARCH_HEADERS).await {
        let list = qj
            .pointer("/data/song/list")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if !list.is_empty() {
            let mut out: Vec<Value> = Vec::new();
            for it in &list {
                let Some(obj) = it.as_object() else { continue };
                let Some(name) = obj.get("songname").and_then(|v| v.as_str()) else {
                    continue;
                };
                let singer: Vec<Value> = match obj.get("singer").and_then(|v| v.as_array()) {
                    Some(arr) => arr
                        .iter()
                        .map(|s| js_str_or_empty(s.get("name")))
                        .filter(|s| !s.is_empty())
                        .map(Value::String)
                        .collect(),
                    None => Vec::new(),
                };
                let mut m = Map::new();
                m.insert("name".into(), json!(name));
                m.insert("singer".into(), Value::Array(singer));
                m.insert("album".into(), json!(js_str_or_empty(obj.get("albumname"))));
                m.insert("mid".into(), json!(js_str_or_empty(obj.get("songmid"))));
                m.insert("id".into(), json!(js_str_or_empty(obj.get("songid"))));
                m.insert("album_mid".into(), json!(js_str_or_empty(obj.get("albummid"))));
                m.insert("duration".into(), json_num(js_number(obj.get("interval"))));
                m.insert("image".into(), json!(""));
                out.push(Value::Object(m));
            }
            return Value::Array(out);
        }
    }

    // OIAPI 兜底：data 兼容旧版数组与新版 { items: [...] }
    let url = build_url(
        OIAPI_QQ_LYRIC,
        &[
            ("keyword", q),
            ("page", page_s),
            ("limit", limit_s),
            ("type", "json".to_string()),
        ],
    );
    let Some(json) = fetch_json(core, &url, &[]).await else {
        return json!([]);
    };
    let data: Option<&Vec<Value>> = match json.get("data") {
        Some(Value::Array(a)) => Some(a),
        Some(Value::Object(o)) => o.get("items").and_then(|v| v.as_array()),
        _ => None,
    };
    let Some(data) = data else {
        return json!([]);
    };
    let out: Vec<Value> = data
        .iter()
        .filter(|item| is_object(item) && item.get("name").map(|n| n.is_string()).unwrap_or(false))
        .cloned()
        .collect();
    Value::Array(out)
}

async fn lyrics_get(core: &Core, args: &[Value]) -> Value {
    let song_id = js_str_or_empty(args.first()).trim().to_string();
    if song_id.is_empty() {
        return Value::Null;
    }
    let format = match args.get(1) {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => "lrc".to_string(),
    };
    let mid = js_str_or_empty(args.get(2));

    // v1.4.21-pre1：QQ 官方取词（带 mid，实测 ~235ms），失败退回 OIAPI
    if !mid.is_empty() {
        let lurl = build_url(
            QQ_LYRIC,
            &[
                ("songmid", mid),
                ("format", "json".to_string()),
                ("nobase64", "1".to_string()),
            ],
        );
        if let Some(lj) = fetch_json(core, &lurl, &QQ_LYRIC_HEADERS).await {
            if let Some(lyric) = lj.get("lyric").and_then(|v| v.as_str()) {
                if !lyric.trim().is_empty() {
                    let mut m = Map::new();
                    m.insert("content".into(), json!(lyric));
                    if let Some(trans) = lj.get("trans").and_then(|v| v.as_str()) {
                        if !trans.trim().is_empty() {
                            m.insert("translation".into(), json!(trans));
                        }
                    }
                    return Value::Object(m);
                }
            }
        }
    }

    let url = build_url(
        OIAPI_QQ_LYRIC,
        &[
            ("id", song_id),
            ("format", format),
            ("type", "json".to_string()),
        ],
    );
    let Some(json) = fetch_json(core, &url, &[]).await else {
        return Value::Null;
    };
    // JS 严格比较：code !== 1（字符串 "1" 也不算成功）
    let code_ok = matches!(json.get("code"), Some(Value::Number(n)) if n.as_f64() == Some(1.0));
    if !code_ok {
        return Value::Null;
    }
    // v1.4.21-pre1：OIAPI 取词改为 message 字段承载 LRC（实测），data 兼容旧结构
    if let Some(msg) = json.get("message").and_then(|v| v.as_str()) {
        if msg.contains('[') {
            return json!({ "content": msg });
        }
    }
    match json.get("data") {
        Some(Value::String(s)) => json!({ "content": s }),
        Some(v) if is_object(v) => v.clone(),
        _ => Value::Null,
    }
}

// ===== 手动匹配多源：网易云 =====

async fn lyrics_search_netease(core: &Core, args: &[Value]) -> Value {
    let q = js_str_or_empty(args.first()).trim().to_string();
    if q.is_empty() {
        return json!([]);
    }
    let offset = arg_number(args, 1, 0.0);
    let limit = arg_number(args, 2, 20.0);
    let off = if offset.is_finite() { offset.max(0.0) } else { 0.0 };
    let lim = if limit.is_finite() { limit.max(1.0).min(100.0) } else { 20.0 };
    let url = build_url(
        NETEASE_SEARCH,
        &[
            ("s", q),
            ("type", "1".to_string()),
            ("offset", js_num_string(off)),
            ("limit", js_num_string(lim)),
        ],
    );
    let Some(json) = fetch_json(core, &url, &NETEASE_HEADERS).await else {
        return json!([]);
    };
    let Some(rows) = json.pointer("/result/songs").and_then(|v| v.as_array()) else {
        return json!([]);
    };
    let out: Vec<Value> = rows
        .iter()
        .filter(|item| {
            is_object(item)
                && item.get("name").map(|n| n.is_string()).unwrap_or(false)
                && item.get("id").map(|v| !v.is_null()).unwrap_or(false)
        })
        .cloned()
        .collect();
    Value::Array(out)
}

async fn lyrics_get_netease(core: &Core, args: &[Value]) -> Value {
    let song_id = js_str_or_empty(args.first()).trim().to_string();
    if song_id.is_empty() {
        return Value::Null;
    }
    let url = build_url(
        NETEASE_LYRIC,
        &[
            ("id", song_id),
            ("lv", "-1".to_string()),
            ("kv", "-1".to_string()),
            ("tv", "-1".to_string()),
        ],
    );
    let Some(json) = fetch_json(core, &url, &NETEASE_HEADERS).await else {
        return Value::Null;
    };
    let lyric = json.pointer("/lrc/lyric").and_then(|v| v.as_str()).unwrap_or("");
    if lyric.trim().is_empty() {
        return Value::Null;
    }
    // v1.4.9-pre2 歌词双语：kv=-1 早已请求到翻译，一并带回渲染层；translation 只在非空时挂上
    let tlyric = json.pointer("/tlyric/lyric").and_then(|v| v.as_str()).unwrap_or("");
    if !tlyric.trim().is_empty() {
        json!({ "content": lyric, "translation": tlyric })
    } else {
        json!({ "content": lyric })
    }
}

// ===== 手动匹配多源：LRCLIB =====

async fn lyrics_search_lrclib(core: &Core, args: &[Value]) -> Value {
    let q = js_str_or_empty(args.first()).trim().to_string();
    if q.is_empty() {
        return json!([]);
    }
    // 注意：LRCLIB /api/search 实测忽略 limit/offset，恒定返回最多 20 条（不支持翻页）
    let url = build_url(LRCLIB_SEARCH, &[("q", q)]);
    let Some(json) = fetch_json(core, &url, &[]).await else {
        return json!([]);
    };
    let Some(rows) = json.as_array() else {
        return json!([]); // 含 503 过载等失败场景，静默降级
    };
    let out: Vec<Value> = rows
        .iter()
        .filter(|item| {
            is_object(item)
                && item.get("trackName").map(|n| n.is_string()).unwrap_or(false)
                && item.get("id").map(|v| !v.is_null()).unwrap_or(false)
        })
        .cloned()
        .collect();
    Value::Array(out)
}

async fn lyrics_get_lrclib(core: &Core, args: &[Value]) -> Value {
    let song_id = js_str_or_empty(args.first()).trim().to_string();
    if song_id.is_empty() {
        return Value::Null;
    }
    let url = format!("{}/{}", LRCLIB_GET, urlencoding::encode(&song_id));
    let Some(json) = fetch_json(core, &url, &[]).await else {
        return Value::Null;
    };
    if !is_object(&json) {
        return Value::Null;
    }
    // 有时间轴优先，退而求其次取纯文本（渲染层按 unsynced 展示）
    let synced = json.get("syncedLyrics").and_then(|v| v.as_str()).unwrap_or("");
    let lyric: String = if !synced.trim().is_empty() {
        synced.to_string()
    } else {
        json.get("plainLyrics").and_then(|v| v.as_str()).unwrap_or("").to_string()
    };
    if lyric.trim().is_empty() {
        Value::Null
    } else {
        json!({ "content": lyric })
    }
}

// ===== v1.4.16-pre4 本地歌词文件 =====

/// 由音频路径推导「同目录同名」的歌词候选路径（与渲染层 siblingLyricPaths 同一口径）。
fn sibling_lyric_candidates(audio_path: &str) -> Vec<String> {
    let normalized = audio_path.replace('\\', "/");
    let (dir, base) = match normalized.rfind('/') {
        Some(i) => (&normalized[..i], &normalized[i + 1..]),
        None => ("", normalized.as_str()),
    };
    let stem = match base.rfind('.') {
        Some(dot) if dot > 0 => &base[..dot],
        _ => base,
    };
    if stem.is_empty() {
        return Vec::new();
    }
    [".lrc", ".txt"]
        .iter()
        .map(|ext| {
            if dir.is_empty() {
                format!("{}{}", stem, ext)
            } else {
                format!("{}/{}{}", dir, stem, ext)
            }
        })
        .collect()
}

/// 读取一个歌词文件：只接受普通文件、≤2MB、非空白内容；其余返回 None。
fn read_lyric_file(path: &str) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_LYRIC_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    // 与 Node fs.readFile(..., 'utf8') 一致：非法字节替换为 U+FFFD，不报错
    let raw = String::from_utf8_lossy(&bytes).into_owned();
    if raw.trim().is_empty() {
        None
    } else {
        Some(raw)
    }
}

async fn lyrics_read_local(args: &[Value]) -> Value {
    let audio_path = match args.first() {
        Some(Value::String(s)) => s.clone(),
        _ => return Value::Null,
    };
    if audio_path.trim().is_empty() {
        return Value::Null;
    }
    let res = tokio::task::spawn_blocking(move || {
        for cand in sibling_lyric_candidates(&audio_path) {
            if let Some(raw) = read_lyric_file(&cand) {
                return json!({ "content": raw, "path": cand });
            }
        }
        Value::Null
    })
    .await;
    res.unwrap_or(Value::Null)
}

async fn lyrics_pick_local(app: &AppHandle) -> Value {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .set_title("选择歌词文件")
        .add_filter("歌词文件", &["lrc", "txt"])
        .add_filter("全部文件", &["*"])
        .blocking_pick_file();
    let Some(fp) = picked else {
        return Value::Null;
    };
    let Ok(path) = fp.into_path() else {
        return Value::Null;
    };
    let path_str = path.to_string_lossy().to_string();
    let read_target = path_str.clone();
    let raw = tokio::task::spawn_blocking(move || read_lyric_file(&read_target))
        .await
        .ok()
        .flatten();
    match raw {
        Some(content) => json!({ "content": content, "path": path_str }),
        None => Value::Null,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_match_renderer() {
        let c = sibling_lyric_candidates(r"I:\Music\周杰伦\稻香.mp3");
        assert_eq!(c, vec!["I:/Music/周杰伦/稻香.lrc".to_string(), "I:/Music/周杰伦/稻香.txt".to_string()]);
        assert!(sibling_lyric_candidates("a.mp3").contains(&"a.lrc".to_string()));
        assert!(sibling_lyric_candidates(".mp3").is_empty() || sibling_lyric_candidates(".mp3")[0] == ".mp3.lrc");
    }

    #[test]
    fn js_number_semantics() {
        assert_eq!(js_str_or_empty(Some(&json!(0))), "");
        assert_eq!(js_str_or_empty(Some(&json!(123456))), "123456");
        assert_eq!(js_number(Some(&json!("240"))), 240.0);
        assert!(js_number(Some(&json!("abc"))).is_nan());
        assert_eq!(json_num(f64::NAN), json!(0));
        assert_eq!(json_num(240.0), json!(240));
    }
}
