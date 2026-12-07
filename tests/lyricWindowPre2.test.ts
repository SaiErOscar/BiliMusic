// v1.4.18-pre2：B 点击穿透 + D 置顶层级三档
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { JSDOM } from 'jsdom'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const mini = read('electron/miniWindows.ts')
const state = read('electron/lyricWindowState.ts')
const preload = read('electron/mini-preload.cjs')

const startMarker = 'return `<!doctype html>'
const si = mini.indexOf(startMarker)
const bodyStart = si + 'return `'.length
const bodyEnd = mini.indexOf('`\n}', bodyStart)
const html = mini.slice(bodyStart, bodyEnd)

function mount() {
  const sent: any[] = []
  const cbs: Record<string, (v: unknown) => void> = {}
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'data:text/html,',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    beforeParse(window: any) {
      ;(window as any).miniAPI = {
        sendCommand: (c: any) => sent.push(c),
        onState: () => () => {},
        onVisibility: () => () => {},
        onLock: (cb: any) => { cbs.lock = cb; return () => {} },
        onLockHover: (cb: any) => { cbs.hover = cb; return () => {} },
        onLayer: (cb: any) => { cbs.layer = cb; return () => {} },
      }
    },
  })
  return { dom, sent, cbs }
}

describe('B 点击穿透：必须留得出逃生出口', () => {
  it('**关键**：穿透开启时 forward 必须为 true，否则收不到 mousemove', () => {
    expect(mini).toMatch(/setIgnoreMouseEvents\(true, \{ forward: true \}\)/)
  })

  it('**关键**：锁定态有光标轮询，光标进窗就临时解除穿透', () => {
    expect(mini).toMatch(/function startHoverWatch/)
    expect(mini).toMatch(/screen\.getCursorScreenPoint\(\)/)
    // 进窗解除
    expect(mini).toMatch(/lyricWindow\.setIgnoreMouseEvents\(false\)/)
  })

  it('光标离开窗口后重新开启穿透', () => {
    const body = mini.slice(mini.indexOf('function startHoverWatch'), mini.indexOf('function stopHoverWatch'))
    expect(body).toMatch(/setIgnoreMouseEvents\(true, \{ forward: true \}\)/)
  })

  it('非锁定态不启动轮询（不该白跑定时器）', () => {
    const body = mini.slice(mini.indexOf('function startHoverWatch'), mini.indexOf('function stopHoverWatch'))
    expect(body).toMatch(/if \(!lyricLocked \|\| !lyricWindow/)
  })

  it('窗口关闭时停掉轮询', () => {
    expect(mini).toMatch(/stopHoverWatch\(\)/)
  })

  it('锁定态有可见反馈，别让用户以为坏了', () => {
    expect(html).toMatch(/body\.locked \.lyric \{ opacity: \.55; \}/)
    expect(html).toMatch(/body\.locked\.hover #lockBtn/)
  })

  it('UI 有锁定按钮，且锁定后标题改为可解锁提示', () => {
    expect(html).toContain('id="lockBtn"')
    expect(html).toContain('已锁定（鼠标移入可解锁）')
    expect(html).toContain("sendCommand({ type: 'toggle-lock' })")
  })
})

describe('D 置顶层级三档', () => {
  it('层级只有 always / normal 两档，且持久化', () => {
    expect(state).toMatch(/export type LyricLayer = 'always' \| 'normal'/)
    expect(mini).toMatch(/rememberLyricLayer\(lyricLayer\)/)
  })

  it('**关键**：窗口创建时按层级决定 alwaysOnTop，不再无条件钉死', () => {
    expect(mini).toMatch(/alwaysOnTop: layer === 'always'/)
    expect(mini).toMatch(/if \(layer === 'always'\) lyricWindow\.setAlwaysOnTop\(true, 'screen-saver'\)/)
  })

  it('显示时也跟随层级，不覆盖用户选择', () => {
    expect(mini).toMatch(/if \(getLyricLayer\(\) === 'always'\) win\.setAlwaysOnTop\(true, 'screen-saver'\)/)
    expect(mini).toMatch(/else win\.setAlwaysOnTop\(false\)/)
  })

  it('切换层级会落盘（重启后仍是用户选的那档）', () => {
    expect(state).toMatch(/export function rememberLyricLayer/)
    const body = state.slice(state.indexOf('export function rememberLyricLayer'))
    expect(body).toMatch(/scheduleSave\(\)/)
  })

  it('UI 有层级按钮与两档文案', () => {
    expect(html).toContain('id="layerBtn"')
    expect(html).toContain('始终置顶')
    expect(html).toContain('不压全屏')
    expect(html).toContain("sendCommand({ type: 'cycle-layer' })")
  })
})

describe('通道：新增事件已接通 preload', () => {
  it('preload 暴露 onLock / onLockHover / onLayer', () => {
    expect(preload).toContain('onLock:')
    expect(preload).toContain('onLockHover:')
    expect(preload).toContain('onLayer:')
  })

  it('命令类型已加入 MiniCommand 联合类型', () => {
    const types = read('src/types/electron.d.ts')
    expect(types).toContain("{ type: 'toggle-lock' }")
    expect(types).toContain("{ type: 'cycle-layer' }")
  })

  it('主进程会向渲染层推送锁定态与层级', () => {
    expect(mini).toContain("webContents.send('mini:lock'")
    expect(mini).toContain("webContents.send('mini:layer'")
    expect(mini).toContain("webContents.send('mini:lock-hover'")
  })
})

describe('穿透时不破坏既有功能', () => {
  it('解锁后恢复无穿透，进度条与按钮照常可点', () => {
    expect(mini).toMatch(/lyricWindow\.setIgnoreMouseEvents\(false\)/)
  })

  it('脚本完整执行，锁定/层级按钮都能读到', () => {
    const { dom } = mount()
    const d = dom.window.document
    expect(d.getElementById('lockBtn')).not.toBeNull()
    expect(d.getElementById('layerBtn')).not.toBeNull()
    // 原有关键元素仍在
    expect(d.getElementById('progress')).not.toBeNull()
    expect(d.getElementById('play')).not.toBeNull()
  })

  it('点锁定按钮发出 toggle-lock', () => {
    const { dom, sent } = mount()
    const btn = dom.window.document.getElementById('lockBtn')!
    btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    expect(sent.some((c) => c.type === 'toggle-lock')).toBe(true)
  })

  it('锁定时 body 加 locked 类，悬停时加 hover 类', () => {
    const { dom, cbs } = mount()
    const d = dom.window.document
    cbs.lock({ locked: true })
    expect(d.body.className).toContain('locked')
    cbs.hover({ hovering: true })
    expect(d.body.className).toContain('hover')
    cbs.lock({ locked: false })
    expect(d.body.className).not.toContain('locked')
  })
})
