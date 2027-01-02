// v1.5.2/v1.5.3 回归：Linux 下 Electron 托盘菜单与托盘命令
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const main = readFileSync('electron/main.ts', 'utf8').replace(/\r\n/g, '\n')

/** 截取某个顶层函数的函数体（到下一个顶层 function 声明为止），避免断言落到别的函数里 */
function sliceFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`)
  expect(start).toBeGreaterThanOrEqual(0)
  const rest = source.slice(start + 1)
  const end = rest.search(/\n(?:async )?function /)
  return end === -1 ? source.slice(start) : source.slice(start, start + 1 + end)
}

const createTrayBody = sliceFunction(main, 'createTray')
const sendTrayCommandBody = sliceFunction(main, 'sendTrayCommand')
const buildMenuBody = sliceFunction(main, 'buildLinuxTrayMenu')

describe('v1.5.2/v1.5.3：Linux Electron 托盘原生菜单', () => {
  it('从 electron 导入 Menu', () => {
    expect(main).toMatch(/import\s*\{[^}]*\bMenu\b[^}]*\}\s*from\s*'electron'/)
  })

  it('buildLinuxTrayMenu 构建七个中文菜单项', () => {
    expect(buildMenuBody).toContain('Menu.buildFromTemplate')
    for (const label of ['显示主窗口', '播放 / 暂停', '上一首', '下一首', '显示 / 隐藏桌面歌词', '解锁桌面歌词', '退出']) {
      expect(buildMenuBody).toContain(`label: '${label}'`)
    }
  })

  it('菜单项分别接到主窗口与托盘命令', () => {
    expect(buildMenuBody).toContain('showMainWindow()')
    for (const cmd of ['toggle-play', 'prev', 'next', 'toggle-lyric', 'unlock-lyric', 'quit']) {
      expect(buildMenuBody).toContain(`sendTrayCommand('${cmd}')`)
    }
  })

  it('createTray 在 Linux 上按样式挂原生菜单或空菜单，并注册 click 监听', () => {
    expect(createTrayBody).toContain("process.platform === 'linux'")
    expect(createTrayBody).toContain('readTrayStyle()')
    expect(createTrayBody).toContain('buildLinuxTrayMenu()')
    expect(createTrayBody).toContain('tray.setContextMenu')
    expect(createTrayBody).toContain('Menu.buildFromTemplate([])')
    expect(createTrayBody).toContain("tray.on('click', onLinuxTrayClick)")
    expect(createTrayBody).toContain('createTrayWindow()')
  })

  it('Windows/macOS 路径保持不变', () => {
    expect(createTrayBody).toContain("tray.on('click', showMainWindow)")
    expect(createTrayBody).toContain("tray.on('double-click', showMainWindow)")
    expect(createTrayBody).toContain("tray.on('right-click', toggleTrayWindow)")
    expect(createTrayBody).toContain('createTrayWindow()')
    expect(main).toContain('function toggleTrayWindow(')
  })

  it('sendTrayCommand 覆盖全部命令，quit 走统一退出路径', () => {
    for (const cmd of ['toggle-play', 'prev', 'next', 'toggle-lyric', 'unlock-lyric', 'show-window', 'quit']) {
      expect(main).toContain(`'${cmd}'`)
    }
    expect(sendTrayCommandBody).toContain("command === 'toggle-lyric'")
    expect(sendTrayCommandBody).toContain("command === 'unlock-lyric'")
    expect(sendTrayCommandBody).toContain("command === 'show-window'")
    expect(sendTrayCommandBody).toContain("command === 'quit'")
    const quitBranch = sendTrayCommandBody.slice(sendTrayCommandBody.indexOf("command === 'quit'"))
    expect(quitBranch).toContain('isQuitting = true')
    expect(quitBranch).toContain('app.quit()')
    expect(quitBranch.indexOf('return')).toBeGreaterThan(-1)
  })
})
