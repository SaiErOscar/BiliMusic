// @vitest-environment jsdom
/*
 * v1.4.17-pre4 回归：点「和助手说句话」必崩
 *
 * 真实报错：ReferenceError: Cannot access 'L' before initialization
 * 位置：useMemo 内部。
 *
 * 根因：Agent 的上下文 useMemo 被写在组件开头，而回调里引用的
 * readPlaylists 是**稍后**才用 const 声明的（useCallback）。
 * 首帧执行到 useMemo 时，readPlaylists 仍在 TDZ 里，直接抛错。
 * 这与是否开启 Agent 模式无关——组件一挂载就崩。
 *
 * 这条测试守的是「声明顺序」：源码里 readPlaylists 的声明必须早于
 * 任何引用它的 hook。
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const src = read('src/components/AiChatAssistant.tsx')

describe('**关键**：Agent 上下文不得引用尚未初始化的变量（TDZ）', () => {
  it('readPlaylists 声明早于 agentContext 的 useMemo', () => {
    const declIdx = src.indexOf('const readPlaylists = useCallback(')
    const useIdx = src.indexOf('const agentContext = useMemo(')
    expect(declIdx).toBeGreaterThan(-1)
    expect(useIdx).toBeGreaterThan(-1)
    // 引用必须发生在声明之后，否则首帧就是 TDZ
    expect(useIdx, 'agentContext 必须在 readPlaylists 声明之后').toBeGreaterThan(declIdx)
  })

  it('useAgentRunner 同样在 readPlaylists 之后', () => {
    const declIdx = src.indexOf('const readPlaylists = useCallback(')
    const runnerIdx = src.indexOf('useAgentRunner(')
    expect(runnerIdx).toBeGreaterThan(declIdx)
  })

  it('组件体里不存在「在声明前引用」的其他 const 依赖', () => {
    // 逐个检查 agentContext 回调里用到的标识符
    const useIdx = src.indexOf('const agentContext = useMemo(')
    const block = src.slice(useIdx, src.indexOf('const { state: agentState', useIdx))
    for (const id of ['player', 'progress', 'readPlaylists']) {
      const decl = src.indexOf('const ' + id + ' =') >= 0
        ? src.indexOf('const ' + id + ' =')
        : src.indexOf('const ' + id + ' =')
      // 参数解构的写法（const progress = usePlayerProgress()）也要算
      const alt = src.indexOf('const ' + id + ' = use')
      const firstDecl = decl >= 0 ? decl : alt
      expect(firstDecl, id + ' 必须先声明').toBeLessThan(useIdx)
      expect(block, id).toContain(id)
    }
  })
})

describe('崩溃修复不改变既有行为', () => {
  it('Agent 分支仍然受 settings.aiAgentMode 控制', () => {
    const idx = src.indexOf('if (settings.aiAgentMode) {')
    expect(idx).toBeGreaterThan(-1)
    const after = src.slice(idx, idx + 400)
    expect(after).toContain('agentRun(')
  })

  it('关闭 Agent 时仍走原来的意图分发路径', () => {
    expect(src).toContain('let plan: AssistantPlan')
    expect(src).toContain('planAssistantRequest(')
  })

  it('Agent 运行器失败时不吞错误（会作为消息返回）', () => {
    expect(src).toContain('res.reply || ')
  })
})
