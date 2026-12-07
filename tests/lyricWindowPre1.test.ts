// v1.4.18-pre1：桌面歌词窗 A（位置尺寸记忆）+ E（多屏与吸附）
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const state = read('electron/lyricWindowState.ts')
const mini = read('electron/miniWindows.ts')

describe('A 位置与尺寸记忆', () => {
  it('**关键**：不再有「每次新建回到此处」这类实现声明', () => {
    // 注意：新代码的说明性注释里会**引用**旧说法来解释改动缘由，
    // 所以不能简单搜「不持久化位置」——只校验实现句本身。
    expect(mini).not.toMatch(/每次新建回到此处/)
  })

  it('窗口创建改用状态模块解析落点，不再硬编码主屏居中', () => {
    expect(mini).toContain('resolveLyricBounds()')
    expect(mini).not.toMatch(/x: workArea\.x \+ Math\.round/)
  })

  it('顶宽高来自状态（滚动缩放后能恢复）', () => {
    expect(mini).toMatch(/const \{ width: WIN_W, height: WIN_H \} = resolved\.bounds/)
  })

  it('拖动与缩放后都记忆落点', () => {
    expect(mini).toMatch(/lyricWindow\.on\('moved'/)
    expect(mini).toMatch(/lyricWindow\.on\('resized'/)
    expect(mini).toMatch(/rememberLyricBounds\(/)
  })

  it('落盘走防抖，避免拖动时每帧写盘', () => {
    expect(state).toMatch(/setTimeout\(\(\) => \{/)
    expect(state).toMatch(/}, 400\)/)
  })

  it('关闭前强制落盘，防止防抖窗口内丢状态', () => {
    expect(mini).toMatch(/flushLyricWindowState\(\)/)
  })
})

describe('A 越界自愈：不能把窗弄丢', () => {
  it('读回时校验与屏幕有足够交集', () => {
    expect(state).toMatch(/function isVisibleOn/)
    expect(state).toMatch(/overlapX >= 40 && overlapY >= 20/)
  })

  it('不可见就回落到该屏默认位', () => {
    expect(state).toMatch(/bounds: defaultBoundsFor\(target/)
  })

  it('拔掉屏后回落到主屏', () => {
    expect(state).toMatch(/const target = pick\(preferredDisplayId\) \|\| primary/)
  })

  it('显示前再校验一次（期间可能拔屏/改分辨率）', () => {
    expect(mini).toMatch(/function applySavedBounds/)
    expect(mini).toMatch(/applySavedBounds\(win\)/)
  })

  it('拔插显示器会触发重新校验', () => {
    expect(mini).toMatch(/screen\.on\('display-removed'/)
    expect(mini).toMatch(/screen\.on\('display-added'/)
    expect(mini).toMatch(/screen\.on\('display-metrics-changed'/)
  })

  it('读坏文件不抛错，按空状态处理', () => {
    expect(state).toMatch(/catch \{\s*\n\s*cache = \{\}/)
  })
})

describe('E 按屏分桶与边缘吸附', () => {
  it('状态按 displayId 分桶，双屏各自记住落点', () => {
    expect(state).toMatch(/store\[String\(display\.id\)\] = \{/)
  })

  it('落屏取交集面积最大的那块', () => {
    expect(state).toMatch(/if \(area > bestArea\)/)
  })

  it('吸附只贴边缘，中间不吸（否则微调会被反复拽回）', () => {
    expect(state).toMatch(/function snapToEdges/)
    expect(state).toMatch(/threshold = 18/)
    // 有阈值判断
    expect(state).toMatch(/Math\.abs\(x - a\.x\) <= threshold/)
  })

  it('吸附后仍保证完全在屏内', () => {
    expect(state).toMatch(/x = Math\.min\(Math\.max\(x, a\.x\), a\.x \+ a\.width - bounds\.width\)/)
  })

  it('拖动中不吸附，只在 moved 后处理', () => {
    expect(mini).not.toMatch(/on\('moving'/)
  })
})

describe('尺寸下限防止拖成一条线', () => {
  it('窗口有 minWidth/minHeight', () => {
    expect(mini).toMatch(/minWidth: 320/)
    expect(mini).toMatch(/minHeight: 120/)
  })

  it('resizable 已开启（F 项滚轮缩放的前提）', () => {
    expect(mini).toMatch(/resizable: true/)
  })
})
