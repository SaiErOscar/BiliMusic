// v1.5.3 Rust 侧修复回归（Linux 自启 / 托盘样式 / dock 退出完全退出 / app:reset-data）
//
// 1) Linux 开机自启：extras.rs 写 XDG autostart（~/.config/autostart/bilimusic.desktop），保留 Windows 任务计划分支。
// 2) Linux 托盘样式：unified 不挂菜单（GNOME 双击/中键走 Activate → 自绘弹窗），native 挂 8 项菜单；
//    切换样式后让 GNOME appindicator 扩展重建 DBusMenu 客户端（否则卸载菜单后扩展仍缓存旧原生菜单）。
// 3) dock 右键「退出」：ubuntu-dock 的 closeAllWindows() 对所有非 skip_taskbar 窗口调 Meta.Window.delete()，
//    即 WM 关闭请求（CloseRequested）而非 SIGTERM；Linux 主窗口无边框、标题栏关闭按钮走 IPC window:close（隐藏），
//    所以 Linux 的 CloseRequested 一律按完全退出处理；另外监听 SIGTERM / SIGINT 走统一退出入口 request_quit。
// 4) app:reset-data：删除 data_dir 下的配置/凭证文件，保留 migration-state.json 与 WebView localstorage；shim 暴露 api.resetAll。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

const extras = read('src-tauri/src/extras.rs')
const lib = read('src-tauri/src/lib.rs')
const mini = read('src-tauri/src/mini.rs')
const commands = read('src-tauri/src/commands.rs')
const shim = read('src-tauri/src/shim.js')
const state = read('src-tauri/src/state.rs')
const electronPlatform = read('src/platform/electron.ts')
const resetModal = read('src/components/ResetSettingsModal.tsx')

describe('v1.5.3：Linux 开机自启（XDG autostart）', () => {
  it('extras.rs 提供 Linux 分支：写 ~/.config/autostart/bilimusic.desktop（XDG_CONFIG_HOME 优先）', () => {
    expect(extras).toContain('const AUTOSTART_DESKTOP_FILE: &str = "bilimusic.desktop"')
    expect(extras).toContain('fn linux_autostart_dir() -> Option<PathBuf>')
    expect(extras).toContain('std::env::var_os("XDG_CONFIG_HOME")')
    expect(extras).toContain('.join(".config").join("autostart")')
    expect(extras).toContain('fn linux_autostart_write(dir: &Path, exe: &str)')
    expect(extras).toContain('fn linux_autostart_remove(dir: &Path)')
  })

  it('desktop 条目包含规范要求的键与值', () => {
    for (const line of [
      '[Desktop Entry]',
      'Type=Application',
      'Name=BiliMusic',
      'Comment=BiliMusic',
      'Exec={}',
      'Terminal=false',
      'Hidden=false',
      'NoDisplay=false',
      'X-GNOME-Autostart-enabled=true',
    ]) {
      expect(extras, line).toContain(line)
    }
  })

  it('get 判断文件存在且 Hidden 非 true / X-GNOME-Autostart-enabled 非 false', () => {
    expect(extras).toContain('fn linux_desktop_is_enabled(raw: &str) -> bool')
    expect(extras).toContain('v.eq_ignore_ascii_case("true")')
    expect(extras).toContain('v.eq_ignore_ascii_case("false")')
    expect(extras).toContain('k.eq_ignore_ascii_case("Hidden")')
    expect(extras).toContain('k.eq_ignore_ascii_case("X-GNOME-Autostart-enabled")')
  })

  it('Exec 路径按 Desktop Entry 规范加引号并转义 % / 引号 / 反斜杠', () => {
    expect(extras).toContain('fn linux_desktop_exec_arg(path: &str) -> String')
    expect(extras).toContain("path.replace('%', \"%%\")")
    expect(extras).toContain('out.push(\'"\')')
  })

  it('Linux 开启写文件、关闭删文件；并保留 Windows 任务计划实现', () => {
    expect(extras).toContain('fn autostart_set_sync(enabled: bool) -> Value')
    expect(extras).toContain('#[cfg(not(target_os = "linux"))]')
    expect(extras).toContain('const WIN_TASK_SCRIPT: &str = r#"$ErrorActionPreference')
    expect(extras).toContain('Schedule.Service')
    expect(extras).toContain('fn run_win_task(action: &str, extra_env: &[(&str, String)]) -> WinTaskResult')
    expect(extras).toContain('#[cfg(windows)]')
    // 原有 Windows 错误文案保持不变
    expect(extras).toContain('计划任务已创建但未启用')
  })

  it('Rust 单测覆盖条目生成 / 转义 / 解析 / 写删往返', () => {
    expect(extras).toContain('#[cfg(all(test, target_os = "linux"))]')
    expect(extras).toContain('mod linux_autostart_tests')
    for (const fn of [
      'fn entry_has_required_keys_and_quoted_exec()',
      'fn exec_arg_escapes_special_chars()',
      'fn enabled_parsing_respects_hidden_and_gnome_key()',
      'fn write_and_remove_roundtrip_in_temp_dir()',
    ]) {
      expect(extras, fn).toContain(fn)
    }
  })

  it('shim.js 已暴露 autoStartGet / autoStartSet（renderer platform.autoStart 走这里）', () => {
    expect(shim).toContain("autoStartGet: function () { return call('autostart:get', []); }")
    expect(shim).toContain("autoStartSet: function (enabled) { return call('autostart:set', [enabled]); }")
    expect(extras).toContain('"autostart:get" => Some(Ok(autostart_get().await))')
    expect(extras).toContain('"autostart:set" => Some(Ok(autostart_set(args).await))')
  })
})

describe('v1.5.3：Linux 托盘样式（unified 自绘弹窗 / native 原生菜单）', () => {
  it('启动时按持久化 tray-style.json 决定是否挂菜单', () => {
    expect(lib).toContain('let attach_menu = !cfg!(target_os = "linux") || tray_style == "native"')
    expect(state).toContain('tray-style.json')
    expect(state).toContain('fn read_tray_style(data_dir: &Path) -> String')
    expect(state).toContain('pub fn normalize_tray_style')
  })

  it('unified 不挂菜单：GNOME 双击走 Activate → Click Left、中键走 secondaryActivate → Click Middle', () => {
    expect(lib).toContain('is_unified_style(app)')
    expect(lib).toContain('toggle_tray_popup_at_corner(app)')
    expect(lib).toContain('MouseButton::Middle')
    expect(lib).toContain('toggle_tray_popup(app, rect)')
    // 注释写明 GNOME 双击 / 中键语义
    expect(lib).toContain('双击')
    expect(lib).toContain('secondaryActivate')
  })

  it('native 样式挂完整 8 项菜单，首项「打开托盘面板…」打开自绘弹窗', () => {
    expect(lib).toContain('打开托盘面板')
    expect(lib).toContain('"open-panel"')
    for (const id of ['show', 'toggle-play', 'prev', 'next', 'toggle-lyric', 'unlock-lyric', 'quit']) {
      expect(lib, id).toContain(`"${id}"`)
    }
    expect(lib).toContain('tray.set_menu(Some(menu))')
    expect(lib).toContain('set_menu(None::<Menu<tauri::Wry>>)')
  })

  it('切换样式后刷新托盘图标，迫使 GNOME 扩展重建 DBusMenu 客户端（清除旧菜单缓存）', () => {
    expect(lib).toContain('static APPLIED_TRAY_STYLE')
    expect(lib).toContain('fn refresh_tray_menu_state(app: &tauri::AppHandle)')
    expect(lib).toContain('tray.set_visible(false)')
    expect(lib).toContain('tray.set_visible(true)')
    expect(lib).toContain('_flagLayoutUpdateRequired')
    // 已应用样式相同则直接跳过（渲染层每次启动都会同步一次 setStyle）
    expect(lib).toContain('APPLIED_TRAY_STYLE.lock()')
    expect(lib).toContain('*g = Some(state::normalize_tray_style(&tray_style))')
  })
})

describe('v1.5.3：Ubuntu dock 右键「退出」完全退出进程', () => {
  it('统一退出入口 request_quit：标记 quitting、销毁歌词窗、清理 MCP、exit(0)', () => {
    expect(lib).toContain('pub fn request_quit(app: &tauri::AppHandle)')
    expect(lib).toContain('core.quitting.store(true, Ordering::Relaxed)')
    expect(lib).toContain('crate::mini::destroy_lyric_window(app)')
    expect(lib).toContain('crate::mcp::cleanup_on_exit(&core)')
    expect(lib).toContain('app.exit(0)')
    // 托盘菜单退出与托盘弹窗退出都改走统一入口
    expect(lib).toMatch(/"quit" => \{[\s\S]*?request_quit\(app\);/)
    expect(mini).toContain('crate::request_quit(app)')
  })

  it('Linux 主窗口 CloseRequested 按完全退出处理（dock 退出 = Meta.Window.delete → WM 关闭请求）', () => {
    expect(lib).toContain('request_quit(window.app_handle())')
    expect(lib).toContain('Meta.Window.delete()')
    expect(lib).toContain('closeAllWindows()')
    // 自绘标题栏关闭按钮走 IPC window:close（隐藏），不受影响
    expect(commands).toMatch(/"window:close" => \{[\s\S]*?w\.hide\(\)/)
    // 非 Linux 保持原行为：阻止关闭并隐藏
    expect(lib).toContain('api.prevent_close()')
    expect(lib).toContain('let _ = window.hide()')
  })

  it('监听 SIGTERM / SIGINT 并走统一退出（tokio::signal::unix，不新增依赖）', () => {
    expect(lib).toContain('#[cfg(unix)]')
    expect(lib).toContain('SignalKind::terminate()')
    expect(lib).toContain('SignalKind::interrupt()')
    expect(lib).toContain('tokio::select!')
    expect(lib).toContain('request_quit(&handle)')
  })

  it('托盘弹窗等窗口不阻止退出：app.exit(0) 走 RunEvent::Exit 清理', () => {
    expect(lib).toContain('if let tauri::RunEvent::Exit = event')
    expect(lib).toContain('crate::mini::destroy_lyric_window(app_handle)')
    expect(lib).toContain('crate::mcp::cleanup_on_exit(&core)')
  })
})

describe('v1.5.3：app:reset-data（恢复初始设置）', () => {
  it('commands.rs 分发 app:reset-data，删除配置/凭证文件', () => {
    expect(commands).toContain('"app:reset-data" =>')
    expect(commands).toContain('const RESET_FILES: &[&str]')
    for (const f of [
      'bili-cookies.json',
      'ai.json',
      'ai-learned.json',
      'user-profile.md',
      'webdav.json',
      'workbuddy.json',
      'trae.json',
      'tray-style.json',
      'media-keys-preference.json',
      'mcp-endpoint.json',
      'local-music-dirs.json',
      'lyric-window.json',
      'lyric-window-state.json',
      'renderer-persistent-store.json',
    ]) {
      expect(commands, f).toContain(`"${f}"`)
    }
    expect(commands).toContain('std::fs::remove_file(&path)')
    expect(commands).toContain('crate::mcp::cleanup_on_exit(&core)')
    expect(commands).toContain('*g = "unified".to_string()')
    expect(commands).toContain('crate::apply_tray_style(app, "unified")')
    expect(commands).toContain('"ok": true')
    expect(commands).toContain('"message":')
  })

  it('保留 migration-state.json 与 WebView localstorage（不删除迁移状态与 SQLite）', () => {
    expect(commands).not.toContain('"migration-state.json"')
    expect(commands).toContain('保留：migration-state.json')
    expect(commands).toContain('localstorage')
    expect(commands).toContain('downloads/')
  })

  it('shim.js 暴露 api.resetAll → app:reset-data，renderer 已接上 platform.resetAll', () => {
    expect(shim).toContain("resetAll: function () { return call('app:reset-data', []); }")
    expect(electronPlatform).toContain('get resetAll()')
    expect(electronPlatform).toContain('api()?.resetAll')
    expect(resetModal).toContain('platform.resetAll?.()')
  })
})

describe('v1.5.3：bili:setCookies 只要求 sessdata 非空', () => {
  it('不再要求 dedeUserId 非空；空字段跳过不写入 jar', () => {
    expect(commands).toContain('fn merge_cookie_payload(')
    expect(commands).toContain('"bili:setCookies" =>')
    expect(commands).not.toContain('if sess.is_empty() || uid.is_empty()')
    expect(commands).toContain('if sess.is_empty()')
    expect(commands).toContain('if !v.is_empty()')
    expect(commands).toContain('jar.insert(name.to_string(), v.to_string())')
    expect(commands).toContain('Err("备份中的登录凭证不完整".to_string())')
    expect(commands).toContain('json!({ "success": false, "message": msg })')
    expect(commands).toContain('Ok(json!({ "success": true }))')
  })

  it('Rust 单测覆盖仅 SESSDATA / 空 sessdata / 完整凭证 / 不覆盖已有 DedeUserID', () => {
    expect(commands).toContain('mod cookie_payload_tests')
    for (const fn of [
      'fn sessdata_only_is_accepted_and_empty_fields_are_skipped()',
      'fn empty_sessdata_keeps_failure_message_and_leaves_jar_untouched()',
      'fn full_payload_writes_all_fields()',
      'fn empty_uid_does_not_overwrite_existing_dedeuserid()',
    ]) {
      expect(commands, fn).toContain(fn)
    }
  })
})

describe('v1.5.3：Rust 版桌面项名称与 WMClass 区分', () => {
  it('deb 使用自定义 desktop 模板：Name=BiliMusic (Rust)、StartupWMClass={{exec}}（= bilimusic）', () => {
    const linuxCfg = read('src-tauri/tauri.linux.conf.json')
    const tpl = read('src-tauri/linux/bilimusic.desktop.hbs')
    expect(linuxCfg).toContain('"desktopTemplate": "linux/bilimusic.desktop.hbs"')
    expect(tpl).toContain('[Desktop Entry]')
    expect(tpl).toContain('Name=BiliMusic (Rust)')
    expect(tpl).toContain('StartupWMClass={{exec}}')
    expect(tpl).toContain('Exec={{exec}}{{exec_arg}}')
    expect(tpl).toContain('Icon={{icon}}')
  })
})
