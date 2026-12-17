/**
 * v1.4.17-pre3 AI Agent 模式。
 *
 * 用户口径：「为 AI 新增 Agent 模式，将不涉及账号、备份等安全的软件功能包装成
 * 工具接口给 AI，可以多轮调用，让 AI 作为 Agent，在 B 站上寻找音乐，或执行下载导出等，
 * 默认关闭，开启需用户二次确认『开启此功能会大幅增加 token 消耗，是否继续』。」
 *
 * ## 安全边界（这是本模块的第一原则）
 *
 * **不暴露**：账号（登录/切换/Cookie）、备份（导出/导入/WebDAV 配置）、
 * 设置里的敏感项（API 密钥、代理地址）、任何读写本机文件的动作。
 * 工具清单来自 assistantActions 的声明式注册表，但**必须再过一道白名单**——
 * 注册表是给「对话助手」用的，它的边界与 Agent 不同，不能直接照搬。
 *
 * ## 为什么用 assistantActions 当底座
 *
 * 那 56 个动作已经把「有哪些能力、参数是什么、风险几级」声明清楚了，
 * Agent 只是换一种调用方式（模型自己决定调哪个、连续调多次），
 * 不需要重造一套能力层。执行仍走 assistantExecutor，副作用与确认口径一致。
 *
 * ## 轮数上限
 *
 * 硬上限 8 轮。用户在开启时被明确告知「会大幅增加 token 消耗」，
 * 只有真的有上限，这句话才不是空话。到上限就停，把已完成的部分汇报出来。
 */

import { ASSISTANT_ACTIONS, type AssistantAction } from '@/services/assistantActions'
import { findRestrictedGuides, getRestrictedGuide, listRestrictedGuides, renderRestrictedGuidesForPrompt, type RestrictedGuide } from '@/services/restrictedGuides'
import type { AiLogChannel } from '@/services/aiLog'

/** 单次 Agent 任务的最大轮数（硬上限，不因模型要求而放宽） */
export const AGENT_MAX_ROUNDS = 8

/**
 * Agent 可以调用的动作组：**全部**。
 *
 * 用户口径（v1.4.17 追加）：「Agent 要能实现除了因安全问题隐藏的接口，
 * 其余本软件的所有能力，并获得工具输出，同时可以进行多轮。」
 *
 * 所以这里不再按组收窄，而是全组放开。安全性由**动作表本身**保证，不靠这一层兜底：
 * assistantActions 的注释写得很清楚——「语音/对话永远不包含 OTA 更新、备份恢复、
 * 退出登录——它们根本不进这张表」。也就是说，备份、账号、登录、更新这些
 * 敏感能力压根没有对应的动作 id，Agent 想调也调不到。
 *
 * 这样做的另一个好处：将来往表里加新功能，Agent 自动就能用，不用再改一次白名单。
 */
export const AGENT_ALLOWED_GROUPS = [
  'playback', 'playlist', 'favorite', 'download', 'search', 'export', 'settings', 'system', 'wiki',
] as const

/**
 * 仍然排除的动作 id。
 *
 * 用户要求「除了因安全问题隐藏的接口，其余所有能力」——这里留空，
 * 因为真正该隐藏的能力根本不在动作表里（见上）。
 *
 * 保留这个常量而不是删掉：它是一条**显式**的安全出口，
 * 将来若某个动作需要临时对 Agent 关闭，在这里加一行即可，
 * 不用回头改 buildAgentTools 的逻辑。
 */
export const AGENT_DENIED_ACTION_IDS: readonly string[] = []

export interface AgentTool {
  /** 动作 id，与 assistantActions 一致 */
  id: string
  /** 中文名 */
  label: string
  /** 参数声明（原样取自注册表） */
  params: AssistantAction['params']
  /** 风险等级：safe 直接执行，confirm 需会话级授权 */
  risk: 'safe' | 'confirm'
}

/**
 * 构建 Agent 可用工具清单。
 *
 * 每次调用都现算而不缓存：注册表是模块级常量，但白名单是本模块的语义，
 * 两者分开算能保证「改了白名单立刻生效」，也不会出现缓存与注册表不一致。
 */
export function buildAgentTools(): AgentTool[] {
  const allowed = new Set<string>(AGENT_ALLOWED_GROUPS)
  const denied = new Set<string>(AGENT_DENIED_ACTION_IDS)
  return ASSISTANT_ACTIONS
    .filter((a) => allowed.has(a.group) && !denied.has(a.id))
    .map((a) => ({ id: a.id, label: a.label, params: a.params, risk: a.risk }))
}

/**
 * v1.4.17：两个**内置**工具，不属于 assistantActions。
 *
 * 用户要求「因安全受限的软件能力如何使用 UI 操作应提供一份文档，
 * 当 Agent 需要的时候可以查阅此文档，给用户指导」。
 *
 * 受限能力（登录、备份、WebDAV、密钥、更新、本地目录）不能执行，
 * 但 Agent 要能「查文档 → 教用户怎么点」。这两个工具就是那条通道。
 */
export const GUIDE_TOOLS: AgentTool[] = [
  {
    id: 'guide.search',
    label: '查受限能力的操作文档（按关键词）',
    params: [{ name: 'query', type: 'string', required: true, desc: '用户的说法或关键词' }],
    risk: 'safe',
  },
  {
    id: 'guide.get',
    label: '取某份受限能力的完整操作步骤',
    params: [{ name: 'id', type: 'string', required: true, desc: '文档 id，如 account-login' }],
    risk: 'safe',
  },
]

/** 全部可用工具 = 动作表里的 + 两个查文档工具 */
export function buildAllAgentTools(): AgentTool[] {
  return [...GUIDE_TOOLS, ...buildAgentTools()]
}

/** 按 id 查一个 Agent 工具（同时校验它确实在白名单里） */
export function getAgentTool(id: string): AgentTool | undefined {
  return buildAllAgentTools().find((t) => t.id === id)
}

/**
 * 执行内置工具（目前只有两个查文档的）。
 *
 * 返回 null 表示「不是内置工具」，由调用方转给真正的动作执行器；
 * 返回结果对象表示已经处理完。
 */
export function runGuideTool(tool: string, args: Record<string, unknown>): { ok: boolean; message: string } | null {
  if (tool === 'guide.search') {
    const query = typeof args.query === 'string' ? args.query : ''
    const hits = findRestrictedGuides(query)
    if (!hits.length) {
      const all = listRestrictedGuides().map((g) => `${g.id}（${g.title}）`).join('、')
      return { ok: false, message: `没有匹配的文档。现有文档：${all}` }
    }
    const top = hits.slice(0, 3)
    return {
      ok: true,
      message: top
        .map((g) => `${g.id}｜${g.title}｜入口：${g.entry}`)
        .join('\n'),
    }
  }
  if (tool === 'guide.get') {
    const id = typeof args.id === 'string' ? args.id : ''
    const guide = getRestrictedGuide(id)
    if (!guide) {
      const all = listRestrictedGuides().map((g) => g.id).join('、')
      return { ok: false, message: `没有 id 为「${id}」的文档。可用：${all}` }
    }
    return { ok: true, message: renderGuide(guide) }
  }
  return null
}

/** 把一份指南渲染成 Agent 可以直接转述的文本 */
export function renderGuide(guide: RestrictedGuide): string {
  return [
    `【${guide.title}】`,
    `为什么不代做：${guide.whyRestricted}`,
    `入口：${guide.entry}`,
    '步骤：',
    ...guide.steps.map((s, i) => `${i + 1}. ${s}`),
    '注意：',
    ...guide.cautions.map((c) => `- ${c}`),
  ].join('\n')
}

/** 把工具清单渲染成提示词里的工具段（比对话助手那份更短，只列 id + 名 + 参数） */
export function renderAgentToolsForPrompt(): string {
  const tools = buildAllAgentTools()
  const lines: string[] = [
    '【工具清单】每行：<工具 id> <中文名>(参数)。参数写作 名称:类型，可选加 ?；枚举用 =a|b|c。',
    '调用工具时**只输出一个 JSON 对象**，不要输出别的内容：',
    '{"tool":"工具 id","args":{...},"why":"一句话说明为什么调它"}',
    '完成任务或不需要再调工具时，输出：{"done":true,"reply":"给用户的最终答复"}',
    `最多连续调用 ${AGENT_MAX_ROUNDS} 轮。工具失败就把错误如实告诉用户，不要反复重试同一个调用。`,
  ]
  for (const t of tools) {
    const params = t.params.map((p) => `${p.name}${p.required ? '' : '?'}:${p.type}${p.type === 'enum' && p.options?.length ? '=' + p.options.map((o) => o.value).join('|') : ''}`).join(', ')
    lines.push(`${t.id} ${t.label}(${params})`)
  }
  lines.push('')
  lines.push(renderRestrictedGuidesForPrompt())
  return lines.join('\n')
}

/** 模型一次决策：调工具 / 结束 / 无法解析 */
export type AgentDecision =
  | { kind: 'tool'; tool: string; args: Record<string, unknown>; why: string }
  | { kind: 'done'; reply: string }
  | { kind: 'invalid'; raw: string; reason: string }

/**
 * 解析模型的一轮输出。
 *
 * 模型经常不听话：包一层 markdown 代码块、在 JSON 前后写解释、
 * 或者干脆回一句自然语言。这里尽量宽容地取出 JSON，
 * 取不到就返回 invalid，由调用方决定「再问一次」还是「就此收尾」——
 * 不在这里自作主张，否则会掩盖模型不遵守格式这件事。
 */
export function parseAgentDecision(reply: string): AgentDecision {
  const raw = String(reply || '').trim()
  if (!raw) return { kind: 'invalid', raw, reason: '模型没有返回内容' }

  const candidate = extractJson(raw)
  if (!candidate) return { kind: 'invalid', raw, reason: '没有找到 JSON 对象' }

  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(candidate) as Record<string, unknown>
  } catch {
    return { kind: 'invalid', raw, reason: 'JSON 解析失败' }
  }
  if (!obj || typeof obj !== 'object') return { kind: 'invalid', raw, reason: 'JSON 不是对象' }

  if (obj.done === true) {
    const replyText = typeof obj.reply === 'string' ? obj.reply.trim() : ''
    return { kind: 'done', reply: replyText || '已完成。' }
  }
  const tool = typeof obj.tool === 'string' ? obj.tool.trim() : ''
  if (!tool) return { kind: 'invalid', raw, reason: '既没有 tool 也没有 done' }
  const args = obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)
    ? (obj.args as Record<string, unknown>)
    : {}
  const why = typeof obj.why === 'string' ? obj.why.trim() : ''
  return { kind: 'tool', tool, args, why }
}

/** 从一段可能带代码块/前后缀的文本里抠出第一个 JSON 对象 */
function extractJson(text: string): string | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fenced ? fenced[1] : text
  const start = body.indexOf('{')
  if (start < 0) return null
  // 从第一个 { 起做括号配对，字符串里的括号要跳过
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < body.length; i++) {
    const ch = body[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return body.slice(start, i + 1)
    }
  }
  return null
}

/** 一次工具调用的记录，用于日志与最终汇报 */
export interface AgentStep {
  round: number
  tool: string
  args: Record<string, unknown>
  why: string
  ok: boolean
  message: string
}

/** Agent 运行结果 */
export interface AgentRunResult {
  ok: boolean
  /** 给用户看的最终答复 */
  reply: string
  steps: AgentStep[]
  /** 是否因为到达轮数上限而停 */
  hitRoundLimit: boolean
  /** 整体失败时的原因 */
  error?: string
}

/** 系统提示词：告诉模型它现在是 Agent，能做什么、不能做什么 */
export function buildAgentSystemPrompt(): string {
  return [
    '你是 BiliMusic 的音乐助手，现在处于 Agent 模式：可以自己决定调用工具、连续多步完成任务。',
    '你**不能**访问用户的账号、备份、登录状态或任何本机文件；这些不在工具清单里，也不要向用户索要。',
    '工作方式：',
    '1. 先想清楚要达成什么，再挑一个工具；一次只调一个。',
    '2. 每次调用后根据结果决定下一步。结果不符合预期就换个思路，不要重复同一个失败调用。',
    '3. 完成后必须输出 {"done":true,"reply":"..."}，用一两句话告诉用户你做了什么、结果如何。',
    '4. 找不到合适的工具、或用户的请求超出能力范围时，直接 done 并说明原因，不要硬凑。',
    '5. 涉及删除、覆盖这类不可逆操作时，即使工具有风险标记，也要先在 reply 里说明再结束，不要自行执行。',
    '只输出 JSON 对象，不要输出任何其它文字。',
    '',
    renderAgentToolsForPrompt(),
  ].join('\n')
}

/** Agent 对话消息（与 AiChatMessage 同形，这里单独声明避免循环依赖） */
export interface AgentMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** 单轮执行器：把决策落成一次真实副作用 */
export type AgentToolRunner = (
  tool: string,
  args: Record<string, unknown>,
) => Promise<{ ok: boolean; message: string }>

/** 单轮对话函数（由调用方注入，便于测试时替换） */
export type AgentChatFn = (messages: AgentMessage[], purpose: string) => Promise<string>

export interface RunAgentOptions {
  /** 用户的要求 */
  request: string
  /** 调模型 */
  chat: AgentChatFn
  /** 执行工具 */
  runTool: AgentToolRunner
  /** 轮数上限，默认 AGENT_MAX_ROUNDS，不允许超过它 */
  maxRounds?: number
  /** 每轮的观察回调（UI 用来实时显示进度） */
  onStep?: (step: AgentStep) => void
}

/**
 * 跑一次 Agent 任务。
 *
 * 循环结构刻意保持扁平：一轮决策 → 执行 → 把结果喂回去 → 下一轮。
 * 任何一步失败都不终止整个任务（工具失败是常见情况，模型可以换条路），
 * 只有「模型连续给出无法解析的输出」才提前收尾——那说明它没在配合格式，
 * 再循环下去只是白烧 token。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const maxRounds = Math.min(options.maxRounds ?? AGENT_MAX_ROUNDS, AGENT_MAX_ROUNDS)
  const steps: AgentStep[] = []
  const messages: AgentMessage[] = [
    { role: 'system', content: buildAgentSystemPrompt() },
    { role: 'user', content: options.request },
  ]
  let invalidStreak = 0

  for (let round = 1; round <= maxRounds; round++) {
    let reply: string
    try {
      reply = await options.chat(messages, `Agent 第 ${round} 轮决策`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, reply: `调用模型失败：${msg}`, steps, hitRoundLimit: false, error: msg }
    }

    const decision = parseAgentDecision(reply)

    if (decision.kind === 'done') {
      return { ok: true, reply: decision.reply, steps, hitRoundLimit: false }
    }

    if (decision.kind === 'invalid') {
      invalidStreak += 1
      // 连续两次不按格式来，就不再问第三次
      if (invalidStreak >= 2) {
        return {
          ok: false,
          reply: `模型没有按约定格式返回（${decision.reason}），已停止。原始回复：${decision.raw.slice(0, 200)}`,
          steps,
          hitRoundLimit: false,
          error: decision.reason,
        }
      }
      messages.push({ role: 'assistant', content: reply })
      messages.push({
        role: 'user',
        content: '你的回复不符合约定格式。请只输出一个 JSON 对象：调工具用 {"tool":"...","args":{...}}，结束时用 {"done":true,"reply":"..."}。',
      })
      continue
    }

    invalidStreak = 0
    const toolDef = getAgentTool(decision.tool)
    if (!toolDef) {
      // 工具不在白名单：明确拒绝并把可用清单边界告诉它，避免它反复试同一个
      const message = `工具「${decision.tool}」不可用（不在 Agent 可用清单内，可能涉及账号、备份或设置）`
      const step: AgentStep = { round, tool: decision.tool, args: decision.args, why: decision.why, ok: false, message }
      steps.push(step)
      options.onStep?.(step)
      messages.push({ role: 'assistant', content: reply })
      messages.push({ role: 'user', content: `工具调用结果：失败 —— ${message}。请从工具清单里换一个，或直接结束并告诉用户。` })
      continue
    }

    let ok = false
    let message = ''
    try {
      // 内置工具（查受限能力文档）优先：它们不产生副作用，也不经过动作执行器
      const builtin = runGuideTool(decision.tool, decision.args)
      if (builtin) {
        ok = builtin.ok
        message = builtin.message
      } else {
        const r = await options.runTool(decision.tool, decision.args)
        ok = r.ok
        message = r.message
      }
    } catch (err) {
      ok = false
      message = err instanceof Error ? err.message : String(err)
    }
    const step: AgentStep = { round, tool: decision.tool, args: decision.args, why: decision.why, ok, message }
    steps.push(step)
    options.onStep?.(step)

    messages.push({ role: 'assistant', content: reply })
    messages.push({
      role: 'user',
      content: `工具调用结果：${ok ? '成功' : '失败'} —— ${message}`,
    })
  }

  // 到达轮数上限：把已完成的部分讲清楚，而不是静默停住
  const doneList = steps.filter((s) => s.ok).map((s) => `${s.tool}：${s.message}`)
  return {
    ok: steps.some((s) => s.ok),
    reply: doneList.length
      ? `已达 ${maxRounds} 轮上限，先停在这里。已完成：\n${doneList.join('\n')}`
      : `已达 ${maxRounds} 轮上限，但没有成功完成任何步骤。`,
    steps,
    hitRoundLimit: true,
  }
}

/** Agent 运行结果 → 日志用的工具调用轨迹 */
export function stepsToLogToolCalls(steps: AgentStep[]): { name: string; args?: string; result?: string }[] {
  return steps.map((s) => ({
    name: s.tool,
    args: JSON.stringify(s.args),
    result: s.ok ? s.message : `失败：${s.message}`,
  }))
}

/** 供 UI 展示的通道标签（Agent 在日志里单独一类） */
export const AGENT_LOG_CHANNEL: AiLogChannel = 'agent'
