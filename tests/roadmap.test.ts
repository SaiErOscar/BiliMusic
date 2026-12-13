// v1.4.19-pre1：ROADMAP 与代码事实的一致性
//
// 起因：这张表已失真——1.4.1/1.4.2/1.4.6/1.4.7/1.4.8/1.4.9 六项实测早已交付，
// 却仍标「待开发/进行中」。计划事实源一旦不可信，后续排期就全建在沙上。
//
// 这条测试不试图判断「某个功能做没做」（那需要语义理解），
// 只守住三条可机械校验的不变式。
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const roadmap = read('docs/ROADMAP.md')

describe('ROADMAP 表格结构', () => {
  it('每个版本行都有完整的 5 列', () => {
    const rows = roadmap.split('\n').filter((l) => /^\| 1\.4\.\d+ \|/.test(l))
    expect(rows.length).toBeGreaterThan(10)
    for (const row of rows) {
      // 以 | 开头结尾，中间恰好 4 个分隔符 → 5 列
      expect(row.trimEnd().endsWith('|'), row.slice(0, 40)).toBe(true)
      const cells = row.split('|').slice(1, -1)
      expect(cells.length, row.slice(0, 40)).toBe(5)
    }
  })

  it('状态列只允许既定取值', () => {
    const allowed = ['已交付', '进行中', '待开发', '待排', '规划中', '迁出 → v1.5']
    const rows = roadmap.split('\n').filter((l) => /^\| 1\.4\.\d+ \|/.test(l))
    for (const row of rows) {
      const cells = row.split('|').slice(1, -1).map((c) => c.trim())
      const status = cells[3].replace(/\*\*/g, '')
      expect(allowed.some((a) => status.includes(a)), `${cells[0]} 的状态「${status}」不在允许集合`).toBe(true)
    }
  })
})

describe('**关键**：已交付的版本不得再标为待开发', () => {
  it('1.4.1 / 1.4.2 / 1.4.6 / 1.4.7 / 1.4.8 / 1.4.9 均已交付', () => {
    for (const v of ['1.4.1', '1.4.2', '1.4.6', '1.4.7', '1.4.8', '1.4.9']) {
      const row = roadmap.split('\n').find((l) => l.startsWith(`| ${v} |`))
      expect(row, v).toBeTruthy()
      expect(row!, `${v} 应标为已交付`).toContain('已交付')
      expect(row!, `${v} 不应再标为待开发`).not.toContain('待开发')
    }
  })

  it('这些「已交付」有代码事实支撑（不是空口标注）', () => {
    // 1.4.1 发现页聚合卡片
    expect(read('src/pages/Discover.tsx')).toContain('最近播放')
    // 1.4.9 歌词窗样式预设库
    expect(read('src/theme/lyricPresets.ts')).toContain('MAX_LYRIC_PRESETS')
    // 1.4.2 平台适配层
    expect(read('src/platform/index.ts')).toContain('export const platform')
    // 1.4.8 移动端守卫
    expect(read('src/pages/Settings.tsx')).toContain('isNativeApp()')
  })

  it('service/utils 层直调 window.electronAPI 的数量不回升（解耦不回退）', () => {
    const files: string[] = []
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true })) {
        const rel = dir + '/' + e.name
        if (e.isDirectory()) walk(rel)
        else if (e.name.endsWith('.ts')) files.push(rel)
      }
    }
    walk('src/services')
    walk('src/utils')
    let hits = 0
    for (const f of files) {
      hits += (read(f).match(/window\.electronAPI/g) || []).length
    }
    // 当前只剩 ai.ts 的能力探测一处；超过 3 处说明有人在绕过 platform 层
    expect(hits, 'service/utils 层又出现了直调 window.electronAPI').toBeLessThanOrEqual(3)
  })
})

describe('跨平台口径已写入事实源', () => {
  it('排序原则里明确「发布暂停但设计须考虑迁移」', () => {
    expect(roadmap).toContain('跨平台口径')
    expect(roadmap).toMatch(/Android.*鸿蒙.*暂停|暂停.*Android/)
    expect(roadmap).toContain('platform.xxx?.')
  })

  it('Android/鸿蒙的暂停状态在表里可查', () => {
    const row147 = roadmap.split('\n').find((l) => l.startsWith('| 1.4.7 |'))
    expect(row147).toContain('Android 发布已于 1.4.16 暂停')
  })
})

describe('1.4.19 规划行存在且范围与用户决定一致', () => {
  it('三件事都写进去了', () => {
    const row = roadmap.split('\n').find((l) => l.startsWith('| 1.4.19 |'))
    expect(row, '1.4.19 行缺失').toBeTruthy()
    // 只校验三件事的实质内容，不锁死措辞：转正时该行会被改写成交付摘要，
    // 「修正 ROADMAP 失真」与「ROADMAP 失真修正」是同一件事。
    expect(row!).toMatch(/ROADMAP 失真|失真修正/)
    expect(row!).toContain('拆分')
    expect(row!).toMatch(/锁定兜底|锁定补/)
    expect(row!).toContain('可观测性')
  })

  it('依赖指向 1.4.18', () => {
    const row = roadmap.split('\n').find((l) => l.startsWith('| 1.4.19 |'))
    expect(row!).toContain('1.4.18')
  })
})
