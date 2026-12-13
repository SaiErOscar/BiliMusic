/**
 * v1.4.19-pre2：对话助手的多步会话纯逻辑。
 *
 * 从 AiChatAssistant.tsx 抽出——那文件原本 57KB / 1300 行，其中约 130 行
 * 是不碰 React 的纯函数（该问什么、参数齐没齐、该不该出确认卡）。
 * 它们本就为「可单测」而设计（原注释写着「可单测，不碰 React」），
 * 却和 970 行的组件挤在同一个文件里，改一行要先滚过八百行。
 *
 * 拆出来后：
 * - 组件只负责把结果画出来
 * - 这些函数可以被直接 import 断言，不用渲染整棵依赖 PlayerProvider 的树
 * - AiChatAssistant.tsx 继续 re-export，外部 import 路径不变（既有测试与调用方零改动）
 */
import { getAssistantAction } from '@/services/assistantActions'
import {
  CREATE_PLAYLIST_KEY,
  isPendingReady,
  mergeAnswer,
  nextPendingAction,
  type ActionContext,
  type PendingAction,
} from '@/services/assistantSession'
import type { AssistantPlayer, ExecuteResult } from '@/services/assistantExecutor'
import type { AssistantPlan } from '@/services/aiChatAssistant'

/** 一次动作推进的产物：要么继续问，要么去执行，要么直接说清楚做不到 */
export type ActionStep =
  | { kind: 'ask'; pending: PendingAction }
  | { kind: 'run'; actionId: string; params: Record<string, unknown> }
  | { kind: 'reject'; message: string }

/**
 * 从 plan 出发推进一次动作（多步会话的第一步）。
 *
 * - actionId 不认识 → reject（不静默，也不硬执行）
 * - 还缺参数       → ask（带着 choices 去问）
 * - 参数齐了       → run（交给执行器）
 */
export function startAssistantAction(
  plan: Pick<AssistantPlan, 'actionId' | 'params'>,
  context: ActionContext,
): ActionStep {
  const actionId = plan.actionId
  if (!actionId) return { kind: 'reject', message: '我没认出要执行哪个动作，换个说法试试？' }

  const action = getAssistantAction(actionId)
  if (!action) return { kind: 'reject', message: `我还不认识「${actionId}」这个动作。` }

  const params = plan.params ?? {}
  const pending = nextPendingAction(action, params, context)
  if (!pending) return { kind: 'run', actionId, params }

  return { kind: 'ask', pending }
}

/**
 * 把用户对上一个问题的回答推进一格（多步会话的后续轮）。
 *
 * 判定顺序很关键：
 * 1. 参数齐了 → run（isPendingReady 是唯一判据，不自己比 missing.length）
 * 2. 回答没被识别（question 被 mergeAnswer 加了「没听懂」前缀）→ unparsed，
 *    交给调用方决定是「继续问」还是「当新话题处理」
 * 3. 还缺别的参数 → ask，继续问下一个
 */
export function answerAssistantAction(
  pending: PendingAction,
  answer: string,
  context: ActionContext,
): ActionStep {
  const merged = mergeAnswer(pending, answer, context)
  if (isPendingReady(merged)) {
    return { kind: 'run', actionId: merged.actionId, params: merged.params }
  }
  return { kind: 'ask', pending: merged }
}

/** mergeAnswer 没听懂时会给 question 加这个前缀，用它判断「这轮没被接住」 */
const UNPARSED_PREFIX = '没听懂「'

/** 这一轮回答有没有被解析器接住（没接住才好判断「用户其实换了话题」） */
export function isUnparsedAnswer(pending: PendingAction): boolean {
  return pending.question.startsWith(UNPARSED_PREFIX)
}

/**
 * 用户是否在明确表达「中止当前这件事」。
 *
 * 为什么要单独判：assistantSession 的 FALSE_WORDS 含「取消」「不用」这类词，
 * 那是为 boolean 型参数准备的（「要不要打开歌词？」答「不用」= false）。
 * 但在多步等待中，用户说「取消」的本意往往是**中止整个动作**，不是回答 false。
 * 两者混在一起会出现「想中止，结果把设置改成了关闭」。
 *
 * 只认完整短句，不做子串匹配——「取消收藏」这种是正常指令，不该被当成中止。
 */
const CANCEL_WORDS = new Set(['取消', '算了', '不用了', '不做了', '放弃', '停止', '取消吧', '别弄了'])

export function isCancelWord(text: string): boolean {
  const t = (text || '').trim().replace(/[。！!，,、\s]+$/g, '')
  return CANCEL_WORDS.has(t)
}

/**
 * 新建歌单的预告文案：让用户先看到「将新建歌单「夜跑」」，
 * 而不是执行完才发现多了一个歌单。
 */
export function describeCreatePlaylist(params: Record<string, unknown>): string | null {
  if (params[CREATE_PLAYLIST_KEY] !== true) return null
  const name = params.playlist
  if (typeof name !== 'string' || !name.trim()) return null
  return `将新建歌单「${name.trim()}」`
}

/** 选项下标标注：「1. 夜跑」——用户既可以点，也可以说「第一个」 */
export function describeChoice(index: number, label: string): string {
  return `${index + 1}. ${label}`
}

/**
 * 组装执行器上下文。
 *
 * 两个坑在这里一次性处理掉（执行器文档里点名的）：
 * 1. setProgress 在 usePlayerProgress() 里，不在 usePlayer() 里，
 *    必须显式并进去，否则「跳转进度」会提示不支持；
 * 2. playbackRate 是只读字段，setter 叫 setPlaybackRate——这里不覆盖任何字段，
 *    只做「补一个 setProgress」，player 其余成员原样透传。
 */
export function buildExecuteContext(
  player: AssistantPlayer,
  progress: { setProgress: (p: number) => void },
  playlists: { id: string; name: string }[],
  currentTrack?: { title: string; artist: string; bvid?: string } | null,
): { player: AssistantPlayer; playlists: { id: string; name: string }[]; currentTrack: { title: string; artist: string; bvid?: string } | null } {
  return {
    player: { ...player, setProgress: progress.setProgress },
    playlists,
    currentTrack: currentTrack ?? null,
  }
}

/** 执行结果 → 回合文案：失败也要说清楚原因，不吞掉 */
export function describeExecuteResult(result: ExecuteResult): { text: string; notice?: string } {
  if (result.ok) return { text: result.message }
  return { text: result.message || '这个动作没做成。', notice: result.error }
}
