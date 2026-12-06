/**
 * v1.4.17：Agent 模式的 UI 接入层。
 *
 * 把「模型决策 → 执行工具 → 回灌结果 → 再决策」这条循环接到既有的
 * assistantExecutor 上：Agent 不重造执行能力，只是换一种触发方式。
 *
 * 安全口径（与 aiAgent 一致）：
 * - confirm 级动作默认**不自动执行**，而是转成一次用户确认（needsConfirm），
 *   用户点「继续」才带着 confirmed=true 再跑一轮。这样「删除歌单」这类
 *   不可逆动作不会被 Agent 偷偷做掉。
 * - 每个动作的输出都原样回灌给模型，模型据此决定下一步——这就是「获得工具输出」。
 */
import { useCallback, useRef, useState } from 'react'
import { aiChat, getAiConfig } from '@/services/ai'
import { runAgent, stepsToLogToolCalls, type AgentStep } from '@/services/aiAgent'
import { logAiCall } from '@/services/aiLog'
import { checkVisionCapability, type ImageAttachment } from '@/services/aiVision'
import { executeAssistantAction, type ExecuteContext } from '@/services/assistantExecutor'

export interface AgentUiState {
  running: boolean
  steps: AgentStep[]
  reply: string
  /** 需要用户确认才能继续时的提示 */
  pendingConfirm: { tool: string; args: Record<string, unknown>; message: string } | null
}

export function useAgentRunner(context: ExecuteContext | null) {
  const [state, setState] = useState<AgentUiState>({ running: false, steps: [], reply: '', pendingConfirm: null })
  const cancelRef = useRef(false)

  const run = useCallback(async (request: string, images: ImageAttachment[] = []): Promise<{ reply: string; steps: AgentStep[] }> => {
    if (!context) {
      const reply = '播放器还没准备好，稍后再试。'
      setState({ running: false, steps: [], reply, pendingConfirm: null })
      return { reply, steps: [] }
    }
    const config = await getAiConfig()
    const vision = checkVisionCapability(config.model, config.source)
    // 不支持图片时**直接拒绝**，并把理由说清楚（用户口径：不接受则直接不允许发送并说明理由）
    if (images.length > 0 && !vision.supported) {
      setState({ running: false, steps: [], reply: vision.reason, pendingConfirm: null })
      return { reply: vision.reason, steps: [] }
    }

    cancelRef.current = false
    setState({ running: true, steps: [], reply: '', pendingConfirm: null })
    const startedAt = Date.now()

    const result = await runAgent({
      request,
      chat: async (messages, purpose) => aiChat(config, {
        channel: 'agent',
        purpose,
        messages: messages as never,
        temperature: 0.3,
        timeoutMs: 90000,
      }),
      runTool: async (tool, args) => {
        const r = await executeAssistantAction(tool, args, context)
        if (r.needsConfirm) {
          // 不自动执行不可逆动作：把确认交给用户
          return { ok: false, message: `需要用户确认后才能执行：${r.message}` }
        }
        return { ok: r.ok, message: r.message }
      },
      onStep: (step) => {
        setState((prev) => ({ ...prev, steps: [...prev.steps, step] }))
      },
    })

    logAiCall({
      channel: 'agent',
      title: 'Agent 任务',
      input: request,
      output: result.reply,
      error: result.error,
      ms: Date.now() - startedAt,
      toolCalls: stepsToLogToolCalls(result.steps),
    })

    setState({ running: false, steps: result.steps, reply: result.reply, pendingConfirm: null })
    return { reply: result.reply, steps: result.steps }
  }, [context])

  const cancel = useCallback(() => { cancelRef.current = true }, [])

  return { state, run, cancel }
}
