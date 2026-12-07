// v1.4.18-pre3：C 静音按钮 + F 滚轮缩放 + G 长句策略可配
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { JSDOM } from 'jsdom'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const mini = read('electron/miniWindows.ts')
const hook = read('src/hooks/useMiniWindowSync.ts')

const si = mini.indexOf('return `<!doctype html>')
const bodyStart = si + 'return `'.length
const bodyEnd = mini.indexOf('`\n}', bodyStart)
const html = mini.slice(bodyStart, bodyEnd)

function mount(initialState: Record<string, unknown>) {
  const sent: any[] = []
  let cb: ((s: unknown) => void) | null = null
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'data:text/html,',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    beforeParse(window: any) {
      ;(window as any).miniAPI = {
        sendCommand: (c: any) => sent.push(c),
        onState: (f: any) => { cb = f; return () => {} },
        onVisibility: () => () => {},
        onLock: () => () => {},
        onLockHover: () => () => {},
        onLayer: () => () => {},
      }
    },
  })
  cb?.(initialState)
  return { dom, sent, setState: (s: unknown) => cb?.(s) }
}

const base = {
  hasTrack: true, title: 'X', artist: 'Y', coverUrl: '', isPlaying: true,
  volume: 72, isMuted: false, progress: 10, duration: 100,
  lyricLines: [{ time: 0, text: '歌词' }], synced: true, theme: 'dark',
  lyricTextColor: '#fff', lyricControlColor: '#ff375f',
  lyricFontSize: 30, lyricFontWeight: 820, lyricFontFamily: 'system-ui',
  lyricBgOpacity: 52, lyricLineMode: 'auto', repeatMode: 'none',
  autoTextColor: false, autoControlColor: false, autoLyricTextColor: '', autoLyricControlColor: '',
}

describe('C 静音按钮', () => {
  it('**关键**：isMuted 终于有界面入口了', () => {
    expect(html).toContain('id="muteBtn"')
    expect(html).toContain('id="muteIcon"')
  })

  it('图标随静音与音量档位变化', () => {
    expect(mini).toMatch(/function renderMute/)
    expect(mini).toMatch(/SVG_VOL_MUTE/)
    expect(mini).toMatch(/Number\(state\.volume\) >= 50 \? SVG_VOL_HIGH : SVG_VOL_LOW/)
  })

  it('点击发出 toggle-mute', () => {
    const { dom, sent } = mount(base)
    dom.window.document.getElementById('muteBtn')!.dispatchEvent(
      new dom.window.MouseEvent('click', { bubbles: true }),
    )
    expect(sent.some((c) => c.type === 'toggle-mute')).toBe(true)
  })

  it('**关键**：静音用 setIsMuted 切换，不把音量设 0（否则取消静音丢原音量）', () => {
    expect(hook).toMatch(/player\.setIsMuted\(!player\.isMuted\)/)
    expect(hook).not.toMatch(/toggle-mute'\) player\.setVolume\(0\)/)
  })

  it('音量 0 也视为静音态（图标显示静音）', () => {
    expect(mini).toMatch(/Boolean\(state\.isMuted\) \|\| Number\(state\.volume\) === 0/)
  })
})

describe('F 滚轮缩放', () => {
  it('Ctrl + 滚轮才缩放（普通滚轮不与歌词滚动抢手感）', () => {
    expect(mini).toMatch(/addEventListener\('wheel'/)
    expect(mini).toMatch(/if \(!e\.ctrlKey\) return/)
  })

  it('缩放有上下限，不会把窗缩没或放大到离谱', () => {
    expect(mini).toMatch(/Math\.min\(1\.8, Math\.max\(0\.6, zoomScale/)
  })

  it('缩放节流，避免一次滚动发一堆命令', () => {
    expect(mini).toMatch(/zoomTimer = setTimeout\(\(\) => \{ sendCommand\(\{ type: 'zoom'/)
  })

  it('**关键**：缩放后记住尺寸（下次打开还是这个大小）', () => {
    const body = mini.slice(mini.indexOf("case 'zoom'"), mini.indexOf("case 'cycle-layer'"))
    expect(body).toMatch(/rememberLyricBounds/)
  })

  it('缩放保持原始宽高比，不把歌词区拉扁', () => {
    const body = mini.slice(mini.indexOf("case 'zoom'"), mini.indexOf("case 'cycle-layer'"))
    expect(body).toMatch(/const ratio = 196 \/ 660/)
    expect(body).toMatch(/const h = Math\.round\(w \* ratio\)/)
  })
})

describe('G 长句策略可配', () => {
  it('策略三档：auto / oneline / wrap', () => {
    expect(mini).toMatch(/lyricLineMode\?: 'auto' \| 'oneline' \| 'wrap'/)
  })

  it('**关键**：布局函数接受策略，默认等价于旧行为', () => {
    expect(mini).toMatch(/function planLayoutByWidth\(width, availableWidth, hasSub, lineSeconds, mode\)/)
    expect(mini).toMatch(/const policy = mode === 'oneline' \|\| mode === 'wrap' \? mode : 'auto'/)
  })

  it('oneline 跳过折行判定，直接滚动', () => {
    const body = mini.slice(mini.indexOf('function planLayoutByWidth'), mini.indexOf('function lineDuration'))
    expect(body).toMatch(/if \(policy !== 'oneline'\)/)
  })

  it('wrap 强制折行不滚动', () => {
    const body = mini.slice(mini.indexOf('function planLayoutByWidth'), mini.indexOf('function lineDuration'))
    expect(body).toMatch(/if \(policy === 'wrap'\) return \{ mode: 'wrap'/)
  })

  it('切换策略会立即重算当前行（styleKey 带上策略）', () => {
    expect(mini).toMatch(/\+ '\|' \+ \(state\.lyricLineMode \|\| 'auto'\)/)
  })

  it('非法值回落 auto，不会卡在奇怪状态', () => {
    expect(mini).toMatch(/state\.lyricLineMode === 'auto' \? 'auto' : miniState\.lyricLineMode/)
  })

  it('设置页有下拉可选', () => {
    const settings = read('src/pages/Settings.tsx')
    expect(settings).toContain('lyricLineMode')
    for (const v of ['auto', 'oneline', 'wrap']) expect(settings).toContain('value="' + v + '"')
  })

  it('助手/Agent 也能调（有对应设置动作）', () => {
    const actions = read('src/services/assistantActions.ts')
    expect(actions).toContain("field: 'lyricLineMode'")
  })
})

describe('**关键**：补回被漏发的 lyricBgOpacity', () => {
  it('hook 真的把背景透明度下发了（v1.4.17 漏项）', () => {
    // 此前只有主进程侧读取，hook 从未发送，设置页拖动其实无效
    expect(hook).toMatch(/lyricBgOpacity: settings\.lyricBgOpacity,/)
    expect(hook).toMatch(/settings\.lyricBgOpacity,/)
  })

  it('背景透明度变化会触发重推（在依赖数组里）', () => {
    const deps = hook.slice(hook.indexOf('}), ['), hook.indexOf('])', hook.indexOf('}), [')))
    expect(deps).toContain('settings.lyricBgOpacity')
  })
})

describe('既有行为不回归', () => {
  it('脚本完整执行，静音/进度/播放按钮都在', () => {
    const { dom } = mount(base)
    const d = dom.window.document
    for (const id of ['muteBtn', 'progress', 'play', 'prev', 'next', 'repeat']) {
      expect(d.getElementById(id), id).not.toBeNull()
    }
  })

  it('默认策略仍是 auto（升级用户观感零变化）', () => {
    const storage = read('src/utils/storage.ts')
    expect(storage).toMatch(/lyricLineMode: 'auto'/)
  })
})
