// v1.4.16-pre6 歌词窗 bug 排查（第二轮）
//
// 这一轮不看「功能缺不缺」，只看「已有功能在边界上会不会坏」。
// 每条都对应一个真实可复现的边界条件。
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const mini = read('electron/miniWindows.ts')

describe('无时间轴歌词（纯文本）', () => {
  it('不再被整体判成「暂无歌词」', () => {
    // 旧写法：if (!state.synced || !state.lyricLines || ...) → 显示暂无歌词
    expect(mini).not.toMatch(/if \(!state\.synced \|\| !state\.lyricLines/)
    // 新写法只判有没有行
    expect(mini).toMatch(/if \(!state\.lyricLines \|\| state\.lyricLines\.length === 0\)/)
  })

  it('有无时间轴各走各的索引逻辑', () => {
    expect(mini).toMatch(/state\.synced\s*\n?\s*\? activeIndex\(/)
    expect(mini).toMatch(/activeIndexUnsynced\(\)/)
  })

  it('**关键**：无时间轴时按总时长平均分配进度，而不是停在最后一行', () => {
    // 二分查找对全 -1 的 time 会返回最后一行——必须有独立分支
    expect(mini).toMatch(/function activeIndexUnsynced/)
    expect(mini).toMatch(/Math\.floor\(ratio \* lines\.length\)/)
  })

  it('无时间轴时每句时长按 总时长/行数 估算（否则滚动时长算不出来）', () => {
    expect(mini).toMatch(/if \(!state\.synced\) \{/)
    expect(mini).toMatch(/total \/ lines\.length/)
  })
})

describe('切歌与归属', () => {
  it('**关键**：归属判断不再回落到 title', () => {
    // title 可能同名，回落会导致换歌后不重置布局缓存
    expect(mini).not.toMatch(/state\.lyricTrackId \|\| state\.title/)
    expect(mini).toMatch(/const trackKey = state\.lyricTrackId \|\| ''/)
  })

  it('归属变化时三份缓存全部重置', () => {
    const body = mini.slice(mini.indexOf('const trackKey = state.lyricTrackId'))
    const seg = body.slice(0, 400)
    expect(seg).toMatch(/currentPlan = null/)
    expect(seg).toMatch(/currentPlanIdx = -2/)
    expect(seg).toMatch(/lastRenderedIdx = -2/)
  })
})

describe('idle 占位态', () => {
  it('进入 idle 时清掉滚动变量，不会带着上一句的位移', () => {
    expect(mini).toMatch(/const idle = \(text\) =>/)
    const body = mini.slice(mini.indexOf('const idle = (text) =>'))
    const seg = body.slice(0, 320)
    expect(seg).toMatch(/removeProperty\('--scroll-x'\)/)
    expect(seg).toMatch(/removeProperty\('--scroll-ms'\)/)
  })

  it('四种 idle 文案都走统一入口', () => {
    for (const t of ['未在播放', '无歌词', '匹配歌词中…', '暂无歌词']) {
      expect(mini).toContain(`idle('${t}')`)
    }
  })

  it('**关键**：200ms 定时器不再给 idle 元素补 .show', () => {
    const body = mini.slice(mini.indexOf('lyricTimer = setTimeout'))
    const seg = body.slice(0, 260)
    // 必须同时排除 noLyric / lyricLoading / 空行
    expect(seg).toMatch(/state\.noLyric/)
    expect(seg).toMatch(/state\.lyricLoading/)
    expect(seg).toMatch(/!state\.lyricLines\.length/)
  })
})

describe('CI 不再发布安卓', () => {
  const wf = read('.github/workflows/build.yml')

  it('android job 已移除', () => {
    expect(wf).not.toMatch(/^  android:/m)
    expect(wf).not.toMatch(/Android \(Capacitor\)/)
  })

  it('release 不再依赖 android', () => {
    // v1.5.0 起 release 额外依赖 Windows Rust 构建 job；v1.5.1 再增 Linux Rust，但依然不依赖 android
    expect(wf).toMatch(/needs: \[build[^\]]*\]/)
    expect(wf).toMatch(/needs: \[build[^\]]*build-rust-windows[^\]]*\]/)
    expect(wf).toMatch(/needs: \[build[^\]]*build-rust-linux[^\]]*\]/)
    expect(wf).not.toMatch(/needs: \[build[^\]]*android[^\]]*\]/)
    expect(wf).not.toMatch(/needs: \[build, android\]/)
  })

  it('release 里不再下载安卓产物', () => {
    expect(wf).not.toMatch(/Download Android release APK/)
    expect(wf).not.toMatch(/Download Android release AAB/)
  })

  it('不再引用安卓 keystore secret', () => {
    expect(wf).not.toMatch(/ANDROID_KEYSTORE_BASE64/)
  })

  it('保留了恢复说明（不是静默删除）', () => {
    expect(wf).toMatch(/安卓端暂停发布/)
    expect(wf).toMatch(/将来恢复/)
  })

  it('鸿蒙链路不受影响', () => {
    const pkg = JSON.parse(read('package.json'))
    expect(pkg.scripts['harmony:prepare']).toBeTruthy()
    expect(pkg.scripts['harmony:build']).toBeTruthy()
  })
})
