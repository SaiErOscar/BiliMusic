// v1.5.3：Electron 侧四项修复的源码/配置断言
// 1) Linux 托盘样式（unified 自绘弹窗 / native 原生菜单）+ 自绘弹窗定位
// 2) dock 右键退出完全退出（SIGTERM / close）
// 3) app:reset-data IPC + preload.resetAll
// 4) Linux 桌面项名称与 WMClass 区分
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { createRequire } from 'module'

const main = readFileSync('electron/main.ts', 'utf8').replace(/\r\n/g, '\n')
const preload = readFileSync('electron/preload.cjs', 'utf8').replace(/\r\n/g, '\n')
const trayPreload = readFileSync('electron/tray-preload.cjs', 'utf8').replace(/\r\n/g, '\n')
const requireCjs = createRequire(import.meta.url)
const builderConfig = requireCjs('../electron-builder.config.cjs')

function sliceFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`)
  expect(start).toBeGreaterThanOrEqual(0)
  const rest = source.slice(start + 1)
  const end = rest.search(/\n(?:async )?function /)
  return end === -1 ? source.slice(start) : source.slice(start, start + 1 + end)
}

describe('v1.5.3：Linux 托盘样式与自绘弹窗定位', () => {
  it('持久化 userData/tray-style.json，默认 unified，与 Rust 同格式', () => {
    const fileBody = sliceFunction(main, 'trayStyleFile')
    expect(fileBody).toContain("app.getPath('userData')")
    expect(fileBody).toContain('tray-style.json')
    const normalize = sliceFunction(main, 'normalizeTrayStyle')
    expect(normalize).toContain("style === 'native' ? 'native' : 'unified'")
    const read = sliceFunction(main, 'readTrayStyle')
    expect(read).toContain("return 'unified'")
    expect(read).toContain('parsed?.style')
    const write = sliceFunction(main, 'writeTrayStyle')
    expect(write).toContain('JSON.stringify({ style })')
  })

  it('Linux unified 挂空菜单并创建自绘弹窗，native 挂 7 项原生菜单', () => {
    const createTray = sliceFunction(main, 'createTray')
    expect(createTray).toContain("process.platform === 'linux'")
    expect(createTray).toContain('trayStyle = readTrayStyle()')
    expect(createTray).toContain("tray.on('click', onLinuxTrayClick)")
    expect(createTray).toContain('tray.setContextMenu(buildLinuxTrayMenu())')
    expect(createTray).toContain('tray.setContextMenu(Menu.buildFromTemplate([]))')
    expect(createTray).toContain('createTrayWindow()')
    const click = sliceFunction(main, 'onLinuxTrayClick')
    expect(click).toContain("if (trayStyle === 'native')")
    expect(click).toContain('showMainWindow()')
    expect(click).toContain('toggleTrayWindow()')
  })

  it('IPC tray:set-style / tray:get-style 与 preload tray.setStyle 已接通', () => {
    expect(main).toContain("ipcMain.handle('tray:set-style'")
    expect(main).toContain('applyTrayStyle(style)')
    expect(main).toContain("ipcMain.handle('tray:get-style'")
    expect(preload).toContain("setStyle: (style) => ipcRenderer.invoke('tray:set-style', style)")
    expect(preload).toContain("getStyle: () => ipcRenderer.invoke('tray:get-style')")
  })

  it('切换样式写盘并重建 Tray，避免 GNOME 残留旧菜单', () => {
    const apply = sliceFunction(main, 'applyTrayStyle')
    expect(apply).toContain('writeTrayStyle(next)')
    expect(apply).toContain('recreateTray()')
    const recreate = sliceFunction(main, 'recreateTray')
    expect(recreate).toContain('tray.destroy()')
    expect(recreate).toContain('createTray()')
  })

  it('托盘弹窗定位：getBounds 为 0 时退回鼠标位置，不再居中', () => {
    const anchor = sliceFunction(main, 'trayAnchor')
    expect(anchor).toContain('tray?.getBounds()')
    expect(anchor).toContain('bounds.width <= 0 || bounds.height <= 0')
    expect(anchor).toContain('screen.getCursorScreenPoint()')
    const toggle = sliceFunction(main, 'toggleTrayWindow')
    expect(toggle).toContain('const anchor = trayAnchor()')
    expect(toggle).toContain('screen.getDisplayNearestPoint(anchorCenter)')
    expect(toggle).toContain('showTrayWindowAt(x, Math.round(y))')
    const hideBlock = toggle.slice(toggle.indexOf('if (win.isVisible())'))
    expect(hideBlock.slice(0, hideBlock.indexOf('}') + 1)).toContain('return')
  })

  it('Linux 自绘弹窗的播放状态/命令通道保留', () => {
    expect(main).toContain("ipcMain.on('tray:player-state'")
    expect(main).toContain("ipcMain.on('tray:command'")
    expect(main).toContain("ipcMain.handle('tray:get-state'")
    expect(main).toContain("mainWindow?.webContents.send('tray:player-command', command)")
    expect(main).toContain('window.trayAPI')
    expect(trayPreload).toContain("ipcRenderer.invoke('tray:get-state')")
    expect(trayPreload).toContain("ipcRenderer.send('tray:command', command)")
  })
})

describe('v1.5.3：dock 右键退出完全退出进程', () => {
  it('requestQuit 设置 isQuitting 并 app.quit，1.5s 后 app.exit(0) 兜底', () => {
    const body = sliceFunction(main, 'requestQuit')
    expect(body).toContain('isQuitting = true')
    expect(body).toContain('app.quit()')
    expect(body).toContain('app.exit(0)')
    expect(body).toContain('1500')
  })

  it('注册 SIGTERM / SIGINT 处理器', () => {
    expect(main).toContain("['SIGTERM', 'SIGINT'] as const")
    expect(main).toContain('process.on(signal, () => requestQuit(signal))')
  })

  it('Linux 下窗口 close（GNOME dock 退出发送 WM_DELETE_WINDOW）走退出而非仅隐藏', () => {
    const closeIdx = main.indexOf("mainWindow.on('close'")
    expect(closeIdx).toBeGreaterThanOrEqual(0)
    const closeBlock = main.slice(closeIdx, main.indexOf('})', closeIdx) + 2)
    expect(closeBlock).toContain("if (process.platform === 'linux')")
    expect(closeBlock).toContain("requestQuit('window-close')")
    expect(closeBlock).toContain('event.preventDefault()')
    expect(closeBlock).toContain('hideToTray()')
    expect(closeBlock.indexOf("requestQuit('window-close')")).toBeLessThan(closeBlock.indexOf('event.preventDefault()'))
  })

  it('点 X（window:close IPC）仍隐藏到托盘', () => {
    expect(main).toContain("ipcMain.on('window:close', hideToTray)")
  })
})

describe('v1.5.3：app:reset-data IPC 与 preload.resetAll', () => {
  it('删除配置类文件并清 B 站登录 cookie，返回 { ok, message }', () => {
    expect(main).toContain("ipcMain.handle('app:reset-data'")
    const start = main.indexOf('const RESET_DATA_FILES')
    const end = main.indexOf('// 用系统默认浏览器', start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const block = main.slice(start, end)
    for (const name of [
      'ai.json',
      'ai-learned.json',
      'webdav.json',
      'workbuddy.json',
      'trae.json',
      'user-profile.md',
      'media-keys-preference.json',
      'tray-style.json',
      'renderer-persistent-store.json',
    ]) {
      expect(block).toContain(`'${name}'`)
    }
    expect(block).toContain("session.defaultSession.clearStorageData({ storages: ['cookies'] })")
    expect(block).toContain('writePersistentStore({})')
    expect(block).toContain('ok: true')
    expect(block).toContain('message:')
    expect(block).not.toContain('rmSync(userData')
    expect(block).not.toContain("'Local Storage'")
    expect(block).not.toContain("'downloads'")
  })

  it('preload 暴露 resetAll → app:reset-data', () => {
    expect(preload).toContain("resetAll: () => ipcRenderer.invoke('app:reset-data')")
  })
})

describe('v1.5.3：Linux 桌面项名称与 WMClass 区分', () => {
  it('main.ts 设置 Electron 专属 WM_CLASS 并保留旧 userData 路径', () => {
    expect(main).toContain("app.setName('BiliMusic Electron')")
    expect(main).toContain("app.setPath('userData', path.join(appDataDir, 'bilimusic'))")
    expect(main).toContain("setDesktopName?.('bilimusic.desktop')")
  })

  it('electron-builder 配置 desktop 项：Name=BiliMusic (Electron)、StartupWMClass 与 WM_CLASS 一致', () => {
    const bundled = builderConfig('bundled')
    expect(bundled.linux.executableName).toBe('bilimusic')
    expect(bundled.linux.desktop.entry.Name).toBe('BiliMusic (Electron)')
    expect(bundled.linux.desktop.entry.StartupWMClass).toBe('BiliMusic Electron')
    expect(bundled.linux.desktop.entry.StartupWMClass).not.toBe('bilimusic')
    const ondemand = builderConfig('ondemand')
    expect(ondemand.linux.desktop.entry.Name).toBe('BiliMusic (Electron)')
    expect(ondemand.linux.desktop.entry.StartupWMClass).toBe('BiliMusic Electron')
  })
})
