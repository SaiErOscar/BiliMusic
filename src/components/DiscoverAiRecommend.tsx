/**
 * v1.4.12-pre3 发现页 AI 推荐板块。
 *
 * 三种模式（设置里可切，默认 click）：
 * - click：显示「获取推荐」按钮，用户点击才请求（不点不消耗 API）
 * - auto：挂载即请求一次
 * - off：整块不渲染
 *
 * 组件自己管请求与错误态，不污染 Discover 页的数据流。
 *
 * ## v1.4.14-pre8（用户第 4 项）：对话助手从页面顶部搬到这里
 *
 * 用户原话：把「和助手说句话」做成「为你推荐」旁的按钮，需要时在抽屉中打开，
 * 避免占用启动后「为你推荐」的推荐位、占据焦点，应将焦点还给推荐。
 *
 * 于是助手入口渲染成标题行右侧的一个按钮（与「换一批」同一行），
 * 点击才在抽屉里挂载对话本体。页面初始加载时助手不占任何版面，
 * 推荐板块重新拿到顶部位置与视觉焦点。
 *
 * 放在这里而不是 Discover 页的理由：按钮与抽屉必须共享同一份开关状态，
 * 而「为你推荐」的标题行就在本组件里——状态跟着 DOM 走，不需要往页面透传。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Sparkles, RefreshCw, Heart, EyeOff } from 'lucide-react'
import { AiChatSheet, AiChatSheetButton } from '@/components/AiChatAssistant'
import { getAiConfig, isAiSupported } from '@/services/ai'
import { platform } from '@/platform'
import { generateRecommendation, type AiRecommendation } from '@/services/aiRecommend'
import { usePlayer } from '@/contexts/PlayerContext'
import { toHttpsUrl } from '@/services/bilibiliApi'
import { useAppSettings } from '@/hooks/useAppSettings'
import type { AiSettings } from '@/types'

interface Props {
  /** 点击曲目播放；由 Discover 注入以复用既有播放逻辑 */
  onPlayTrack: (track: import('@/types').Track) => void
}

/**
 * v1.4.14-pre10（用户第 3 项）：未配置时只有一句话。
 *
 * 原来按 settings.source 分两句，配置尚未读回时先命中 Provider 那句、
 * 读回后又换成 WorkBuddy 那句，同一块区域连续换文案，观感就是闪烁。
 * 这里把「缺什么」压进同一条句式，source 只影响补语、不改变行数与高度。
 */
function unconfiguredHint(settings: AiSettings | null): string {
  if (settings?.source === 'workbuddy') {
    return '还没有可用的 AI：WorkBuddy 需要先选一个模型。到「设置 → AI 助手」选好模型即可使用。'
  }
  if (settings?.source === 'trae') {
    return '还没有可用的 AI：Trae 中国版需要先选一个模型。到「设置 → AI 助手」选好模型即可使用。'
  }
  return '还没有可用的 AI：到「设置 → AI 助手」填入地址、模型与密钥，或改用 WorkBuddy 登录。'
}

export default function DiscoverAiRecommend({ onPlayTrack }: Props) {
  const player = usePlayer()
  /*
   * v1.4.14-pre6 池外推荐开关：读 AppSettings。
   * 用 hook 而不是一次性 loadAppSettings()，是为了让用户在设置抽屉里改完
   * 立刻生效——hook 订阅了 SETTINGS_CHANGED_EVENT，会同步重渲染。
   */
  const { settings: appSettings } = useAppSettings()
  const externalOn = appSettings.aiExternalRecommend
  const [settings, setSettings] = useState<AiSettings | null>(null)
  /** v1.4.14-pre8：助手抽屉开关；关闭时对话本体不挂载，页面顶部不被占位 */
  const [assistantOpen, setAssistantOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [data, setData] = useState<AiRecommendation | null>(null)
  /** v1.4.13-pre1：本轮已播放过的曲目 id，用于判定哪些被跳过 */
  const playedRef = useRef<Set<string>>(new Set())
  /**
   * v1.4.14-pre3 显式反馈的本地状态，key 为 track.id。
   *
   * 只存本轮的 UI 状态，不存次数——真实计数在 ai-learned.json 里。
   * 用 state 而不是 ref：点了按钮必须立刻重渲染出「已喜欢 / 已忽略」。
   */
  const [feedback, setFeedback] = useState<Record<string, 'liked' | 'disliked'>>({})
  /**
   * 同一份反馈的 ref 副本。
   *
   * load 的依赖数组只有 [settings]（不重造它，否则 auto 模式会反复触发请求），
   * 直接闭包读 state 会拿到旧值——换一批时就会给已表态的曲目补记 skipped。
   * 用 ref 让 load 始终读到最新表态。
   */
  const feedbackRef = useRef<Record<string, 'liked' | 'disliked'>>({})

  // 读取设置（模式与 Provider 配置都在这）
  useEffect(() => {
    if (!isAiSupported()) return
    let cancelled = false
    void getAiConfig().then((cfg) => { if (!cancelled) setSettings(cfg) }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  /**
   * v1.4.14-pre10（用户第 3 项）：配置还没读回来时不要下「未配置」的判断。
   *
   * 原来 settings 初值是 null，于是首帧 configured 恒为 false，
   * 先渲染一句「还没有配置 AI」；等 getAiConfig 回来、source 变成 workbuddy，
   * 文案又切成另一句 WorkBuddy 的提示——两块提示先后出现、高度不同，
   * 页面跟着跳一下。加载期一律当作「未知」，什么都不说。
   */
  const settingsReady = settings !== null
  const mode = settings?.recommendMode || 'click'
  /*
   * v1.4.13-pre9 修正（用户第 2 项）：首页仍显示「未配置 AI」。
   *
   * 原来只认 OpenAI 兼容三件套（baseUrl + apiKey + model），而 WorkBuddy 走的是
   * 账号凭据，这三项本来就是空的——于是其它 AI 功能都能用，唯独这一块判成未配置。
   * WorkBuddy 只要选了模型就算已配置，实际可用性由调用时的报错兜底。
   */
  const configured =
    settings?.source === 'trae'
      ? !!settings.traeModel
      : settings?.source === 'workbuddy'
      ? !!settings.wbModel
      : !!(settings?.baseUrl && settings?.apiKey && settings?.model)

  /**
   * v1.4.14-pre3：记一次显式表态。
   *
   * 互斥在前端也做一层：同一首点了喜欢又点不感兴趣时，UI 只保留最后一次选择；
   * 落盘的互斥由主进程 applyExplicitFeedback 保证（它会清掉对侧计数）。
   * 前端这层是为了让按钮状态和磁盘状态永远一致，不依赖 IPC 往返时序。
   */
  const feedbackKey = (t: { artist: string; title: string }) => t.artist + '|' + t.title
  const sendFeedback = useCallback((id: string, kind: 'liked' | 'disliked', key: string) => {
    if (feedbackRef.current[id] === kind) return
    feedbackRef.current = { ...feedbackRef.current, [id]: kind }
    setFeedback(feedbackRef.current)
    void platform.userProfile?.record(kind, key).catch(() => {})
  }, [])

  const load = useCallback(async () => {
    if (!settings) return
    // v1.4.13-pre1 学习信号：换一批时把上一批里「一首都没播」的记作跳过
    // v1.4.14-pre3：已经显式表态过的曲目不再补记 skipped——用户已经说得很清楚，
    // 再叠一条隐式信号只会让同一件事被计两次，稀释权重
    if (data && platform.userProfile) {
      for (const t of data.tracks) {
        if (!playedRef.current.has(t.id) && !feedbackRef.current[t.id]) {
          void platform.userProfile.record('skipped', t.artist + '|' + t.title).catch(() => {})
        }
      }
    }
    playedRef.current = new Set()
    feedbackRef.current = {}
    setFeedback({})
    setBusy(true)
    setError('')
    try {
      // 开关关闭时 external 为 false：不发任何池外相关请求，行为与上线前一致
      const res = await generateRecommendation({ settings, external: externalOn })
      setData(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [settings, externalOn])

  // auto 模式：配置就绪后自动请求一次（已有结果不重复请求，避免切回页面就烧钱）
  useEffect(() => {
    if (mode !== 'auto' || !configured || data || busy) return
    void load()
  }, [mode, configured, data, busy, load])

  /*
   * 推荐板块本身不渲染时（AI 不可用 / 推荐方式为 off），助手入口不能跟着消失——
   * 它是独立功能，之前一直挂在页面顶部。
   *
   * 此时只渲染那个按钮（对话本体只在抽屉里挂载），所以不会重新占回推荐位，
   * 也不会在页面加载时抢焦点。
   */
  if (!isAiSupported() || mode === 'off') {
    return (
      <div className="discover-ai__assistant-only">
        <AiChatSheetButton open={assistantOpen} onOpenChange={setAssistantOpen} />
        <AiChatSheet open={assistantOpen} onClose={() => setAssistantOpen(false)} />
      </div>
    )
  }

  const greeting = data?.greeting
  const tracks = data?.tracks || []
  /*
   * v1.4.14-pre6 池外结果。
   *
   * 状态文案必须在「开关开着但没有结果」时出现：静默只显示池内会让用户
   * 以为开关没生效——这是用户明确点名的失败模式，不能靠"反正池内还有"糊过去。
   */
  const externalTracks = data?.externalTracks || []
  const externalStatus = data?.externalStatus || 'disabled'
  /*
   * v1.4.14-pre7：流程已从「模型给 BV 号 + 校验」改为「模型给关键词 + 搜索 + AI 筛选」，
   * 文案必须跟着改。旧文案说「未通过 BV 号格式/存在性/标题相符校验」，
   * 但 pre7 已经没有这三个环节了——继续显示会让用户以为在查视频真伪，
   * 实际是「搜到的结果里没有对题的」。
   */
  const externalRejected = data?.externalRejected || 0
  const externalNotice =
    externalStatus === 'all-rejected'
      ? externalRejected > 0
        ? '曲库外推荐暂未找到合适的：搜到的 ' + externalRejected + ' 条都与当前需求不太对题'
        : '曲库外推荐暂未找到合适的：这次搜索没有返回可用结果'
      : externalStatus === 'ai-failed'
        ? '曲库外推荐这次没成功：模型没给出搜索关键词，或搜索与筛选过程失败'
        : ''

  return (
    <section className="am-section discover-ai">
      <div className="discover-ai__head">
        <div className="discover-ai__title">
          <Sparkles size={20} />
          <strong>为你推荐</strong>
          {/*
            v1.4.13-pre10（用户第 2 项）：生成过程中要有明确的「在动」信号。
            没有它时，用户打开首页看到空白会以为坏了。
          */}
          {busy && (
            <span className="discover-ai__dots" aria-label="正在生成" role="status">
              <i /><i /><i />
            </span>
          )}
          {data?.contextLabel && <span className="discover-ai__ctx">{data.contextLabel}</span>}
        </div>
        <div className="discover-ai__acts">
          {/* v1.4.14-pre8：助手入口挂在推荐标题行右侧，不再占页面顶部 */}
          <AiChatSheetButton open={assistantOpen} onOpenChange={setAssistantOpen} />
          {/*
            v1.4.14-pre10：按钮等配置读回再渲染。否则 click 模式会先出现一颗禁用按钮，
            读回后变成可用，标题行右侧宽度变化同样会造成跳动。
          */}
          {settingsReady && mode === 'click' && (
            <button
              type="button"
              className="discover-ai__btn"
              onClick={() => void load()}
              disabled={busy || !configured}
            >
              <RefreshCw size={14} />
              {busy ? '生成中…' : data ? '换一批' : '获取推荐'}
            </button>
          )}
          {mode === 'auto' && data && (
            <button type="button" className="discover-ai__btn" onClick={() => void load()} disabled={busy}>
              <RefreshCw size={14} />
              {busy ? '生成中…' : '换一批'}
            </button>
          )}
        </div>
      </div>

      {/*
        v1.4.14-pre10（用户第 3 项）：两种未配置合并成一句话。
        原来按 source 分成两句，配置加载前后文案来回切，且两句高度不同，
        用户看到的就是「未绑定 API / 未绑定 WorkBuddy 反复闪」。
        现在只有一句，措辞覆盖两种情况，不再随 source 变化。
      */}
      {settingsReady && !configured && (
        <p className="discover-ai__hint">
          {unconfiguredHint(settings)}
        </p>
      )}

      {/*
        v1.4.13-pre10：生成中给骨架占位，而不是留一片空白。
        骨架的行数与最终结果一致，切换时不跳动。
      */}
      {busy && !data && (
        <div className="discover-ai__list discover-ai__list--skeleton" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="discover-ai__item discover-ai__item--skeleton">
              <span className="discover-ai__sk-cover" />
              <span className="discover-ai__sk-meta">
                <span className="discover-ai__sk-line" />
                <span className="discover-ai__sk-line discover-ai__sk-line--short" />
              </span>
            </div>
          ))}
        </div>
      )}

      {greeting && <p className="discover-ai__greeting">{greeting}</p>}

      {error && <p className="discover-ai__error">{error}</p>}

      {tracks.length > 0 && (
        <div className="discover-ai__list">
          {tracks.map((t) => {
            const state = feedback[t.id]
            const disliked = state === 'disliked'
            return (
              /*
                v1.4.14-pre3：整项从 <button> 改成容器。
                反馈按钮必须能单独点，而 button 不能嵌套 button——
                否则键盘 Tab 会进到非法结构里，点反馈也会冒泡触发播放。
              */
              <div
                key={t.id}
                className={
                  'discover-ai__item' +
                  (state ? ' discover-ai__item--' + state : '') +
                  (disliked ? ' discover-ai__item--muted' : '')
                }
              >
                <button
                  type="button"
                  className="discover-ai__play"
                  onClick={() => {
                    if (disliked) return
                    onPlayTrack(t)
                    // 顺手加入播放队列，避免只播一首就停
                    if (!player.queue.some((q) => q.id === t.id)) player.addToQueue(t)
                    // v1.4.13-pre1 学习信号：记下「被播放」，与跳过互斥
                    playedRef.current.add(t.id)
                    void platform.userProfile?.record('played', t.artist + '|' + t.title).catch(() => {})
                  }}
                  aria-label={'播放 ' + t.title + (t.artist ? ' - ' + t.artist : '')}
                >
                  <img src={toHttpsUrl(t.coverUrl)} alt="" loading="lazy" />
                  <div className="discover-ai__meta">
                    <strong>{t.title}</strong>
                    <span>{t.artist}</span>
                    {data?.reasons[t.id] && <em>{data.reasons[t.id]}</em>}
                  </div>
                </button>
                {/*
                  降级：platform.userProfile 缺失（Web / 移动端）时整组按钮不渲染，
                  而不是渲染出点了没反应的死按钮。
                */}
                {platform.userProfile && (
                  <div className="discover-ai__acts">
                    <button
                      type="button"
                      className={
                        'discover-ai__act discover-ai__act--like' +
                        (state === 'liked' ? ' is-active' : '')
                      }
                      aria-pressed={state === 'liked'}
                      aria-label={state === 'liked' ? '已喜欢 ' + t.title : '喜欢 ' + t.title}
                      title={state === 'liked' ? '已喜欢' : '喜欢'}
                      onClick={() => sendFeedback(t.id, 'liked', feedbackKey(t))}
                    >
                      <Heart size={14} aria-hidden="true" />
                      {/* 文字与图标同时存在：不靠颜色区分状态 */}
                      <span>{state === 'liked' ? '已喜欢' : '喜欢'}</span>
                    </button>
                    <button
                      type="button"
                      className={
                        'discover-ai__act discover-ai__act--dislike' +
                        (disliked ? ' is-active' : '')
                      }
                      aria-pressed={disliked}
                      aria-label={disliked ? '已忽略 ' + t.title : '不感兴趣 ' + t.title}
                      title={disliked ? '已忽略' : '不感兴趣'}
                      onClick={() => sendFeedback(t.id, 'disliked', feedbackKey(t))}
                    >
                      <EyeOff size={14} aria-hidden="true" />
                      <span>{disliked ? '已忽略' : '不感兴趣'}</span>
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/*
        v1.4.14-pre6 池外推荐分组。
        与池内列表用标题 + 分隔线区分，而不是只靠配色——
        用户要能一眼看出「这几首是我曲库里没有的」。
      */}
      {(externalTracks.length > 0 || externalNotice) && (
        <div className="discover-ai__external">
          <div className="discover-ai__external-head">
            <span className="discover-ai__external-title">曲库之外</span>
            {data?.externalRejected ? (
              <span className="discover-ai__external-note">
                已校验，丢弃 {data.externalRejected} 条
              </span>
            ) : null}
          </div>

          {externalNotice && (
            <p className="discover-ai__external-note discover-ai__external-note--warn">
              {externalNotice}
            </p>
          )}

          {externalTracks.length > 0 && (
            <div className="discover-ai__list">
              {externalTracks.map((t) => (
                <div key={t.id} className="discover-ai__item discover-ai__item--external">
                  <button
                    type="button"
                    className="discover-ai__play"
                    onClick={() => {
                      onPlayTrack(t)
                      if (!player.queue.some((q) => q.id === t.id)) player.addToQueue(t)
                    }}
                    aria-label={'播放 ' + t.title + (t.artist ? ' - ' + t.artist : '')}
                  >
                    <img src={toHttpsUrl(t.coverUrl)} alt="" loading="lazy" />
                    <div className="discover-ai__meta">
                      <strong>{t.title}</strong>
                      <span>{t.artist}</span>
                      {data?.reasons[t.id] && <em>{data.reasons[t.id]}</em>}
                    </div>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!data && !error && configured && mode === 'click' && !busy && (
        <p className="discover-ai__hint">点「获取推荐」，让 AI 按当前时间与你的听歌习惯挑几首。</p>
      )}

      {/* 抽屉挂在板块末尾：关闭时它渲染 null，不占位、不进 Tab 序 */}
      <AiChatSheet open={assistantOpen} onClose={() => setAssistantOpen(false)} />
    </section>
  )
}
