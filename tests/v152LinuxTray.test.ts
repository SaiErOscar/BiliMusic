// v1.5.2 回归：Linux 下 Electron 托盘必须调用 setContextMenu 才会显示（AppIndicator）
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

describe('v1.5.2：Linux Electron 托盘原生菜单', () => {
  it('从 electron 导入 Menu', () => {
    expect(main).toMatch(/import\s*\{[^}]*\bMenu\b[^}]*\}\s*from\s*'electron'/)
  })

  it('createTray 在 Linux 上构建并设置上下文菜单', () => {
    expect(createTrayBody).toContain("process.platform === 'linux'")
    expect(createTrayBody).toContain('Menu.buildFromTemplate')
    expect(createTrayBody).toContain('tray.setContextMenu')
  })

  it('菜单包含与 Rust 版一致的七个中文菜单项', () => {
    for (const label of ['显示主窗口', '播放 / 暂停', '上一首', '下一首', '显示 / 隐藏桌面歌词', '解锁桌面歌词', '退出']) {
      expect(createTrayBody).toContain(`label: '${label}'`)
    }
  })

  it('菜单项分别接到主窗口与托盘命令', () => {
    expect(createTrayBody).toContain('showMainWindow()')
    for (const cmd of ['toggle-play', 'prev', 'next', 'toggle-lyric', 'unlock-lyric', 'quit']) {
      expect(createTrayBody).toContain(`sendTrayCommand('${cmd}')`)
    }
  })

  it('Linux 分支提前返回，不注册 click 监听或创建自绘托盘弹窗', () => {
    const linuxBranch = createTrayBody.slice(createTrayBody.indexOf("process.platform === 'linux'"))
    const beforeReturn = linuxBranch.slice(0, linuxBranch.indexOf('return'))
    expect(beforeReturn).not.toContain('createTrayWindow')
    expect(beforeReturn).not.toContain("tray.on('click'")
    expect(beforeReturn).not.toContain("tray.on('right-click'")
  })

  it('Windows/macOS 路径保持不变', () => {
    expect(createTrayBody).toContain("tray.on('click', showMainWindow)")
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
