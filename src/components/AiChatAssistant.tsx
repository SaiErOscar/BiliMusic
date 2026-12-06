/**
 * v1.4.14-pre5 对话式音乐助手 · 对话 UI。
 *
 * 职责分工：意图解析在 services/aiChatAssistant（它只「听懂」，不执行），
 * 本组件负责「听懂之后干什么」——按 intent 分发到既有的推荐 / 歌单 / 搜索 /
 * 曲目解析 / 播放控制能力，不重造任何一条下游链路。
 *
 * 设计取舍：
 * - **不打断播放**：除 control 分支与用户主动点曲目外，全程不碰 player。
 *   请求期间播放继续，用户不会因为「问了一句话」而被打断。
 * - **用序号作废在途请求**（seqRef，与 NowPlaying 的 insightSeqRef 同一范式）：
 *   用户连续追问时，晚到的旧结果不许回写，否则会串到新问题下面。
 * - **没听懂就说没听懂**：unknown 或 confidence < 0.5 一律给可点击的意图候选，
 *   不静默失败、不硬猜——猜错会真的去放歌或建歌单，代价比多问一句高。
 * - **未配置 AI 不报错**：入口照常可见，点了给「去设置」的指引，
 *   而不是发一个注定失败的请求再弹红字。
 *
 * ## v1.4.14-pre8（用户第 4 项）：从「页面顶部常驻」改成「抽屉里打开」
 *
 * 用户原话：把「和助手说句话」做成「为你推荐」旁的按钮，需要时在抽屉中打开，
 * 避免占用启动后「为你推荐」的推荐位、占据焦点，应将焦点还给推荐。
 *
 * 于是本组件拆成两层：
 * - AiChatAssistant：对话本体（输入框 + 对话流），只管「说一句话之后干什么」，
 *   六种意图分支、缓存、取消逻辑一行没动，只把最外层容器从 section 换成 div，
 *   因为抽屉外壳已经提供了 section 语义。
 * - AiChatSheet：入口按钮 + 抽屉外壳（复用 ai-sheet__* 范式）。
 *   关闭时对话本体**不挂载**：既不占页面顶部，也不在初始加载时抢焦点。
 *
 * 关掉再打开会丢对话记录，这是刻意的——抽屉是「需要时才叫出来」的临时面板，
 * 保留跨次会话的历史会让「打开抽屉」变成「翻旧账」。
 *
 * ## v1.4.14-pre9（用户第 5 项）：从「单轮意图分发」升级成「多步会话 + 动作执行」
 *
 * 用户原话：说「添加至歌单」→ 助手反问「你想添加到哪个歌单？」并给选项 →
 * 用户自然语言回答 → 执行 → 回报结果。
 *
 * 三块基座已经就绪，本组件只做「串起来」这件事：
 * - services/assistantActions   有哪些动作（56 个，声明式）
 * - services/assistantSession   还缺什么参数、该问什么（纯函数）
 * - services/assistantExecutor  真正产生副作用（风险分级也在那里落地）
 *
 * 设计取舍：
 * - **多步状态留在 UI 层**（useState 存 pending），服务层保持无状态纯函数。
 *   这样「随时取消 / 随时换话题」只是一次 setState，不用回服务层改状态机。
 * - **选项可点也可说**：choices 渲染成按钮，但按钮只是把 label 当成一句话提交，
 *   和用户手打走同一条解析路径——两条路径不会各自漂移。
 * - **确认走应用内卡片**：既不用浏览器原生确认框，也不走系统对话框，
 *   与项目统一的抽屉内确认一致；执行器返回 needsConfirm 时才出卡片。
 * - **没听懂就当新话题**：等待回答期间用户说了句不相干的话，不该被死死按在
 *   上一个问题里——解析不出就丢掉 pending，回到正常的意图分发。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ImageIcon, Loader2, MessageCircle, Send, Sparkles, Trash2 } from 'lucide-react'
import { usePlayer, usePlayerProgress } from '@/contexts/PlayerContext'
import { getAiConfig, isAiSupported } from '@/services/ai'
import { getAssistantAction } from '@/services/assistantActions'
import {
  CREATE_PLAYLIST_KEY,
  isPendingReady,
  mergeAnswer,
  nextPendingAction,
  type ActionContext,
  type PendingAction,
} from '@/services/assistantSession'
import {
  executeAssistantAction,
  type AssistantPlayer,
  type ExecuteResult,
} from '@/services/assistantExecutor'
import { loadPlaylists } from '@/utils/storage'
import { useAgentRunner } from '@/hooks/useAgentRunner'
import { checkVisionCapability, MAX_IMAGE_COUNT, validateImages, type ImageAttachment } from '@/services/aiVision'
import {
  planAssistantRequest,
  renderPlanHint,
  UNKNOWN_REPLY,
  type AssistantIntent,
  type AssistantPlan,
} from '@/services/aiChatAssistant'
import { generateRecommendation, timeContext } from '@/services/aiRecommend'
import { generateAiPlaylist, saveAiPlaylist, type AiPlaylistResult } from '@/services/aiPlaylist'
import { generateTrackInsight, isAiConfigured, type TrackInsight } from '@/services/aiTrackInsight'
import { searchVideo, type SearchItem } from '@/services/api'
import { cleanTrackTitle } from '@/services/titleClean'
import { useAppSettings } from '@/hooks/useAppSettings'
import { platform } from '@/platform'
import type { AiSettings, Track } from '@/types'

/** 可执行意图（unknown 不在候选里：它不是一个「动作」） */
type ActionableIntent = Exclude<AssistantIntent, 'unknown'>

const INTENT_LABELS: Record<ActionableIntent, string> = {
  recommend: '推荐几首',
  playlist: '做个歌单',
  search: '搜 B 站',
  explain: '解释这首歌',
  control: '播放控制',
  /*
   * v1.4.14-pre9：引擎新增 'action' 意图，表示「识别到注册表里的具体动作」
   * （加歌单、收藏、下载、改设置、导出 MV 等 56 个动作）。
   * 这里先补上类型与标签，具体执行分支由 UI 多步会话改造接入。
   */
  action: '执行动作',
}

const INTENT_ORDER: ActionableIntent[] = ['recommend', 'playlist', 'search', 'explain', 'control', 'action']

/** 意图候选之外，给「播放控制」二次展开的四个动作 */
const CONTROL_ACTIONS: { action: 'play' | 'pause' | 'next' | 'prev'; label: string }[] = [
  { action: 'play', label: '播放' },
  { action: 'pause', label: '暂停' },
  { action: 'next', label: '下一首' },
  { action: 'prev', label: '上一首' },
]

/** 输入框下方的示例句：让「能说什么」一眼可见，而不是让用户猜 */
const QUICK_PROMPTS = ['来点适合跑步的', '做个写作业听的歌单', '下一首']

/** 置信度低于此值就不执行，改为请用户改选（与服务层注释的口径一致） */
const CONFIDENCE_FLOOR = 0.5

type TurnStatus = 'understanding' | 'working' | 'done'

/** 助手回合的附加产物：决定气泡下面渲染什么 */
type Payload =
  | { kind: 'recommend'; tracks: Track[]; reasons: Record<string, string> }
  | { kind: 'playlist'; result: AiPlaylistResult; saved: boolean }
  | { kind: 'search'; items: SearchItem[] }
  | { kind: 'explain'; insight: TrackInsight }
  | { kind: 'candidates'; actions: boolean }
  /* v1.4.14-pre9：多步会话的两种新产物——反问的选项、危险动作的确认卡片 */
  | { kind: 'ask'; pending: PendingAction }
  | { kind: 'confirm'; actionId: string; params: Record<string, unknown>; notice?: string }

interface Turn {
  id: number
  role: 'user' | 'assistant'
  text: string
  status?: TurnStatus
  payload?: Payload
  /** 失败原因或补充说明，与正文分开渲染（不混进对话语气里） */
  notice?: string
  /** 未配置 AI：额外给一个「去设置」按钮 */
  needConfig?: boolean
}

/** B 站搜索结果 → Track；时长解析与 Search 页同口径 */
function parseDuration(d: string): number {
  if (!d) return 0
  const parts = d.split(':').map(Number)
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

function searchItemToTrack(item: SearchItem): Track {
  return {
    id: item.bvid,
    title: item.title,
    artist: item.author,
    coverUrl: item.pic,
    duration: parseDuration(item.duration),
    videoUrl: `https://www.bilibili.com/video/${item.bvid}`,
    bvid: item.bvid,
    playCount: item.play,
    isLiked: false,
  }
}

/* ============================================================
 * v1.4.14-pre9 · 多步会话的纯逻辑（可单测，不碰 React）
 *
 * 把「这一轮该问什么 / 参数齐了没 / 该不该出确认卡片」从组件里拆出来，
 * 组件只负责把结果画出来。这样状态流转可以被直接断言，
 * 不用渲染整棵依赖 PlayerProvider 的组件树。
 * ============================================================ */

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

/**
 * 对话本体：输入框 + 对话流 + 六种意图分支。
 *
 * 不对外导出——入口与外壳由下面的 AiChatAssistant 负责，
 * 这样「什么时候显示对话」和「说一句话之后干什么」互不纠缠。
 */
function AiChatBody() {
  const player = usePlayer()
  /*
   * v1.4.14-pre9：进度控制不在 usePlayer() 里，而在 usePlayerProgress()。
   * 两个 hook 都要拿，组装执行器上下文时把 setProgress 并进 player，
   * 否则「跳转进度」动作会提示不支持（执行器注释里点名了这个坑）。
   */
  const progress = usePlayerProgress()
  const navigate = useNavigate()
  const { settings } = useAppSettings()

  /**
   * 当前模型能否接收图片。
   *
   * 判定依据是 AI 配置里的模型名（不是 AppSettings），
   * 且必须在发送前就确定——不支持时直接禁用入口并说明理由。
   */
  const [vision, setVision] = useState(() => checkVisionCapability('', undefined))
  useEffect(() => {
    let cancelled = false
    void getAiConfig().then((cfg) => {
      if (!cancelled) setVision(checkVisionCapability(cfg.model, cfg.source))
    }).catch(() => { /* 读不到就按不支持处理 */ })
    return () => { cancelled = true }
  }, [settings.aiAgentMode])

  const [input, setInput] = useState('')
  /**
   * v1.4.17：Agent 模式待发送的图片。
   *
   * 只有在「Agent 模式开启」且「当前模型支持视觉」时才允许添加——
   * 不支持就禁用入口并把理由显示出来，避免图片被静默忽略。
   */
  const [pendingImages, setPendingImages] = useState<ImageAttachment[]>([])
  const [imageError, setImageError] = useState('')
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [turns, setTurns] = useState<Turn[]>([])
  const [pending, setPending] = useState(false)
  /**
   * 多步会话的当前待办动作。null = 不在追问状态。
   * 刻意放 UI 层：随时可以取消 / 换话题，服务层保持无状态纯函数。
   */
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null)
  /** 回合 id 自增；同时用来做 React key */
  const turnIdRef = useRef(0)
  /** 请求序号：新请求 / 取消都会自增，晚到的旧结果据此丢弃 */
  const seqRef = useRef(0)
  const logRef = useRef<HTMLDivElement | null>(null)

  // 新内容进来时滚到底部，用户不必手动往下拉
  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [turns])

  const updateTurn = useCallback((id: number, patch: Partial<Turn>) => {
    setTurns((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)))
  }, [])

  /** 读 AI 配置；环境不支持或读取失败一律返回 null，由调用方给指引 */
  const loadConfig = useCallback(async (): Promise<AiSettings | null> => {
    if (!isAiSupported()) return null
    try {
      return await getAiConfig()
    } catch {
      return null
    }
  }, [])

  /** 读歌单列表：执行器与追问都要它，读失败就当没有（不阻断动作） */
  const readPlaylists = useCallback((): { id: string; name: string }[] => {
    try {
      return loadPlaylists().map((p) => ({ id: p.id, name: p.name }))
    } catch {
      return []
    }
  }, [])

  /**
   * 真正调用执行器。
   *
   * 上下文在这里组装：player 补上 setProgress（来自 usePlayerProgress），
   * 其余成员原样透传——特别是 setPlaybackRate，绝不覆盖成 playbackRate。
   */
  /*
   * v1.4.17 Agent 运行器。
   *
   * **必须放在 readPlaylists 声明之后**：此前它被写在组件开头，
   * 回调里引用 readPlaylists 会在首帧触发 TDZ
   * （ReferenceError: Cannot access 'L' before initialization），
   * 导致一打开「和助手说句话」就崩，与是否开启 Agent 模式无关。
   */
  const agentContext = useMemo(
    () => buildExecuteContext(
      player,
      progress,
      readPlaylists(),
      player.currentTrack
        ? { title: player.currentTrack.title, artist: player.currentTrack.artist, bvid: player.currentTrack.bvid }
        : null,
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [player, progress, readPlaylists],
  )
  const { state: agentState, run: agentRun } = useAgentRunner(agentContext)

  const runAction = useCallback(
    async (actionId: string, params: Record<string, unknown>, seq: number, turnId: number, confirmed = false) => {
      const playlists = readPlaylists()
      const track = player.currentTrack
      const ctx = buildExecuteContext(
        player,
        progress,
        playlists,
        track ? { title: track.title, artist: track.artist, bvid: track.bvid } : null,
      )

      updateTurn(turnId, { status: 'working', text: '正在执行…' })
      const result = await executeAssistantAction(actionId, params, ctx, confirmed ? { confirmed: true } : undefined)
      if (seq !== seqRef.current) return

      /*
       * 危险动作：执行器在 confirmed !== true 时只回话、不产生任何副作用。
       * 这里把确认卡片挂上去，用户点「确认」才带 confirmed 再调一次。
       */
      if (result.needsConfirm) {
        setPendingAction(null)
        updateTurn(turnId, {
          status: 'done',
          text: result.message,
          payload: { kind: 'confirm', actionId, params },
        })
        return
      }

      setPendingAction(null)
      const { text, notice } = describeExecuteResult(result)
      updateTurn(turnId, { status: 'done', text, notice })
    },
    [player, progress, readPlaylists, updateTurn],
  )

  /**
   * 按一个 ActionStep 推进：要么继续问，要么去执行。
   * startAssistantAction / answerAssistantAction 的产物都从这里落地。
   */
  const applyActionStep = useCallback(
    (step: ActionStep, seq: number, turnId: number) => {
      if (step.kind === 'reject') {
        setPendingAction(null)
        updateTurn(turnId, { status: 'done', text: step.message })
        return
      }
      if (step.kind === 'ask') {
        setPendingAction(step.pending)
        /*
         * 新建歌单要先说清楚「将新建」，否则用户执行完才发现多了一个歌单。
         * 预告拼在问题后面，信息不藏在第二次点击里。
         */
        const createHint = describeCreatePlaylist(step.pending.params)
        updateTurn(turnId, {
          status: 'done',
          text: createHint ? `${step.pending.question}（${createHint}）` : step.pending.question,
          payload: { kind: 'ask', pending: step.pending },
        })
        return
      }
      setPendingAction(null)
      void runAction(step.actionId, step.params, seq, turnId)
    },
    [runAction, updateTurn],
  )

  /**
   * 按意图执行。
   *
   * seq 由调用方持有：每个 await 之后都要重新比对，否则一次慢响应
   * 就会把结果写到用户已经翻篇的回合里。
   */
  const runPlan = useCallback(
    async (plan: AssistantPlan, seq: number, turnId: number, config: AiSettings) => {
      const hint = renderPlanHint(plan)
      const text = plan.reply || UNKNOWN_REPLY

      switch (plan.intent) {
        case 'recommend': {
          updateTurn(turnId, { status: 'working', text: '正在挑歌…' })
          try {
            const rec = await generateRecommendation({ settings: config, limit: 5 })
            if (seq !== seqRef.current) return
            updateTurn(turnId, {
              status: 'done',
              text: [text, hint].filter(Boolean).join(' '),
              payload: { kind: 'recommend', tracks: rec.tracks, reasons: rec.reasons },
            })
          } catch (err) {
            if (seq !== seqRef.current) return
            updateTurn(turnId, { status: 'done', text: '没能挑出歌来。', notice: err instanceof Error ? err.message : String(err) })
          }
          return
        }

        case 'playlist': {
          updateTurn(turnId, { status: 'working', text: '正在攒歌单…' })
          try {
            /*
             * 这里能把用户的偏好真正传下去：generateAiPlaylist 的第二个参数就是
             * 自然语言描述，renderPlanHint 产出的正是「用户的额外要求」那一段。
             */
            const result = await generateAiPlaylist(config, hint || plan.mood || plan.subject || text)
            if (seq !== seqRef.current) return
            updateTurn(turnId, {
              status: 'done',
              text: [text, hint].filter(Boolean).join(' '),
              payload: { kind: 'playlist', result, saved: false },
            })
          } catch (err) {
            if (seq !== seqRef.current) return
            updateTurn(turnId, { status: 'done', text: '歌单没攒成。', notice: err instanceof Error ? err.message : String(err) })
          }
          return
        }

        case 'search': {
          const query = (plan.query || '').trim()
          if (!query) {
            updateTurn(turnId, { status: 'done', text: '没听出要搜什么，说个关键词我再去 B 站找。' })
            return
          }
          updateTurn(turnId, { status: 'working', text: `正在 B 站搜「${query}」…` })
          try {
            const data = await searchVideo(query, 1)
            if (seq !== seqRef.current) return
            if (!data.items.length) {
              updateTurn(turnId, { status: 'done', text: `B 站没搜到「${query}」，换个关键词试试。` })
              return
            }
            updateTurn(turnId, {
              status: 'done',
              text: `在 B 站找到 ${data.items.length} 个结果。`,
              payload: { kind: 'search', items: data.items.slice(0, 8) },
            })
          } catch (err) {
            if (seq !== seqRef.current) return
            updateTurn(turnId, { status: 'done', text: '搜索没成功。', notice: err instanceof Error ? err.message : String(err) })
          }
          return
        }

        case 'explain': {
          const track = player.currentTrack
          if (!track) {
            updateTurn(turnId, {
              status: 'done',
              text: plan.subject ? `想让我说说《${plan.subject}》的话，先把它放起来。` : '现在没有在放的歌，先挑一首，我再讲讲它。',
            })
            return
          }
          updateTurn(turnId, { status: 'working', text: '正在听这首歌…' })
          try {
            /*
             * 标题清洗放在 UI 侧（与 NowPlaying 的 runInsight 同一理由）：
             * cleanTrackTitle 要的是 AppSettings（含 titleCleanMode），
             * 而 generateTrackInsight 要的是 AiSettings，两者不是同一份配置。
             */
            let cleanedTitle = track.title
            try {
              const cleaned = await cleanTrackTitle(track.title, { settings })
              if (cleaned?.title) cleanedTitle = cleaned.title
            } catch {
              /* 清洗是增强，失败就用原标题继续 */
            }
            if (seq !== seqRef.current) return
            const insight = await generateTrackInsight({
              settings: config,
              track: { id: track.id, title: cleanedTitle, artist: track.artist },
            })
            if (seq !== seqRef.current) return
            updateTurn(turnId, {
              status: 'done',
              text: text || `说说《${cleanedTitle}》。`,
              payload: { kind: 'explain', insight },
            })
          } catch (err) {
            if (seq !== seqRef.current) return
            updateTurn(turnId, { status: 'done', text: '这首歌我没能解析出来。', notice: err instanceof Error ? err.message : String(err) })
          }
          return
        }

        case 'control': {
          if (!player.currentTrack) {
            updateTurn(turnId, { status: 'done', text: '现在没有在播放，先挑一首歌吧。' })
            return
          }
          const action = plan.action
          if (!action) {
            updateTurn(turnId, { status: 'done', text: '要我做什么？', payload: { kind: 'candidates', actions: true } })
            return
          }
          applyControl(action)
          updateTurn(turnId, { status: 'done', text: text || controlDoneText(action) })
          return
        }

        /*
         * v1.4.14-pre9：识别到注册表里的具体动作。
         * 参数齐了就直接执行，缺参数就反问并进入等待回答状态——
         * 两条路都交给纯函数判定，组件不自己算缺什么。
         */
        case 'action': {
          const step = startAssistantAction(plan, { playlists: readPlaylists() })
          applyActionStep(step, seq, turnId)
          return
        }

        default: {
          // 服务层已保证 unknown 走不到这里；兜底仍给改选引导，不静默
          updateTurn(turnId, { status: 'done', text: UNKNOWN_REPLY, payload: { kind: 'candidates', actions: false } })
        }
      }

      function applyControl(action: 'play' | 'pause' | 'next' | 'prev') {
        /*
         * play / pause 都用 togglePlay，但先按当前状态判一次：
         * 用户说「播放」时如果已经在播，再 toggle 就成了暂停——那不是他要的。
         */
        if (action === 'play') {
          if (!player.isPlaying) player.togglePlay()
        } else if (action === 'pause') {
          if (player.isPlaying) player.togglePlay()
        } else if (action === 'next') {
          player.next()
        } else {
          player.prev()
        }
      }

      function controlDoneText(action: 'play' | 'pause' | 'next' | 'prev'): string {
        if (action === 'play') return '开始播放。'
        if (action === 'pause') return '已暂停。'
        if (action === 'next') return '切到下一首。'
        return '回到上一首。'
      }
    },
    [player, settings, updateTurn, readPlaylists, applyActionStep],
  )

  /** 提交一句话：先「正在理解…」，再按意图分发 */
  /** 选图：校验类型/大小/数量，任一不过就把理由说清楚，不静默丢弃 */
  const pickImages = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return
    if (!vision.supported) {
      setImageError(vision.reason)
      return
    }
    const next: ImageAttachment[] = []
    for (const file of Array.from(files)) {
      if (!file.type.startsWith('image/')) {
        setImageError(`「${file.name}」不是图片文件`)
        return
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || ''))
        reader.onerror = () => reject(new Error('读取失败'))
        reader.readAsDataURL(file)
      }).catch(() => '')
      if (!dataUrl) { setImageError(`「${file.name}」读取失败`); return }
      next.push({ dataUrl, name: file.name, size: file.size })
    }
    const merged = [...pendingImages, ...next]
    if (merged.length > MAX_IMAGE_COUNT) {
      setImageError(`一次最多发送 ${MAX_IMAGE_COUNT} 张图片`)
      return
    }
    const errs = validateImages(merged)
    if (errs.length) { setImageError(errs[0]); return }
    setImageError('')
    setPendingImages(merged)
  }, [pendingImages, vision])

  const submit = useCallback(
    async (raw: string) => {
      const text = raw.trim()
      if (!text) return
      setInput('')

      const seq = ++seqRef.current
      const userTurnId = ++turnIdRef.current
      const replyTurnId = ++turnIdRef.current
      setTurns((prev) => [
        ...prev,
        { id: userTurnId, role: 'user', text },
        { id: replyTurnId, role: 'assistant', text: '正在理解…', status: 'understanding' },
      ])
      setPending(true)

      /*
       * v1.4.14-pre9：处于「等待回答」状态时，这一句先当作上一个问题的答案。
       * 纯本地合并（mergeAnswer 是纯函数），不发请求——用户说「第二个」
       * 不该先等一个模型往返。没接住就按 spec 继续问，同时「取消」按钮一直在。
       */
      const waiting = pendingAction
      if (waiting) {
        setPending(false)
        /*
         * v1.4.14-pre9 验收修正：等待回答时用户说「取消/算了/不用了」必须中止。
         *
         * 不能把它当答案交给 mergeAnswer——assistantSession 的 FALSE_WORDS 含「取消」，
         * 对 boolean 型参数（如「打开歌词显示」）会被解析成 false 并真的把设置关掉。
         * 用户想中止，结果改了设置，这是真实的误操作路径。
         */
        if (isCancelWord(text)) {
          updateTurn(replyTurnId, { status: 'done', text: '好，这件事先不做了。' })
          return
        }
        applyActionStep(answerAssistantAction(waiting, text, { playlists: readPlaylists() }), seq, replyTurnId)
        return
      }

      const config = await loadConfig()
      if (seq !== seqRef.current) return
      if (!config || !isAiConfigured(config)) {
        // 未配置：给指引而不是报错，入口保持可用
        setPending(false)
        updateTurn(replyTurnId, {
          status: 'done',
          text: '还没有配置 AI，我暂时听不懂你说的话。',
          notice: isAiSupported()
            ? '到「设置 → AI 助手」填入地址、模型与密钥后就能用了。'
            : 'AI 需要桌面端主进程支持，当前环境未加载桌面桥。',
          needConfig: true,
        })
        return
      }

      /*
       * v1.4.17：Agent 模式。
       *
       * 开启时不再走「解析意图 → 分发」这条单轮路径，而是交给 Agent 循环：
       * 模型自己决定调哪个工具、连续多轮，直到它说 done。
       * 关闭时行为与 v1.4.16 完全一致（下面的意图分发原样保留）。
       */
      if (settings.aiAgentMode) {
        updateTurn(replyTurnId, { status: 'working', text: '正在自己想办法…' })
        const res = await agentRun(text, pendingImages)
        if (seq !== seqRef.current) return
        setPending(false)
        setPendingImages([])
        setImageError('')
        const stepText = res.steps.length
          ? res.steps.map((st) => (st.ok ? '✓ ' : '✗ ') + st.tool).join('　')
          : ''
        updateTurn(replyTurnId, {
          status: 'done',
          text: res.reply || '这次没做成什么。',
          notice: stepText || undefined,
        })
        return
      }

      let plan: AssistantPlan
      try {
        plan = await planAssistantRequest(
          {
            text,
            currentTrack: player.currentTrack
              ? { title: player.currentTrack.title, artist: player.currentTrack.artist }
              : null,
            timeLabel: timeContext().label,
          },
          config,
        )
      } finally {
        if (seq === seqRef.current) setPending(false)
      }
      if (seq !== seqRef.current) return

      const unsure = plan.intent === 'unknown' || plan.confidence < CONFIDENCE_FLOOR
      if (unsure) {
        /*
         * 不静默失败也不硬猜：把「我猜你想干嘛」说出来，并给可点的候选。
         * unknown 直接用服务层的统一措辞，避免两处文案漂移。
         */
        const guess = plan.intent === 'unknown' ? '' : INTENT_LABELS[plan.intent]
        updateTurn(replyTurnId, {
          status: 'done',
          text: guess
            ? `没太听懂。我猜你想「${guess}」，点一下确认，或者直接说个场景。`
            : plan.reply || UNKNOWN_REPLY,
          payload: { kind: 'candidates', actions: false },
        })
        return
      }

      await runPlan(plan, seq, replyTurnId, config)
    },
    [applyActionStep, loadConfig, pendingAction, player.currentTrack, readPlaylists, runPlan, updateTurn],
  )

  /** 用户改选意图：跳过模型，直接按所选意图执行（confidence 视为确定） */
  const pickIntent = useCallback(
    (turnId: number, intent: ActionableIntent) => {
      const seq = ++seqRef.current
      if (intent === 'control') {
        updateTurn(turnId, { status: 'done', text: '要我做什么？', payload: { kind: 'candidates', actions: true } })
        return
      }
      const plan: AssistantPlan = { intent, reply: '', confidence: 1 }
      setPending(true)
      void (async () => {
        const config = await loadConfig()
        if (seq !== seqRef.current) return
        if (!config || !isAiConfigured(config)) {
          setPending(false)
          updateTurn(turnId, { status: 'done', text: '还没有配置 AI。', needConfig: true })
          return
        }
        updateTurn(turnId, { status: 'working', text: '好，这就去…' })
        try {
          await runPlan(plan, seq, turnId, config)
        } finally {
          if (seq === seqRef.current) setPending(false)
        }
      })()
    },
    [loadConfig, runPlan, updateTurn],
  )

  /** 候选里的四个播放动作：直接执行，不再问模型 */
  const runControl = useCallback(
    (turnId: number, action: 'play' | 'pause' | 'next' | 'prev') => {
      seqRef.current += 1
      if (!player.currentTrack) {
        updateTurn(turnId, { status: 'done', text: '现在没有在播放，先挑一首歌吧。', payload: undefined })
        return
      }
      if (action === 'play') {
        if (!player.isPlaying) player.togglePlay()
      } else if (action === 'pause') {
        if (player.isPlaying) player.togglePlay()
      } else if (action === 'next') {
        player.next()
      } else {
        player.prev()
      }
      const done = action === 'play' ? '开始播放。' : action === 'pause' ? '已暂停。' : action === 'next' ? '切到下一首。' : '回到上一首。'
      updateTurn(turnId, { status: 'done', text: done, payload: undefined })
    },
    [player, updateTurn],
  )

  /** 保存生成的歌单：先确认（原生对话框），没有该能力就直接存 */
  const savePlaylist = useCallback(
    async (turnId: number, result: AiPlaylistResult) => {
      const ask = platform.nativeDialog?.confirm
      if (ask) {
        const ok = await ask({
          message: '保存这个歌单？',
          detail: `「${result.name}」共 ${result.tracks.length} 首，会加入你的歌单列表。`,
        })
        if (!ok) return
      }
      try {
        saveAiPlaylist(result)
        updateTurn(turnId, { payload: { kind: 'playlist', result, saved: true }, notice: '' })
      } catch (err) {
        updateTurn(turnId, { notice: err instanceof Error ? err.message : String(err) })
      }
    },
    [updateTurn],
  )

  /**
   * 确认卡片上的两个按钮。
   *
   * 确认 = 带 confirmed 再调一次执行器（危险动作只在那一刻才真正动手）；
   * 取消 = 什么都不做，只把卡片收起并说清楚「没执行」。
   */
  const resolveConfirm = useCallback(
    (turnId: number, actionId: string, params: Record<string, unknown>, accepted: boolean) => {
      if (!accepted) {
        updateTurn(turnId, { status: 'done', text: '好，这次不动。', payload: undefined })
        return
      }
      const seq = ++seqRef.current
      setPending(true)
      void (async () => {
        try {
          await runAction(actionId, params, seq, turnId, true)
        } finally {
          if (seq === seqRef.current) setPending(false)
        }
      })()
    },
    [runAction, updateTurn],
  )

  /** 取消在途请求：自增序号即可作废，晚到的结果不会回写 */
  const cancel = useCallback(() => {
    seqRef.current += 1
    setPending(false)
    /* 取消也要丢掉待办动作，否则下一次输入会被当成上一个问题的答案 */
    setPendingAction(null)
    setTurns((prev) =>
      prev.map((t) =>
        t.status === 'understanding' || t.status === 'working'
          ? { ...t, status: 'done' as TurnStatus, text: '已取消。', payload: undefined }
          : t,
      ),
    )
  }, [])

  const clearLog = useCallback(() => {
    seqRef.current += 1
    setPending(false)
    setPendingAction(null)
    setTurns([])
  }, [])

  return (
    <div className="ai-chat ai-chat--body">
      {/*
        标题由抽屉头承担（ai-sheet__head），这里只留「清空」——
        同一个标题出现两次会让抽屉显得像两层嵌套的弹窗。
      */}
      <div className="ai-chat__head">
        <p className="ai-chat__sub">
          用一句人话说你想听什么、想干什么，助手会去调对应的功能。
        </p>
        {turns.length > 0 && (
          <button type="button" className="ai-chat__ghost" onClick={clearLog} aria-label="清空对话记录">
            <Trash2 size={14} aria-hidden="true" />
            清空
          </button>
        )}
      </div>

      <form
        className="ai-chat__form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit(input)
        }}
      >
        <input
          className="ai-chat__input"
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={pendingAction ? '回答上面的问题，比如「第二个」' : '比如：来点适合跑步的'}
          aria-label="用一句话告诉助手你想听什么"
          maxLength={200}
        />
        {/* v1.4.17 图片输入：只在 Agent 模式开启且模型支持视觉时出现 */}
        {settings.aiAgentMode && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => { void pickImages(e.target.files) }}
            />
            <button
              type="button"
              className="ai-chat__ghost"
              disabled={!vision.supported}
              title={vision.supported ? '添加图片' : vision.reason}
              aria-label={vision.supported ? '添加图片' : '不能添加图片：' + vision.reason}
              onClick={() => {
                if (!vision.supported) { setImageError(vision.reason); return }
                fileInputRef.current?.click()
              }}
            >
              <ImageIcon size={14} aria-hidden="true" />
              图片
            </button>
          </>
        )}
        <button type="submit" className="ai-chat__send" disabled={!input.trim() && pendingImages.length === 0} aria-label="发送这句话">
          <Send size={16} aria-hidden="true" />
          发送
        </button>
        {/*
          v1.4.14-pre9 验收修正：等待回答时也要显示取消。
          此前 pending 在进入等待态时已被置 false，取消按钮消失，用户只能清空整个对话。
          取消动作统一走 cancel()：它在 pendingAction 存在时清掉待办动作，否则作废在途请求。
        */}
        {(pending || pendingAction) && (
          <button type="button" className="ai-chat__ghost" onClick={cancel} aria-label="取消这次请求">
            取消
          </button>
        )}
      </form>

      {(pendingImages.length > 0 || imageError) && (
        <div className="ai-chat__images">
          {pendingImages.map((img, i) => (
            <span key={i} className="ai-chat__image">
              <img src={img.dataUrl} alt={img.name} />
              <button
                type="button"
                aria-label={'移除 ' + img.name}
                onClick={() => setPendingImages((prev) => prev.filter((_, idx) => idx !== i))}
              >×</button>
            </span>
          ))}
          {imageError && <span className="ai-chat__image-error">{imageError}</span>}
        </div>
      )}

      {settings.aiAgentMode && agentState.steps.length > 0 && (
        <div className="ai-chat__agent">
          <span className="ai-chat__agent-title">Agent 步骤</span>
          <ul>
            {agentState.steps.map((st, i) => (
              <li key={i} className={st.ok ? 'ok' : 'fail'}>
                <span className="ai-chat__agent-tool">{st.tool}</span>
                <span className="ai-chat__agent-msg">{st.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {turns.length === 0 && (
        <div className="ai-chat__quick">
          {QUICK_PROMPTS.map((p) => (
            <button key={p} type="button" className="ai-chat__chip" onClick={() => void submit(p)}>
              {p}
            </button>
          ))}
        </div>
      )}

      <div className="ai-chat__log" ref={logRef} aria-live="polite">
        {turns.map((turn) => {
          /*
           * 先把 payload 提到局部变量：JSX 里有多层闭包（map 回调），
           * 直接写 turn.payload?.kind 收窄会在回调内失效。
           */
          const payload = turn.payload
          return (
          <div key={turn.id} className={`ai-chat__turn ai-chat__turn--${turn.role}`}>
            <div className="ai-chat__bubble">
              <span className="ai-chat__text">{turn.text}</span>

              {/* 状态用文字说明，不靠颜色区分 */}
              {turn.status === 'understanding' && (
                <span className="ai-chat__status" role="status">
                  <Loader2 size={13} className="ai-chat__spin" aria-hidden="true" />
                  正在理解…
                </span>
              )}
              {turn.status === 'working' && (
                <span className="ai-chat__status" role="status">
                  <Loader2 size={13} className="ai-chat__spin" aria-hidden="true" />
                  处理中…
                </span>
              )}

              {turn.notice && <span className="ai-chat__notice">{turn.notice}</span>}
              {turn.needConfig && (
                <button
                  type="button"
                  className="ai-chat__chip"
                  onClick={() => navigate('/settings')}
                  aria-label="前往设置页配置 AI"
                >
                  去设置
                </button>
              )}

              {payload?.kind === 'recommend' && (
                <ul className="ai-chat__list">
                  {payload.tracks.map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        className="ai-chat__item"
                        onClick={() => player.playNow(t)}
                        aria-label={`播放 ${t.title}`}
                      >
                        <span className="ai-chat__item-title">{t.title}</span>
                        <span className="ai-chat__item-sub">{t.artist || '未知 UP 主'}</span>
                        {payload.reasons[t.id] && <span className="ai-chat__reason">{payload.reasons[t.id]}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {payload?.kind === 'search' && (
                <ul className="ai-chat__list">
                  {payload.items.map((item) => (
                    <li key={item.bvid}>
                      <button
                        type="button"
                        className="ai-chat__item"
                        onClick={() => player.playNow(searchItemToTrack(item))}
                        aria-label={`播放 ${item.title}`}
                      >
                        <span className="ai-chat__item-title">{item.title}</span>
                        <span className="ai-chat__item-sub">{item.author}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {payload?.kind === 'playlist' && (
                <div className="ai-chat__playlist">
                  <strong>{payload.result.name}</strong>
                  {payload.result.description && (
                    <span className="ai-chat__item-sub">{payload.result.description}</span>
                  )}
                  <ul className="ai-chat__list">
                    {payload.result.tracks.map((t) => (
                      <li key={t.id}>
                        <button
                          type="button"
                          className="ai-chat__item"
                          onClick={() => player.playNow(t)}
                          aria-label={`播放 ${t.title}`}
                        >
                          <span className="ai-chat__item-title">{t.title}</span>
                          <span className="ai-chat__item-sub">{t.artist || '未知 UP 主'}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {payload.saved ? (
                    <span className="ai-chat__notice">已保存到歌单列表。</span>
                  ) : (
                    <button
                      type="button"
                      className="ai-chat__chip"
                      onClick={() => void savePlaylist(turn.id, payload.result)}
                      aria-label={`保存歌单 ${payload.result.name}`}
                    >
                      保存歌单
                    </button>
                  )}
                </div>
              )}

              {payload?.kind === 'explain' && (
                <dl className="ai-chat__insight">
                  <div>
                    <dt>风格</dt>
                    <dd>{payload.insight.style || '说不准'}</dd>
                  </div>
                  <div>
                    <dt>情绪</dt>
                    <dd>{payload.insight.mood || '说不准'}</dd>
                  </div>
                  <div>
                    <dt>适合</dt>
                    <dd>{payload.insight.scene || '说不准'}</dd>
                  </div>
                </dl>
              )}

              {payload?.kind === 'candidates' && (
                <div className="ai-chat__candidates">
                  {payload.actions
                    ? CONTROL_ACTIONS.map((c) => (
                        <button
                          key={c.action}
                          type="button"
                          className="ai-chat__chip"
                          onClick={() => runControl(turn.id, c.action)}
                          aria-label={`播放控制：${c.label}`}
                        >
                          {c.label}
                        </button>
                      ))
                    : INTENT_ORDER.map((intent) => (
                        <button
                          key={intent}
                          type="button"
                          className="ai-chat__chip"
                          onClick={() => pickIntent(turn.id, intent)}
                          aria-label={`改为${INTENT_LABELS[intent]}`}
                        >
                          {INTENT_LABELS[intent]}
                        </button>
                      ))}
                </div>
              )}

              {/*
                v1.4.14-pre9：反问 + 选项。
                选项按钮不是另一条路径——它把 label 当成一句话交回 submit，
                与用户手打「第二个」「我的跑步歌单」走完全相同的解析。
              */}
              {payload?.kind === 'ask' && (
                <div className="ai-chat__ask">
                  {payload.pending.choices && payload.pending.choices.length > 0 && (
                    <div className="ai-chat__candidates">
                      {payload.pending.choices.map((choice, index) => (
                        <button
                          key={choice.value}
                          type="button"
                          className="ai-chat__chip"
                          onClick={() => void submit(choice.label)}
                          aria-label={`选择 ${choice.label}`}
                        >
                          {describeChoice(index, choice.label)}
                        </button>
                      ))}
                    </div>
                  )}
                  {describeCreatePlaylist(payload.pending.params) && (
                    <span className="ai-chat__notice">{describeCreatePlaylist(payload.pending.params)}</span>
                  )}
                  <span className="ai-chat__notice">也可以直接打字回答，比如「第二个」。</span>
                </div>
              )}

              {/*
                v1.4.14-pre9：危险动作的确认卡片。
                应用内确认：既不弹浏览器原生框，也不弹系统对话框。
              */}
              {payload?.kind === 'confirm' && (
                <div className="ai-chat__confirm" role="group" aria-label="确认执行这个动作">
                  <div className="ai-chat__confirm-acts">
                    <button
                      type="button"
                      className="ai-chat__chip ai-chat__chip--danger"
                      onClick={() => resolveConfirm(turn.id, payload.actionId, payload.params, true)}
                      aria-label="确认执行"
                    >
                      确认执行
                    </button>
                    <button
                      type="button"
                      className="ai-chat__chip"
                      onClick={() => resolveConfirm(turn.id, payload.actionId, payload.params, false)}
                      aria-label="取消执行"
                    >
                      算了
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
          )
        })}
      </div>
    </div>
  )
}

interface SheetProps {
  /** 抽屉开关；由「为你推荐」标题行上的按钮控制 */
  open: boolean
  onClose: () => void
}

/**
 * 入口按钮（v1.4.14-pre8 用户第 4 项）。
 *
 * 只出按钮，摆位交给调用方——「为你推荐」标题行右侧是它该在的地方。
 * 拆成独立组件是为了让调用方能在推荐板块整块不渲染时（AI 不可用 /
 * 推荐方式为 off）仍然把这个入口留在页面上。
 */
export function AiChatSheetButton({ open, onOpenChange }: { open: boolean; onOpenChange: (next: boolean) => void }) {
  return (
    <button
      type="button"
      className="discover-ai__btn ai-chat__entry"
      onClick={() => onOpenChange(true)}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label="打开对话式音乐助手"
    >
      <MessageCircle size={14} aria-hidden="true" />
      和助手说句话
    </button>
  )
}

/**
 * 抽屉外壳（v1.4.14-pre8 用户第 4 项）。
 *
 * 复用项目既有的 ai-sheet__* 范式：点遮罩关闭、Esc 关闭、打开时焦点进输入框。
 *
 * 关闭时对话本体**完全不挂载**——这是「把焦点还给推荐」的硬保证：
 * 页面初始加载时 DOM 里根本没有助手的输入框，也就无从抢焦点或占位。
 */
export function AiChatSheet({ open, onClose }: SheetProps) {
  const sheetRef = useRef<HTMLDivElement | null>(null)

  // Esc 关闭：抽屉的通用预期，不依赖鼠标
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  /*
   * 打开后把焦点交给输入框：用户点「和助手说句话」就是想马上说，
   * 让焦点落在对话面板外会白白多一次点击。
   * 关闭时不主动把焦点送回按钮——浏览器会回退到触发元素，够用且不打断。
   */
  useEffect(() => {
    if (!open) return
    const input = sheetRef.current?.querySelector<HTMLInputElement>('.ai-chat__input')
    input?.focus()
  }, [open])

  if (!open) return null

  return (
    <div className="ai-sheet-overlay ai-chat-sheet__overlay" onClick={onClose}>
      <div
        className="ai-sheet ai-chat-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="对话式音乐助手"
        ref={sheetRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ai-sheet__head">
          <div className="ai-chat__title">
            <MessageCircle size={18} aria-hidden="true" />
            <strong>和助手说句话</strong>
            <Sparkles size={13} aria-hidden="true" />
          </div>
          <button type="button" className="ai-sheet__close" onClick={onClose} aria-label="关闭对话助手">
            ×
          </button>
        </div>
        <div className="ai-sheet__body ai-chat-sheet__body">
          <AiChatBody />
        </div>
      </div>
    </div>
  )
}

/**
 * 默认导出：按钮 + 抽屉的一体化组合，自带开关状态。
 *
 * 给「只想在原位放一个入口」的调用方用；需要把按钮摆进别人的标题行时，
 * 直接用上面的 AiChatSheetButton + AiChatSheet 两个具名导出共享同一份状态。
 */
export default function AiChatAssistant() {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <AiChatSheetButton open={open} onOpenChange={setOpen} />
      <AiChatSheet open={open} onClose={close} />
    </>
  )
}
