import { readFileSync } from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'

// v1.5.2 回归：Rust 版（Tauri 2 / WebKitGTK）深色模式下 select 白底白字。
//
// 根因：WebKitGTK 的 <select> 是原生 GTK 控件，即使 CSS 写了 background / color，
// 它仍按（浅色）GTK 主题绘制浅色背景，文字颜色却取 CSS 的浅色前景色 → 白底白字。
// 修复：给 select 关闭原生外观（-webkit-appearance: none; appearance: none;）并用
// background-image 内联 SVG 自绘下拉箭头；同时浮层覆盖规则必须用 background-color
// 而非 background 简写，否则会把箭头 background-image 重置掉。

const css = readFileSync(path.resolve(__dirname, '../src/styles/index.css'), 'utf8').replace(/\r\n/g, '\n')
const miniRs = readFileSync(path.resolve(__dirname, '../src-tauri/src/mini.rs'), 'utf8').replace(/\r\n/g, '\n')

/** 去掉 CSS 注释，避免注释里的文字干扰断言 */
function stripCssComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '')
}

/** 取某个选择器（行尾恰好是 `{`）的规则体；找不到返回 null */
function ruleBody(src: string, selector: string): string | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'm')
  const m = src.match(re)
  return m ? m[1] : null
}

/** 取一段以 `marker` 开头的规则（可含逗号分组选择器），返回 { selector, body } */
function ruleAt(src: string, marker: string): { selector: string; body: string } | null {
  const idx = src.indexOf(marker)
  if (idx < 0) return null
  const open = src.indexOf('{', idx)
  const close = src.indexOf('}', open)
  if (open < 0 || close < 0) return null
  return { selector: src.slice(idx, open), body: src.slice(open + 1, close) }
}

const cssClean = stripCssComments(css)

describe('v1.5.2 深色模式 select 白底白字修复（WebKitGTK）', () => {
  describe('.settings-select', () => {
    const body = ruleBody(cssClean, '.settings-select')

    it('规则存在', () => {
      expect(body).toBeTruthy()
    })

    it('关闭原生外观（WebKitGTK 白底白字根因）', () => {
      expect(body).toMatch(/-webkit-appearance:\s*none/)
      expect(body).toMatch(/(?<!-webkit-)appearance:\s*none/)
    })

    it('用 background-color 保留深色/浅色卡片底色，不用 background 简写', () => {
      expect(body).toMatch(/background-color:\s*var\(--color-card\)/)
      expect(body).not.toMatch(/(^|[;\s])background:\s/)
    })

    it('用内联 SVG 自绘下拉箭头，并在右侧留出位置', () => {
      expect(body).toMatch(/background-image:\s*url\("data:image\/svg\+xml,/)
      expect(body).toMatch(/background-repeat:\s*no-repeat/)
      expect(body).toMatch(/background-position:\s*right\s+\d+px\s+center/)
      expect(body).toMatch(/background-size:\s*\d+px\s+\d+px/)
      // 右内边距需给箭头留空间
      const pad = body!.match(/padding:\s*0\s+(\d+)px\s+0\s+12px/)
      expect(pad).toBeTruthy()
      expect(Number(pad![1])).toBeGreaterThanOrEqual(24)
    })

    it('文字色仍跟随主题（深色浅字），选项配色保留', () => {
      expect(body).toMatch(/color:\s*var\(--color-foreground\)/)
      const option = ruleBody(cssClean, '.settings-select option')
      expect(option).toMatch(/background:\s*var\(--color-card\)/)
      expect(option).toMatch(/color:\s*var\(--color-foreground\)/)
    })
  })

  describe('.ai-sheet / .wb-panel 浮层覆盖', () => {
    it('深色浮层规则用 background-color，不重置自绘箭头', () => {
      const rule = ruleAt(cssClean, '.ai-sheet .settings-input,')
      expect(rule).toBeTruthy()
      expect(rule!.selector).toContain('.ai-sheet .settings-select')
      expect(rule!.selector).toContain('.wb-panel .settings-select')
      expect(rule!.body).toMatch(/background-color:\s*var\(--glass-bg/)
      expect(rule!.body).not.toMatch(/(^|[;\s])background:\s/)
    })

    it("浅色主题浮层规则用 background-color，不重置自绘箭头", () => {
      const rule = ruleAt(cssClean, "[data-theme='light'] .ai-sheet .settings-input,")
      expect(rule).toBeTruthy()
      expect(rule!.selector).toContain('.ai-sheet .settings-select')
      expect(rule!.selector).toContain('.wb-panel .settings-select')
      expect(rule!.body).toMatch(/background-color:\s*#f5f5f7/)
      expect(rule!.body).not.toMatch(/(^|[;\s])background:\s/)
    })
  })

  describe('.local-sort（本地音乐排序 select）', () => {
    const body = ruleBody(cssClean, '.local-sort')

    it('规则存在且关闭原生外观', () => {
      expect(body).toBeTruthy()
      expect(body).toMatch(/-webkit-appearance:\s*none/)
      expect(body).toMatch(/(?<!-webkit-)appearance:\s*none/)
    })

    it('保留玻璃底色并自绘箭头，不用 background 简写', () => {
      expect(body).toMatch(/background-color:\s*var\(--glass-bg\)/)
      expect(body).not.toMatch(/(^|[;\s])background:\s/)
      expect(body).toMatch(/background-image:\s*url\("data:image\/svg\+xml,/)
      expect(body).toMatch(/background-repeat:\s*no-repeat/)
      expect(body).toMatch(/background-position:\s*right\s+\d+px\s+center/)
      expect(body).toMatch(/background-size:\s*\d+px\s+\d+px/)
      // 右内边距需给箭头留空间
      const pad = body!.match(/padding:\s*7px\s+(\d+)px\s+7px\s+11px/)
      expect(pad).toBeTruthy()
      expect(Number(pad![1])).toBeGreaterThanOrEqual(24)
    })
  })

  describe('src-tauri/src/mini.rs 桌面歌词外观面板 #appearPanel select', () => {
    /** 取以 marker 开头、到行尾为止的一行 CSS（mini.rs 的 CSS 是压缩成单行的） */
    function cssLine(marker: string): string | null {
      const line = miniRs.split('\n').find((l) => l.trim().startsWith(marker))
      return line ?? null
    }

    it('#appearPanel select 关闭原生外观并自绘箭头', () => {
      const line = cssLine('#appearPanel select {')
      expect(line).toBeTruthy()
      expect(line).toMatch(/-webkit-appearance:\s*none/)
      expect(line).toMatch(/(?<!-webkit-)appearance:\s*none/)
      expect(line).toMatch(/background-color:\s*#2a2a2e/)
      expect(line).toMatch(/background-image:\s*url\("data:image\/svg\+xml,/)
      expect(line).toMatch(/background-repeat:\s*no-repeat/)
      expect(line).toMatch(/background-position:\s*right\s+\d+px\s+center/)
      expect(line).not.toMatch(/(^|[;\s])background:\s*#2a2a2e/)
      // 保留深色底浅色字
      expect(line).toMatch(/color:\s*#eee/)
    })

    it('body.light 覆盖用 background-color，保留箭头且保持浅底深字', () => {
      const line = cssLine('body.light #appearPanel select {')
      expect(line).toBeTruthy()
      expect(line).toMatch(/background-color:\s*#ffffff/)
      expect(line).not.toMatch(/(^|[;\s])background:\s*#ffffff/)
      expect(line).toMatch(/color:\s*#333/)
    })

    it('#appearPanel select option 仍保留深色配色', () => {
      const line = cssLine('#appearPanel select option {')
      expect(line).toBeTruthy()
      expect(line).toMatch(/background:\s*#2a2a2e/)
      expect(line).toMatch(/color:\s*#eee/)
    })
  })
})
