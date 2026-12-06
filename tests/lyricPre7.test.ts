// v1.4.17-pre1 桌面歌词窗重构后的交互验证
// 关注三件事：进度条真的能发出 seek、外观面板齿轮态与面板联动、以及重构后脚本仍无运行时错误。
import { readFileSync } from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'
import { JSDOM } from 'jsdom'

const src = readFileSync(path.resolve(__dirname, '../electron/miniWindows.ts'), 'utf8').replace(/\r\n/g, '\n')
const startMarker = 'return \`<!doctype html>'
const si = src.indexOf(startMarker)
expect(si).toBeGreaterThan(-1)
const bodyStart = si + 'return \`'.length
const bodyEnd = src.indexOf('\`\n}', bodyStart)
expect(bodyEnd).toBeGreaterThan(bodyStart)
const html = src.slice(bodyStart, bodyEnd)

function mount(initialState: Record<string, unknown>) {
  const sent: any[] = []
  let stateCb: ((s: unknown) => void) | null = null
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'data:text/html,',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    beforeParse(window: any) {
      ;(window as any).miniAPI = {
        sendCommand: (c: any) => sent.push(c),
        onState: (cb: any) => { stateCb = cb; return () => {} },
      }
      // jsdom 没有布局引擎：给轨道一个确定宽度，才能算拖拽比例
      ;(window as any).HTMLElement.prototype.getBoundingClientRect = function () {
        return { left: 0, top: 0, right: 200, bottom: 15, width: 200, height: 15, x: 0, y: 0, toJSON() {} } as any
      }
    },
  })
  stateCb?.(initialState)
  return { dom, sent, setState: (s: unknown) => stateCb?.(s) }
}

const baseState = {
  hasTrack: true, title: 'X', artist: 'Y', coverUrl: 'https://x/c.jpg', isPlaying: true,
  volume: 50, isMuted: false, progress: 30, duration: 120,
  lyricLines: [{ time: 0, text: '歌词' }], synced: true, theme: 'dark',
  lyricTextColor: '#111111', lyricControlColor: '#222222',
  lyricFontSize: 30, lyricFontWeight: 820, lyricFontFamily: 'system-ui',
  repeatMode: 'none', autoTextColor: false, autoControlColor: false,
  autoLyricTextColor: '', autoLyricControlColor: '',
}

describe('v1.4.17-pre1 歌词窗重构', () => {
  it('脚本完整执行，进度条与控制区元素齐备', () => {
    const { dom } = mount(baseState)
    const d = dom.window.document
    for (const id of ['progress', 'pFill', 'pThumb', 'timeCur', 'timeDur', 'play', 'repeat']) {
      expect(d.getElementById(id), id).not.toBeNull()
    }
    expect(d.querySelector('.dock')).not.toBeNull()
  })

  it('进度条按 progress/duration 渲染填充与时间', () => {
    const { dom } = mount(baseState)
    const d = dom.window.document
    // 30 / 120 = 25%
    expect((d.getElementById('pFill') as HTMLElement).style.width).toBe('25%')
    expect(d.getElementById('timeCur')!.textContent).toBe('0:30')
    expect(d.getElementById('timeDur')!.textContent).toBe('2:00')
  })

  it('**关键**：点击进度条发出 seek（此前该命令无任何 UI 入口）', () => {
    const { dom, sent } = mount(baseState)
    const d = dom.window.document
    const p = d.getElementById('progress')!
    const ev = new dom.window.Event('pointerdown', { bubbles: true }) as any
    ev.clientX = 100 // 轨道宽 200 → 比例 0.5 → 60s
    p.dispatchEvent(ev)
    const up = new dom.window.Event('pointerup', { bubbles: true }) as any
    up.clientX = 100
    p.dispatchEvent(up)
    const seek = sent.find((c) => c.type === 'seek')
    expect(seek).toBeTruthy()
    expect(seek.value).toBeCloseTo(60, 5)
  })

  it('拖动中不被进度回流打断（显示拖动位置）', () => {
    const { dom, setState } = mount(baseState)
    const d = dom.window.document
    const p = d.getElementById('progress')!
    const down = new dom.window.Event('pointerdown', { bubbles: true }) as any
    down.clientX = 0
    p.dispatchEvent(down)
    // 拖动期间回流一个新进度：填充不得跳到新值
    setState({ ...baseState, progress: 90 })
    expect((d.getElementById('pFill') as HTMLElement).style.width).toBe('0%')
  })

  it('无曲目或时长为 0 时点击进度条不发出 seek', () => {
    const { dom, sent } = mount({ ...baseState, hasTrack: false, duration: 0 })
    const d = dom.window.document
    const p = d.getElementById('progress')!
    const ev = new dom.window.Event('pointerdown', { bubbles: true }) as any
    ev.clientX = 100
    p.dispatchEvent(ev)
    p.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
    expect(sent.some((c) => c.type === 'seek')).toBe(false)
  })

  it('播放按钮图标随播放态切换', () => {
    const { dom, setState } = mount(baseState)
    const d = dom.window.document
    const play = d.getElementById('play')!
    expect(play.querySelectorAll('rect').length).toBe(2) // 暂停图标
    setState({ ...baseState, isPlaying: false })
    expect(play.querySelectorAll('path').length).toBe(1) // 播放图标
  })

  it('外观面板齿轮开关与 .on 态联动', () => {
    const { dom } = mount(baseState)
    const d = dom.window.document
    const panel = d.getElementById('appearPanel')!
    const gear = d.getElementById('appearBtn')!
    expect(panel.className).not.toContain('open')
    gear.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    expect(panel.className).toContain('open')
    expect(gear.className).toContain('on')
    gear.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    expect(panel.className).not.toContain('open')
    expect(gear.className).not.toContain('on')
  })

  it('不再残留未接线的 syncColorAutoDisabled 死代码', () => {
    expect(src).not.toMatch(/function syncColorAutoDisabled/)
    expect(src).not.toMatch(/classList\.toggle\('ap-dim'/)
  })

  it('新增的 seek 命令仍在 MiniCommand 联合类型里（接口未动）', () => {
    const types = readFileSync(path.resolve(__dirname, '../src/types/electron.d.ts'), 'utf8').replace(/\r\n/g, '\n')
    expect(types).toMatch(/\{ type: 'seek'; value: number \}/)
  })
})
