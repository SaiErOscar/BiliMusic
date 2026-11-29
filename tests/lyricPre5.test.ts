// v1.4.16-pre5 修三个桌面歌词 bug
//
// 1. 较长英文+中文混排时，在「单行」与「双行」之间反复横跳；
// 2. 歌词下方阴影过重；
// 3. 切歌后歌词窗仍显示上一首的歌词（播放页却显示匹配中/无歌词）。
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { planLyricLayout } from '../src/services/desktopLyricLines'

/** 读源码统一换行：CI 的 windows-latest 检出是 CRLF，按 LF 写死的断言会「本地绿、CI 红」 */
const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

const mini = read('electron/miniWindows.ts')
const sync = read('src/hooks/useMiniWindowSync.ts')

/*
 * 一、横跳
 *
 * 根因：布局判定用**字符宽度估算**，而浏览器真实折行由字体度量/字距/连字决定。
 * 估算说放得下 → 设单行 → 实际溢出 → 下一帧又判放不下，如此振荡。
 * 且旧实现每次进度推送（约 250ms）都重算一次，抖动被放大成可见的横跳。
 */
describe('横跳：改用真实测量 + 一句只判一次', () => {
  it('不再用字符宽度估算判定布局', () => {
    // 旧的估算函数必须消失
    expect(mini).not.toMatch(/function estimateWidth/)
    // 旧的四参 planLayout（估算版）也必须消失
    expect(mini).not.toMatch(/function planLayout\(text, fontSize, availableWidth, hasSub, lineSeconds\)/)
  })

  it('用真实渲染宽度判定（量具 + getBoundingClientRect）', () => {
    expect(mini).toMatch(/measureNowrapWidth/)
    expect(mini).toMatch(/getBoundingClientRect\(\)\.width/)
    // 量具必须 nowrap，否则量到的是折行后的宽度
    expect(mini).toMatch(/white-space:nowrap/)
  })

  it('**关键**：布局结论按行缓存，进度推送不再重算', () => {
    expect(mini).toMatch(/currentPlan/)
    expect(mini).toMatch(/currentPlanIdx !== idx/)
  })

  it('**关键**：只有换句/换副行/换字号才重新判定', () => {
    expect(mini).toMatch(/if \(changed \|\| !currentPlan \|\| currentPlanIdx !== idx \|\| subChanged \|\| styleChanged\)/)
  })

  it('字号或字体变化会重算（否则调大字号后歌词被裁）', () => {
    expect(mini).toMatch(/const styleKey = /)
    expect(mini).toMatch(/styleChanged/)
  })

  it('纯函数支持传入真实测量宽度', () => {
    const text = 'x'.repeat(50)
    // 估算宽度下会滚动
    const estimated = planLyricLayout({ text, fontSize: 30, availableWidth: 100, hasSub: true })
    expect(estimated.mode).toBe('scroll')
    // 明确告诉它「实测只有 50px 放得下」→ 必须变 plain，而不是继续按估算滚动
    const measured = planLyricLayout({ text, fontSize: 30, availableWidth: 100, hasSub: true, measuredWidth: 50 })
    expect(measured.mode).toBe('plain')
  })

  it('measuredWidth 非法时退回估算，不抛错', () => {
    const r1 = planLyricLayout({ text: '短', fontSize: 30, availableWidth: 500, hasSub: false, measuredWidth: NaN })
    expect(r1.mode).toBe('plain')
    const r2 = planLyricLayout({ text: '短', fontSize: 30, availableWidth: 500, hasSub: false, measuredWidth: -1 })
    expect(r2.mode).toBe('plain')
  })
})

/*
 * 二、滚动时只显示一行
 */
describe('滚动时只显示一行', () => {
  it('.scroll 强制单行，不会按单词折行', () => {
    expect(mini).toMatch(/\.line\.scroll \{[^}]*white-space:\s*nowrap/)
  })

  it('英文长句（有空格可折行）在双语下也必须滚动而不是折行', () => {
    const english = 'this is a very long english lyric line that should scroll'
    const plan = planLyricLayout({ text: english, fontSize: 30, availableWidth: 300, hasSub: true })
    expect(plan.mode).toBe('scroll')
  })
})

/*
 * 三、阴影
 */
describe('阴影减淡', () => {
  it('主行阴影不再是 20px 大扩散', () => {
    expect(mini).not.toMatch(/\.line \{[^}]*text-shadow:\s*0 2px 20px rgba\(0,0,0,\.5\)/)
  })

  it('主行改用贴字小阴影 + 极淡扩散', () => {
    expect(mini).toMatch(/\.line \{[^}]*text-shadow: 0 1px 2px rgba\(0,0,0,\.28\), 0 0 10px rgba\(0,0,0,\.14\)/)
  })

  it('副行阴影同样减淡，且比主行更轻', () => {
    expect(mini).toMatch(/\.sub \{[^}]*text-shadow: 0 1px 2px rgba\(0,0,0,\.24\), 0 0 8px rgba\(0,0,0,\.12\)/)
  })
})

/*
 * 四、歌词串曲
 *
 * 根因：切歌后没有先清空 lyrics，异步拉取的空窗期里歌词窗拿到的仍是上一首的 lines。
 * 播放页有 loading 态所以正常，两边表现不一致。
 */
describe('切歌不串词：立即清空 + 归属校验 + 加载态', () => {
  it('**关键**：切歌时立刻清空并置 loading，不等异步结果', () => {
    const body = sync.slice(sync.indexOf('// 曲目变化时获取歌词'))
    const clearIdx = body.indexOf("setLyrics({ lines: [], synced: false, noLyric: false, trackId: track.id, loading: true })")
    const fetchIdx = body.indexOf('getLyricForTrack(track)')
    expect(clearIdx).toBeGreaterThan(-1)
    expect(fetchIdx).toBeGreaterThan(-1)
    // 必须先清空再拉取，顺序反了就还是有空窗
    expect(clearIdx).toBeLessThan(fetchIdx)
  })

  it('歌词带上归属 trackId，歌词窗据此拒绝上一首的词', () => {
    expect(sync).toMatch(/trackId: track\.id/)
    expect(mini).toMatch(/lyricTrackId/)
  })

  it('换歌时丢弃布局缓存（否则沿用上一首的判定）', () => {
    expect(mini).toMatch(/currentLyricTrackId/)
    expect(mini).toMatch(/currentLyricTrackId !== trackKey/)
  })

  it('歌词窗有「匹配歌词中」态，与播放页 loading 对齐', () => {
    expect(mini).toMatch(/匹配歌词中/)
    expect(mini).toMatch(/state\.lyricLoading/)
  })

  it('拿不到歌词时显示「暂无歌词」，不再回落成歌名', () => {
    // v1.4.16-pre6：四种占位态统一走 idle() 入口，写法从 textContent 赋值改为调用
    expect(mini).toMatch(/idle\('暂无歌词'\)/)
    // 旧的「回落到歌名」写法必须消失
    expect(mini).not.toMatch(/line\.textContent = state\.title \|\| state\.artist \|\| '暂无歌词'/)
  })

  it('加载态与归属字段随 lyricLines 一起下发，不会沿用上次的值', () => {
    expect(mini).toMatch(/lyricTrackId: typeof state\.lyricTrackId === 'string' \? state\.lyricTrackId : ''/)
    expect(mini).toMatch(/lyricLoading: Boolean\(state\.lyricLoading\)/)
  })
})
