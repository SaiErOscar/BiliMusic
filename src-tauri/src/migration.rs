//! v1.5.1：从旧 Electron 版「完全迁移」到 Rust 版，并在迁移后卸载 Electron 版。
//!
//! 迁移内容：
//! - userData 里的设置/凭据文件：renderer-persistent-store.json（主题/设置）、ai.json、
//!   ai-learned.json、webdav.json、user-profile.md、workbuddy.json、trae.json、
//!   media-keys-preference.json、lyric-window.json、local-music-dirs.json（授权目录）
//! - 浏览器 localStorage（歌单、我喜欢、最近播放、播放统计、下载记录、本地曲库索引等）：
//!   Electron 把它们存在 userData/Local Storage/leveldb（Chromium 格式），这里用纯 Rust 的
//!   rusty-leveldb 读取副本（不碰原文件），解出 `_app://local` 源下的全部键值，交还渲染层写入
//!   本版 WebView 的 localStorage。
//! - 卸载 Electron 版：Windows 调用其 NSIS 卸载程序（/S 静默）；Linux 尝试 dpkg -r。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::state::Core;

/// 需要从 Electron userData 复制到本版 data_dir 的文件（同名覆盖）。
const COPY_FILES: &[&str] = &[
    "renderer-persistent-store.json",
    "ai.json",
    "ai-learned.json",
    "webdav.json",
    "user-profile.md",
    "workbuddy.json",
    "trae.json",
    "media-keys-preference.json",
    "lyric-window.json",
];

const STATE_FILE: &str = "migration-state.json";
const LEVELDB_ORIGIN_PREFIX: &[u8] = b"_app://local\x00";

/// Electron 版 userData 目录（与 Electron app.getPath('userData') 对齐）。
pub fn electron_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("bilimusic"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").map(|p| PathBuf::from(p).join("Library/Application Support/bilimusic"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(x) = std::env::var_os("XDG_CONFIG_HOME") {
            return Some(PathBuf::from(x).join("bilimusic"));
        }
        std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".config/bilimusic"))
    }
}

fn now_iso() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    format!("{}", d.as_secs())
}

fn read_state(core: &Core) -> Value {
    std::fs::read_to_string(core.data_dir.join(STATE_FILE))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({}))
}

fn write_state(core: &Core, state: &Value) {
    let _ = std::fs::create_dir_all(&core.data_dir);
    let _ = std::fs::write(
        core.data_dir.join(STATE_FILE),
        serde_json::to_string_pretty(state).unwrap_or_default(),
    );
}

// ===== 检测 Electron 版安装 =====

/// 判断候选路径是否就是当前 Rust 版自身（避免把本版安装识别成 Electron 版，
/// 进而误提示迁移、甚至点「卸载 Electron」时卸载掉正在运行的 Rust 版）。
fn is_current_app_exe(path: &Path) -> bool {
    let Ok(cur) = std::env::current_exe() else { return false };
    match (std::fs::canonicalize(path), std::fs::canonicalize(cur)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// 候选文件是否位于当前 Rust 版安装目录（用于卸载器：Uninstall BiliMusic.exe 与主程序同目录）。
fn is_in_current_app_dir(path: &Path) -> bool {
    let Ok(cur) = std::env::current_exe() else { return false };
    let (Some(pdir), Some(cdir)) = (path.parent(), cur.parent()) else { return false };
    match (std::fs::canonicalize(pdir), std::fs::canonicalize(cdir)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// 返回 (可执行文件路径, 卸载器路径/命令)。
pub fn electron_install() -> (String, String) {
    #[cfg(target_os = "windows")]
    {
        if let Some((exe, uninstaller)) = windows_electron_install() {
            return (exe, uninstaller);
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some((exe, uninstaller)) = linux_electron_install() {
            return (exe, uninstaller);
        }
    }
    (String::new(), String::new())
}

#[cfg(target_os = "windows")]
fn windows_electron_install() -> Option<(String, String)> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;
    let roots = [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE];
    for root in roots {
        for path in [
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
            r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ] {
            let Ok(key) = RegKey::predef(root).open_subkey(path) else { continue };
            for name in key.enum_keys().filter_map(|n| n.ok()) {
                let Ok(sub) = key.open_subkey(&name) else { continue };
                let dn: String = sub.get_value("DisplayName").unwrap_or_default();
                if !dn.to_lowercase().contains("bilimusic") {
                    continue;
                }
                let uninstall: String = sub.get_value("UninstallString").unwrap_or_default();
                let location: String = sub.get_value("InstallLocation").unwrap_or_default();
                let icon: String = sub.get_value("DisplayIcon").unwrap_or_default();
                let exe = if !location.is_empty() {
                    Path::new(&location).join("BiliMusic.exe").to_string_lossy().to_string()
                } else {
                    strip_icon_index(&icon)
                };
                // Rust 版卸载项 DisplayName 同样含 BiliMusic：命中自己就跳过
                if !exe.is_empty() && is_current_app_exe(Path::new(&exe)) {
                    continue;
                }
                return Some((exe, uninstall));
            }
        }
    }
    // 注册表没找到时按 NSIS 默认安装位置兜底
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let dir = PathBuf::from(local).join("Programs").join("BiliMusic");
        let exe = dir.join("BiliMusic.exe");
        if exe.is_file() && !is_current_app_exe(&exe) {
            let un = dir.join("Uninstall BiliMusic.exe");
            return Some((exe.to_string_lossy().to_string(), un.to_string_lossy().to_string()));
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn strip_icon_index(s: &str) -> String {
    // DisplayIcon 形如 "C:\...\BiliMusic.exe,0" 或带引号
    let mut t = s.trim().trim_matches('"').to_string();
    if let Some(i) = t.rfind(',') {
        if t[i + 1..].trim().chars().all(|c| c.is_ascii_digit() || c == '-') {
            t = t[..i].to_string();
        }
    }
    t
}

#[cfg(target_os = "linux")]
fn linux_electron_install() -> Option<(String, String)> {
    // 1) electron-builder 的 deb 默认装到 /opt/BiliMusic
    let opt = Path::new("/opt/BiliMusic");
    if opt.is_dir() {
        let exe = opt.join("BiliMusic");
        if exe.is_file() && !is_current_app_exe(&exe) {
            return Some((exe.to_string_lossy().to_string(), "dpkg -r bilimusic".to_string()));
        }
    }
    // 2) PATH 里找 bilimusic（AppImage 软链 / 手动安装）
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let cand = dir.join("bilimusic");
            // Rust 版 deb 同样把 bilimusic 装进 PATH：是自己就跳过，不能当成 Electron 版
            if cand.is_file() && !is_current_app_exe(&cand) {
                return Some((cand.to_string_lossy().to_string(), String::new()));
            }
        }
    }
    None
}

/// 检测：是否需要向用户展示「完全迁移」入口。
pub fn detect(core: &Core) -> Value {
    let data_dir = electron_data_dir();
    let data_exists = data_dir.as_ref().map(|d| d.is_dir()).unwrap_or(false);
    let (exe, uninstaller) = electron_install();
    let installed = !exe.is_empty();
    let state = read_state(core);
    let migrated = state.get("migrated").and_then(|v| v.as_bool()).unwrap_or(false);
    let dismissed = state.get("dismissed").and_then(|v| v.as_bool()).unwrap_or(false);
    // 只要检测到 Electron 安装、或存在旧版数据目录，都算「检测到旧版 Electron」
    let electron_present = installed || data_exists;
    json!({
        "electronPresent": electron_present,
        "electronInstalled": installed,
        "electronAppPath": exe,
        "uninstaller": uninstaller,
        "electronDataDir": data_dir.map(|d| d.to_string_lossy().to_string()).unwrap_or_default(),
        "migrated": migrated,
        "dismissed": dismissed,
        "shouldPrompt": electron_present && !migrated && !dismissed,
        "platform": std::env::consts::OS
    })
}

/// 用户选择「不再提示」：持久化，之后不再弹。
pub fn dismiss(core: &Core) -> Result<Value, String> {
    let mut state = read_state(core);
    if let Some(o) = state.as_object_mut() {
        o.insert("dismissed".into(), json!(true));
    } else {
        state = json!({ "dismissed": true });
    }
    write_state(core, &state);
    Ok(json!({ "ok": true }))
}

// ===== Chromium localStorage 解码 =====

/// Chromium localStorage 的字符串编码：首字节 0=UTF-16LE，1=Latin-1(8-bit)。
fn decode_chromium_string(encoding: u8, bytes: &[u8]) -> Option<String> {
    match encoding {
        0 => {
            let units: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            String::from_utf16(&units).ok()
        }
        1 => Some(bytes.iter().map(|&b| b as char).collect()),
        _ => None,
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        let to = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_dir_recursive(&entry.path(), &to)?;
        } else if ft.is_file() {
            std::fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

/// 读取 Electron 的 Chromium Local Storage LevelDB，返回 `_app://local` 源下全部键值。
/// 先复制到临时目录再读，不触碰 Electron 原数据（也避免 LOCK 冲突）。
fn read_electron_local_storage(leveldb_dir: &Path) -> Result<serde_json::Map<String, Value>, String> {
    let tmp = std::env::temp_dir().join(format!(
        "bilimusic-migrate-leveldb-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp);
    copy_dir_recursive(leveldb_dir, &tmp)
        .map_err(|e| format!("复制 Electron Local Storage 失败：{}", e))?;

    let mut opts = rusty_leveldb::Options::default();
    opts.create_if_missing = false;
    let mut db = match rusty_leveldb::DB::open(&tmp, opts) {
        Ok(db) => db,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(format!("读取 Electron Local Storage 失败：{:?}", e));
        }
    };

    let mut out = serde_json::Map::new();
    let iter = db.new_iter();
    match iter {
        Ok(mut it) => {
            use rusty_leveldb::LdbIterator;
            it.seek_to_first();
            while it.valid() {
                if let Some((k, v)) = it.current() {
                    let kb: Vec<u8> = k.to_vec();
                    let vb: Vec<u8> = v.to_vec();
                    if kb.starts_with(LEVELDB_ORIGIN_PREFIX) {
                        let rest = &kb[LEVELDB_ORIGIN_PREFIX.len()..];
                        if rest.len() > 1 {
                            if let Some(key) = decode_chromium_string(rest[0], &rest[1..]) {
                                if !vb.is_empty() {
                                    if let Some(val) = decode_chromium_string(vb[0], &vb[1..]) {
                                        out.insert(key, Value::String(val));
                                    }
                                }
                            }
                        }
                    }
                }
                if !it.advance() {
                    break;
                }
            }
        }
        Err(e) => {
            drop(db);
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(format!("遍历 Electron Local Storage 失败：{:?}", e));
        }
    }
    drop(db);
    let _ = std::fs::remove_dir_all(&tmp);
    Ok(out)
}

// ===== 迁移 =====

/// 执行「完全迁移」：复制 userData 文件 + 读取 localStorage 返回给渲染层写入。
pub fn migrate(core: &Core) -> Result<Value, String> {
    let Some(src_dir) = electron_data_dir() else {
        return Err("未找到旧版 Electron 数据目录".into());
    };
    if !src_dir.is_dir() {
        return Err("未找到旧版 Electron 数据目录".into());
    }
    std::fs::create_dir_all(&core.data_dir).map_err(|e| format!("创建数据目录失败：{}", e))?;

    let mut copied: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for name in COPY_FILES {
        let src = src_dir.join(name);
        if src.is_file() {
            let dst = core.data_dir.join(name);
            match std::fs::copy(&src, &dst) {
                Ok(_) => copied.push((*name).to_string()),
                Err(e) => skipped.push(format!("{}（{}）", name, e)),
            }
        }
    }

    // 本地音乐授权目录：Electron 版用 safeStorage 加密（Windows 为 DPAPI `enc:`），
    // 这里在 Windows 上解密后写成本版使用的明文 JSON 数组；解不开就跳过。
    let dirs_src = src_dir.join("local-music-dirs.json");
    if dirs_src.is_file() {
        match convert_local_music_dirs(&dirs_src) {
            Some(list) => {
                let dst = core.data_dir.join("local-music-dirs.json");
                let json_text = serde_json::to_string_pretty(&list).unwrap_or_default();
                if std::fs::write(&dst, json_text).is_ok() {
                    copied.push("local-music-dirs.json".into());
                }
            }
            None => skipped.push("local-music-dirs.json（无法解密，需重新选择本地音乐目录）".into()),
        }
    }

    // localStorage（歌单 / 我喜欢 / 最近播放 / 播放统计 / 下载记录 / 本地曲库索引 / 设置缓存…）
    let mut local_storage = serde_json::Map::new();
    let leveldb = src_dir.join("Local Storage").join("leveldb");
    if leveldb.is_dir() {
        match read_electron_local_storage(&leveldb) {
            Ok(map) => {
                local_storage = map;
            }
            Err(e) => {
                skipped.push(format!("Local Storage（{}）", e));
            }
        }
    } else {
        skipped.push("Local Storage（目录不存在）".into());
    }

    let mut state = read_state(core);
    if let Some(o) = state.as_object_mut() {
        o.insert("migrated".into(), json!(true));
        o.insert("migratedAt".into(), json!(now_iso()));
    } else {
        state = json!({ "migrated": true, "migratedAt": now_iso() });
    }
    write_state(core, &state);

    Ok(json!({
        "ok": true,
        "copied": copied,
        "skipped": skipped,
        "localStorage": local_storage,
        "localStorageCount": local_storage.len(),
        "electronDataDir": src_dir.to_string_lossy()
    }))
}

/// Electron 的 local-music-dirs.json：`{ "dirs": "enc:<base64 DPAPI>" }` 或明文数组。
fn convert_local_music_dirs(path: &Path) -> Option<Vec<String>> {
    let raw = std::fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    if let Some(arr) = v.as_array() {
        return Some(arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect());
    }
    let dirs = v.get("dirs")?.as_str()?;
    if let Some(b64) = dirs.strip_prefix("enc:") {
        let blob = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64).ok()?;
        let plain = crate::extras::dpapi::unprotect(&blob)?;
        let text = String::from_utf8(plain).ok()?;
        let list: Vec<String> = serde_json::from_str(&text).ok()?;
        return Some(list);
    }
    None
}

// ===== 卸载 Electron 版 =====

pub fn uninstall_electron(core: &Core) -> Result<Value, String> {
    #[cfg(target_os = "windows")]
    {
        let (exe, uninstaller) = electron_install();
        if exe.is_empty() && uninstaller.is_empty() {
            return Err("未检测到已安装的 Electron 版".into());
        }
        let un_path = extract_uninstaller_path(&uninstaller);
        let path = if un_path.is_file() {
            un_path
        } else if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            PathBuf::from(local)
                .join("Programs")
                .join("BiliMusic")
                .join("Uninstall BiliMusic.exe")
        } else {
            PathBuf::new()
        };
        if !path.is_file() {
            return Err("未找到 Electron 版卸载程序，请到「应用和功能」中手动卸载".into());
        }
        if is_in_current_app_dir(&path) {
            return Err("检测到的是当前 Rust 版自身，已取消卸载".into());
        }
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new(&path)
            .arg("/S")
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("启动卸载程序失败：{}", e))?;
        let mut state = read_state(core);
        if let Some(o) = state.as_object_mut() {
            o.insert("uninstalledElectron".into(), json!(true));
        }
        write_state(core, &state);
        Ok(json!({ "ok": true, "message": "已启动 Electron 版卸载程序（静默卸载）" }))
    }
    #[cfg(target_os = "linux")]
    {
        let (exe, _) = electron_install();
        if exe.is_empty() {
            return Err("未检测到已安装的 Electron 版".into());
        }
        if is_current_app_exe(Path::new(&exe)) {
            return Err("检测到的是当前 Rust 版自身，已取消卸载".into());
        }
        // deb 安装：尝试 pkexec dpkg -r bilimusic（会弹图形认证）；否则提示手动卸载
        let out = std::process::Command::new("pkexec")
            .args(["dpkg", "-r", "bilimusic"])
            .spawn();
        match out {
            Ok(_) => {
                let mut state = read_state(core);
                if let Some(o) = state.as_object_mut() {
                    o.insert("uninstalledElectron".into(), json!(true));
                }
                write_state(core, &state);
                Ok(json!({ "ok": true, "message": "已请求卸载 Electron 版（可能需要输入管理员密码）" }))
            }
            Err(_) => Err("无法自动卸载 Electron 版，请手动卸载（如：sudo dpkg -r bilimusic）".into()),
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = core;
        Err("当前平台不支持自动卸载".into())
    }
}

#[cfg(target_os = "windows")]
fn extract_uninstaller_path(uninstall_string: &str) -> PathBuf {
    let s = uninstall_string.trim();
    if let Some(rest) = s.strip_prefix('"') {
        if let Some(end) = rest.find('"') {
            return PathBuf::from(&rest[..end]);
        }
    }
    // 无引号时按 " /" 或 ".exe" 截断
    let lower = s.to_lowercase();
    if let Some(i) = lower.find(".exe") {
        return PathBuf::from(&s[..i + 4]);
    }
    PathBuf::from(s)
}

pub async fn handle(
    _app: &tauri::AppHandle,
    core: &Core,
    channel: &str,
    _args: &[Value],
) -> Option<Result<Value, String>> {
    match channel {
        "migration:detect" => Some(Ok(detect(core))),
        "migration:migrate" => Some(migrate(core)),
        "migration:dismiss" => Some(dismiss(core)),
        "migration:uninstall-electron" => Some(uninstall_electron(core)),
        _ => None,
    }
}
