// v1.4.19-pre2：巨型文件拆分的守卫
//
// 拆分本身不产生功能，但会让「文件多大算太大」这件事失去约束——
// 拆完不加守卫，半年后又会涨回去。这里守三条：
// 1. 拆出去的模块确实独立（纯逻辑模块不引 React、通用组件不引业务状态）
// 2. 外部 import 路径不变（拆分不改契约）
// 3. 主文件体积不再回升到拆分前的水位
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
/**
 * 体积守卫按 LF 归一化后的字节数计：Windows 的 core.autocrlf 检出会把每行 \n 变成 \r\n，
 * 用 statSync 的原始大小会在 Windows CI 上凭空多出 ~1KB，误报超限（同一份代码不该因换行判不同）。
 */
const size = (p: string) => Buffer.byteLength(read(p), 'utf8')

const flow = read('src/components/assistantActionFlow.ts')
const controls = read('src/pages/settingsControls.tsx')
const chat = read('src/components/AiChatAssistant.tsx')
const settings = read('src/pages/Settings.tsx')

describe('纯逻辑模块：assistantActionFlow', () => {
  it('不引入 React（这是它能被直接单测的根因）', () => {
    expect(flow).not.toMatch(/from 'react'/)
    expect(flow).not.toMatch(/useState|useEffect|useCallback/)
  })

  it('七个对外函数都在', () => {
    for (const fn of [
      'startAssistantAction',
      'answerAssistantAction',
      'isUnparsedAnswer',
      'isCancelWord',
      'describeCreatePlaylist',
      'describeChoice',
      'buildExecuteContext',
      'describeExecuteResult',
    ]) {
      expect(flow, fn).toContain(`export function ${fn}`)
    }
  })

  it('ActionStep 类型随迁', () => {
    expect(flow).toContain('export type ActionStep')
  })
})

describe('**关键**：外部 import 路径不变（拆分不改契约）', () => {
  it('AiChatAssistant 仍导出那七个函数（re-export）', () => {
    expect(chat).toContain("from '@/components/assistantActionFlow'")
    // 既有测试就是从这个路径 import 的，不能断
    const test = read('tests/aiChatSessionUi.test.ts')
    expect(test).toContain("from '../src/components/AiChatAssistant'")
  })

  it('DiscoverAiRecommend 的入口 import 仍然有效', () => {
    expect(read('src/components/DiscoverAiRecommend.tsx')).toContain("from '@/components/AiChatAssistant'")
    expect(chat).toContain('export function AiChatSheet')
    expect(chat).toContain('export function AiChatSheetButton')
  })

  it('Settings 默认导出仍在，页面路由不受影响', () => {
    expect(settings).toContain('export default function Settings')
  })
})

describe('通用组件模块：settingsControls', () => {
  it('五个组件都导出', () => {
    for (const c of ['SettingsGroup', 'SettingsRow', 'SegmentedControl', 'StyledSelect', 'ToggleSwitch']) {
      expect(controls, c).toContain(`export function ${c}`)
    }
  })

  it('**关键**：通用组件不碰业务状态（否则不算通用）', () => {
    expect(controls).not.toMatch(/useAppSettings|setAppSettings/)
    expect(controls).not.toMatch(/platform\./)
    expect(controls).not.toMatch(/localStorage/)
  })

  it('Settings 从新模块取组件，不再自己定义', () => {
    expect(settings).toContain("from '@/pages/settingsControls'")
    expect(settings).not.toMatch(/^function SettingsGroup\(/m)
    expect(settings).not.toMatch(/^function ToggleSwitch\(/m)
  })
})

describe('体积守卫：不许涨回拆分前的水位', () => {
  it('AiChatAssistant 低于 55KB（拆分前约 57KB）', () => {
    const kb = size('src/components/AiChatAssistant.tsx') / 1024
    expect(kb, `当前 ${kb.toFixed(1)}KB`).toBeLessThan(55)
  })

  it('Settings 低于 72KB（拆分前约 76KB）', () => {
    const kb = size('src/pages/Settings.tsx') / 1024
    expect(kb, `当前 ${kb.toFixed(1)}KB`).toBeLessThan(72)
  })

  it('拆出的模块本身也不该变成新的巨石', () => {
    expect(size('src/components/assistantActionFlow.ts') / 1024).toBeLessThan(12)
    expect(size('src/pages/settingsControls.tsx') / 1024).toBeLessThan(10)
  })
})
