// v1.5.2 Linux 托盘修复回归：ksni 后端 + 统一弹窗 / 系统原生菜单可切换
//
// 背景：libappindicator 后端不派发 TrayIconEvent，Linux 上自绘托盘弹窗永远打不开；
// 切到 ksni 后 activate → Click Left、secondary_activate → Click Middle，
// GNOME 的 appindicator 扩展在菜单非空时单击只弹原生菜单、双击才调用 Activate，
// 因此「统一弹窗」样式不挂原生菜单，「系统原生菜单」样式挂 8 项菜单。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

const cargo = read('src-tauri/Cargo.toml')
const lib = read('src-tauri/src/lib.rs')
const tray = read('src-tauri/src/tray_popup.rs')
const commands = read('src-tauri/src/commands.rs')
const shim = read('src-tauri/src/shim.js')
const state = read('src-tauri/src/state.rs')
const types = read('src/types/index.ts')
const electronTypes = read('src/types/electron.d.ts')
const platformTypes = read('src/platform/types.ts')
const platformElectron = read('src/platform/electron.ts')
const extra = read('src/components/SettingsExtraSections.tsx')
const settings = read('src/pages/Settings.tsx')
const app = read('src/App.tsx')

describe('v1.5.2：Linux 托盘切到 ksni 后端', () => {
  it('tauri 开启 linux-ksni feature，并保留 tray-icon / image-png', () => {
    expect(cargo).toMatch(/tauri\s*=\s*\{[^}]*"linux-ksni"/)
    expect(cargo).toMatch(/tauri\s*=\s*\{[^}]*"tray-icon"/)
    expect(cargo).toMatch(/tauri\s*=\s*\{[^}]*"image-png"/)
  })

  it('lib.rs：Linux 上按样式决定是否挂原生菜单（unified 不挂，双击/中键才能走 Activate）', () => {
    expect(lib).toContain('let attach_menu = !cfg!(target_os = "linux") || tray_style == "native"')
    expect(lib).toContain('if attach_menu')
    expect(lib).toContain('tray_builder.menu(&menu)')
  })

  it('lib.rs：apply_tray_style 在 native 挂菜单、unified 卸载菜单', () => {
    expect(lib).toContain('pub fn apply_tray_style')
    expect(lib).toContain('tray.set_menu(Some(menu))')
    expect(lib).toContain('set_menu(None::<Menu<tauri::Wry>>)')
    expect(lib).toContain('state::normalize_tray_style')
  })
})

describe('v1.5.2：托盘菜单与事件（Linux）', () => {
  it('原生菜单含首项「打开托盘面板…」，点击打开自绘弹窗', () => {
    expect(lib).toContain('打开托盘面板')
    expect(lib).toContain('"open-panel"')
    expect(lib).toContain('crate::tray_popup::show_tray_popup_at_corner(app)')
    for (const id of ['show', 'toggle-play', 'prev', 'next', 'toggle-lyric', 'unlock-lyric', 'quit']) {
      expect(lib, id).toContain(`"${id}"`)
    }
  })

  it('Linux 左键（ksni activate）按样式切换弹窗 / 显示主窗口', () => {
    expect(lib).toContain('crate::tray_popup::is_unified_style(app)')
    expect(lib).toContain('crate::tray_popup::toggle_tray_popup_at_corner(app)')
  })

  it('Linux 中键（secondaryActivate → Click Middle）打开自绘弹窗', () => {
    expect(lib).toContain('MouseButton::Middle')
    expect(lib).toMatch(/MouseButton::Middle[\s\S]*?toggle_tray_popup_at_corner/)
  })

  it('Windows 保持原行为：右键 toggle_tray_popup(rect)、左键 show_main', () => {
    expect(lib).toContain('crate::tray_popup::toggle_tray_popup(app, rect)')
    expect(lib).toContain('show_main(app)')
  })
})

describe('v1.5.2：托盘弹窗角落定位与文字可见性加固', () => {
  it('tray_popup.rs 提供不依赖 Rect 的角落定位函数', () => {
    expect(tray).toContain('pub fn show_tray_popup_at_corner')
    expect(tray).toContain('pub fn toggle_tray_popup_at_corner')
    expect(tray).toContain('pub fn is_unified_style')
    expect(tray).toContain('fn corner_position')
    expect(tray).toContain('primary_monitor')
    expect(tray).toContain('work_area')
    // 贴工作区右上角：x = 工作区右缘 - 弹窗宽 - 边距，y = 工作区上缘 + 边距
    expect(tray).toContain('wa.position.x as f64 + wa.size.width as f64 - w - margin')
    expect(tray).toContain('wa.position.y as f64 + margin')
  })

  it('TRAY_HTML：body 自带深色底 + 圆角兜底（透明合成失败也不白底白字）', () => {
    expect(tray).toContain('background: var(--tray-menu-bg)')
    expect(tray).toMatch(/body\s*\{[\s\S]*?background:\s*var\(--tray-menu-bg\)/)
    expect(tray).toMatch(/body\s*\{[\s\S]*?border-radius:\s*22px/)
    expect(tray).toContain('html { background: transparent; }')
  })

  it('TRAY_HTML：按钮去掉 WebKitGTK 默认外观，行文字颜色走变量', () => {
    expect(tray).toContain('-webkit-appearance: none')
    expect(tray).toContain('appearance: none')
    expect(tray).toMatch(/\.row\s*\{[\s\S]*?color:\s*var\(--tray-row-text\)/)
  })
})

describe('v1.5.2：托盘样式设置（tray:set-style）', () => {
  it('state.rs 持久化 tray_style，默认 unified', () => {
    expect(state).toContain('pub tray_style: Arc<Mutex<String>>')
    expect(state).toContain('tray-style.json')
    expect(state).toContain('pub fn normalize_tray_style')
    expect(state).toContain('"unified"')
    expect(state).toContain('"native"')
  })

  it('commands.rs 处理 tray:set-style：保存样式并切换菜单', () => {
    expect(commands).toContain('"tray:set-style"')
    expect(commands).toContain('core.set_tray_style(style)')
    expect(commands).toContain('crate::apply_tray_style(app, style)')
  })

  it('shim.js 暴露 tray.setStyle → tray:set-style，且只在 Linux 上挂出', () => {
    expect(shim).toContain("call('tray:set-style', [style])")
    expect(shim).toContain('api.tray = trayApi')
    expect(shim).toContain('isLinux')
  })

  it('类型链路：AppSettings.trayStyle / electronAPI.tray.setStyle / PlatformTray.setStyle', () => {
    expect(types).toContain("trayStyle?: 'unified' | 'native'")
    expect(electronTypes).toContain("setStyle?: (style: 'unified' | 'native') => Promise<{ ok: boolean }>")
    expect(platformTypes).toContain("setStyle?: (style: 'unified' | 'native') => Promise<{ ok: boolean }>")
    expect(platformElectron).toContain('setStyle: a.tray?.setStyle')
  })

  it('设置页：TrayStyleGroup 提供「统一弹窗」「系统原生菜单」两档，能力缺失时隐藏', () => {
    expect(extra).toContain('export function TrayStyleGroup')
    expect(extra).toContain('统一弹窗')
    expect(extra).toContain('系统原生菜单')
    expect(extra).toContain('platform.tray?.setStyle')
    expect(extra).toContain('if (!setStyle) return null')
    expect(settings).toContain('TrayStyleGroup')
  })

  it('启动时把持久化的托盘样式同步给 Rust 侧', () => {
    expect(app).toContain('platform.tray?.setStyle?.(trayStyle)')
  })
})
