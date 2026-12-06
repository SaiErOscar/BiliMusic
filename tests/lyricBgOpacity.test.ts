// v1.4.17：桌面歌词窗背景透明度 0–100 无级调节
// 用户要求「背景的透明度应允许在0%-100%间无级调节」。
// 关键风险：0 是合法值，任何用 truthy 判断的地方都会把「全透明」误判成「未设置」。
import { readFileSync } from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'
import { JSDOM } from 'jsdom'

const src = readFileSync(path.resolve(__dirname, '../electron/miniWindows.ts'), 'utf8').replace(/\r\n/g, '\n')
const startMarker = 'return `<!doctype html>'
const si = src.indexOf(startMarker)
expect(si).toBeGreaterThan(-1)
const bodyStart = si + 'return `'.length
const bodyEnd = src.indexOf('`\n}', bodyStart)
const html = src.slice(bodyStart, bodyEnd)

function mount(initialState: Record<string, unknown>) {
  const sent: any[] = []
  let stateCb: ((s: unknown) => void) | null = null
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'data:text/html,',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    beforeParse(window: any) {
      ;(window as any).miniAPI = {
        sendCommand: (c: any) => sent.push(c),
        onState: (cb: any) => { stateCb = cb; return () => {} },
        onVisibility: () => () => {},
      }
    },
  })
  stateCb?.(initialState)
  return { dom, sent, setState: (s: unknown) => stateCb?.(s) }
}

const baseState = {
  hasTrack: true, title: 'X', artist: 'Y', coverUrl: '', isPlaying: true,
  volume: 50, isMuted: false, progress: 10, duration: 100,
  lyricLines: [{ time: 0, text: '歌词' }], synced: true, theme: 'dark',
  lyricTextColor: '#ffffff', lyricControlColor: '#ff375f',
  lyricFontSize: 30, lyricFontWeight: 820, lyricFontFamily: 'system-ui',
  lyricBgOpacity: 52, repeatMode: 'none', autoTextColor: false, autoControlColor: false,
  autoLyricTextColor: '', autoLyricControlColor: '',
}

describe('背景透明度：0–100 无级', () => {
  it('面板里有背景透明度滑块，范围 0–100', () => {
    const { dom } = mount(baseState)
    const el = dom.window.document.getElementById('apBgOpacity') as HTMLInputElement
    expect(el).not.toBeNull()
    expect(el.min).toBe('0')
    expect(el.max).toBe('100')
  })

  it('渲染时把透明度写进 CSS 变量', () => {
    const { dom } = mount({ ...baseState, lyricBgOpacity: 30 })
    expect(dom.window.document.documentElement.style.getPropertyValue('--bg-opacity')).toBe('30')
  })

  it('**关键**：0（全透明）必须被正确应用，不能被 truthy 判断吞掉', () => {
    const { dom } = mount({ ...baseState, lyricBgOpacity: 0 })
    expect(dom.window.document.documentElement.style.getPropertyValue('--bg-opacity')).toBe('0')
  })

  it('100（完全实心）同样正确', () => {
    const { dom } = mount({ ...baseState, lyricBgOpacity: 100 })
    expect(dom.window.document.documentElement.style.getPropertyValue('--bg-opacity')).toBe('100')
  })

  it('拖动滑块即时预览，并回流持久化', () => {
    const { dom, sent } = mount(baseState)
    const el = dom.window.document.getElementById('apBgOpacity') as HTMLInputElement
    el.value = '0'
    el.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    // 即时预览
    expect(dom.window.document.documentElement.style.getPropertyValue('--bg-opacity')).toBe('0')
    // 松手回流
    el.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    const ap = [...sent].reverse().find((c) => c.type === 'update-lyric-appearance')
    expect(ap).toBeTruthy()
    expect(ap.lyricBgOpacity).toBe(0)
  })

  it('面板数值随状态回显', () => {
    const { dom, setState } = mount(baseState)
    setState({ ...baseState, lyricBgOpacity: 88 })
    expect((dom.window.document.getElementById('apBgOpacity') as HTMLInputElement).value).toBe('88')
    expect(dom.window.document.getElementById('apBgOpacityVal')!.textContent).toBe('88%')
  })

  it('CSS 里背景色由 --bg-opacity 驱动（真正的无级，不是几档预设）', () => {
    expect(html).toMatch(/--dock-bg: rgba\(var\(--dock-rgb\), calc\(var\(--bg-opacity\) \/ 100\)\)/)
  })

  it('**关键**：整窗有一层背景，覆盖歌词区而不是只有底部控件', () => {
    // 真实缺陷：背景只画在 .dock 上，歌词区背后全透明，
    // 浅色桌面上歌词几乎只能靠 text-shadow 辨认
    expect(html).toMatch(/\.bg \{[^}]*position: absolute; inset: 0/)
    expect(html).toMatch(/\.bg \{[^}]*rgba\(var\(--dock-rgb\), calc\(var\(--bg-opacity\) \/ 100\)\)/)
    // 背景层必须在 DOM 里
    expect(html).toContain('<div class="bg" aria-hidden="true"></div>')
    // 歌词与控制坞都在它之上
    expect(html).toMatch(/\.lyric, \.dock \{ position: relative; z-index: 1; \}/)
  })

  it('控制坞不再叠加自己的底色（避免双层变暗）', () => {
    const dockBlock = html.slice(html.indexOf('.dock {'), html.indexOf('.dock {') + 400)
    expect(dockBlock).not.toContain('background: var(--dock-bg)')
  })

  it('整窗背景跟随透明度变化（0 时完全透明）', () => {
    const { dom } = mount({ ...baseState, lyricBgOpacity: 0 })
    expect(dom.window.document.documentElement.style.getPropertyValue('--bg-opacity')).toBe('0')
    expect(dom.window.document.querySelector('.bg')).not.toBeNull()
  })

  it('主进程按 isFinite 合并（0 不会被当成缺失）', () => {
    expect(src).toMatch(/lyricBgOpacity: Number\.isFinite\(state\.lyricBgOpacity\)/)
  })
})
