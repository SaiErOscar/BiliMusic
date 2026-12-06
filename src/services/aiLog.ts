/**
 * v1.4.17-pre4 AI 对话日志（开发人员功能）。
 *
 * 用户口径：「AI 板块增加『开发人员功能——记录 AI 对话日志』，开启需二次确认，
 * 以 Markdown 格式编写日志，记录所有 AI 功能的输入输出日志，包含 Agent 模式。」
 *
 * 设计取舍：
 * - **默认关闭，且开启要二次确认**：日志会完整记录提问与模型回答，
 *   其中包括用户画像、歌词、搜索词这类个人内容。不默认开、不静默开。
 * - **只记本地**：不发送到任何地方，落盘在浏览器存储里（桌面端即应用数据目录）。
 *   用户随时可导出成 .md 或一键清空。
 * - **按天分文件**：一天一份 Markdown，头部有当天汇总，正文按时间追加。
 *   单份日志超过上限后按条数截断，避免无限增长把存储写满。
 * - **写日志永不抛错**：日志是旁路，任何异常都必须被吞掉——
 *   不能因为记日志失败而让用户的 AI 请求失败。
 */

const LOG_ENABLED_KEY = 'bilimusic_ai_log_enabled'
const LOG_INDEX_KEY = 'bilimusic_ai_log_days'
const LOG_DAY_PREFIX = 'bilimusic_ai_log_'
/** 单日最多保留多少条记录（超出后丢最早的，防止存储无限膨胀） */
export const AI_LOG_MAX_ENTRIES_PER_DAY = 400
/** 最多保留多少天 */
export const AI_LOG_MAX_DAYS = 30

/** 一次 AI 调用的来源，决定日志里的分类标签 */
export type AiLogChannel =
  | 'chat'          // 对话式助手
  | 'agent'         // Agent 多轮工具调用
  | 'recommend'     // 推荐
  | 'playlist'      // 智能歌单
  | 'lyrics'        // 歌词增强/翻译
  | 'insight'       // 曲目解析
  | 'title-clean'   // 标题清洗
  | 'translate'     // 翻译
  | 'portrait'      // 画像
  | 'other'

const CHANNEL_LABELS: Record<AiLogChannel, string> = {
  chat: '对话助手',
  agent: 'Agent 模式',
  recommend: '推荐',
  playlist: '智能歌单',
  lyrics: '歌词增强',
  insight: '曲目解析',
  'title-clean': '标题清洗',
  translate: '翻译',
  portrait: '听歌画像',
  other: '其它',
}

export interface AiLogEntry {
  /** epoch ms */
  at: number
  channel: AiLogChannel
  /** 这次调用在做什么（一句话） */
  title: string
  /** 发给模型的输入（已截断） */
  input: string
  /** 模型返回（已截断） */
  output: string
  /** 失败时的错误信息 */
  error?: string
  /** 耗时毫秒 */
  ms?: number
  /** Agent 模式下的轮次与工具调用轨迹 */
  toolCalls?: { name: string; args?: string; result?: string }[]
}

/** 单条日志里输入/输出的字符上限：完整粘贴会很快撑爆存储 */
const FIELD_MAX = 4000

function safeLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    return null
  }
}

/** 日志开关是否打开（默认关） */
export function isAiLogEnabled(): boolean {
  const ls = safeLocalStorage()
  if (!ls) return false
  try {
    return ls.getItem(LOG_ENABLED_KEY) === '1'
  } catch {
    return false
  }
}

/** 设置日志开关。关闭时保留已有日志（用户可能还想导出），由清空按钮负责删 */
export function setAiLogEnabled(enabled: boolean): void {
  const ls = safeLocalStorage()
  if (!ls) return
  try {
    ls.setItem(LOG_ENABLED_KEY, enabled ? '1' : '0')
  } catch { /* 存储不可用则开关无效，不影响主流程 */ }
}

/** 本地日期键 YYYY-MM-DD */
function dayKey(at: number): string {
  const d = new Date(at)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function readIndex(): string[] {
  const ls = safeLocalStorage()
  if (!ls) return []
  try {
    const raw = ls.getItem(LOG_INDEX_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function writeIndex(days: string[]): void {
  const ls = safeLocalStorage()
  if (!ls) return
  try {
    ls.setItem(LOG_INDEX_KEY, JSON.stringify(days.slice(0, AI_LOG_MAX_DAYS)))
  } catch { /* ignore */ }
}

/** 读出某天的全部记录 */
export function readAiLogEntries(day: string): AiLogEntry[] {
  const ls = safeLocalStorage()
  if (!ls) return []
  try {
    const raw = ls.getItem(LOG_DAY_PREFIX + day)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? (arr as AiLogEntry[]) : []
  } catch {
    return []
  }
}

/** 有日志的日期列表，新的在前 */
export function listAiLogDays(): string[] {
  return readIndex()
}

function truncate(text: string, max = FIELD_MAX): string {
  const s = String(text ?? '')
  if (s.length <= max) return s
  return s.slice(0, max) + `\n…（已截断，原长 ${s.length} 字符）`
}

/**
 * 记一条 AI 调用日志。
 *
 * 未开启时**立即返回**，不做任何序列化——日志关闭时不该有任何额外开销。
 * 任何异常都被吞掉：日志是旁路，不能影响 AI 功能本身。
 */
export function logAiCall(entry: Omit<AiLogEntry, 'at'> & { at?: number }): void {
  if (!isAiLogEnabled()) return
  const ls = safeLocalStorage()
  if (!ls) return
  try {
    const at = entry.at ?? Date.now()
    const day = dayKey(at)
    const list = readAiLogEntries(day)
    const normalized: AiLogEntry = {
      at,
      channel: entry.channel,
      title: truncate(entry.title, 200),
      input: truncate(entry.input),
      output: truncate(entry.output),
      error: entry.error ? truncate(entry.error, 1000) : undefined,
      ms: entry.ms,
      toolCalls: entry.toolCalls?.slice(0, 30).map((t) => ({
        name: t.name,
        args: t.args ? truncate(t.args, 600) : undefined,
        result: t.result ? truncate(t.result, 600) : undefined,
      })),
    }
    list.push(normalized)
    // 超出上限丢最早的
    const kept = list.length > AI_LOG_MAX_ENTRIES_PER_DAY
      ? list.slice(list.length - AI_LOG_MAX_ENTRIES_PER_DAY)
      : list
    ls.setItem(LOG_DAY_PREFIX + day, JSON.stringify(kept))
    const days = readIndex()
    if (!days.includes(day)) {
      days.unshift(day)
      writeIndex(days)
      // 超期清理：把最老的那些整份删掉
      const all = readIndex()
      if (all.length > AI_LOG_MAX_DAYS) {
        const drop = all.slice(AI_LOG_MAX_DAYS)
        for (const d of drop) {
          try { ls.removeItem(LOG_DAY_PREFIX + d) } catch { /* ignore */ }
        }
        writeIndex(all.slice(0, AI_LOG_MAX_DAYS))
      }
    }
  } catch { /* 日志失败一律静默 */ }
}

/** 把一条记录渲染成 Markdown 段落 */
function renderEntry(e: AiLogEntry): string {
  const time = new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false })
  const label = CHANNEL_LABELS[e.channel] || e.channel
  const parts: string[] = []
  parts.push(`### ${time} · ${label} · ${e.title}`)
  parts.push('')
  if (typeof e.ms === 'number') parts.push(`> 耗时 ${e.ms} ms`)
  if (e.toolCalls?.length) {
    parts.push('')
    parts.push('**工具调用**')
    parts.push('')
    for (const t of e.toolCalls) {
      parts.push(`- \`${t.name}\``)
      if (t.args) parts.push(`  - 参数：\`${t.args.replace(/\n/g, ' ')}\``)
      if (t.result) parts.push(`  - 结果：\`${t.result.replace(/\n/g, ' ')}\``)
    }
  }
  parts.push('')
  parts.push('**输入**')
  parts.push('')
  parts.push('```text')
  parts.push(e.input)
  parts.push('```')
  parts.push('')
  parts.push('**输出**')
  parts.push('')
  parts.push('```text')
  parts.push(e.output)
  parts.push('```')
  if (e.error) {
    parts.push('')
    parts.push(`**错误**：${e.error}`)
  }
  parts.push('')
  return parts.join('\n')
}

/** 把某一天渲染成完整的 Markdown 文件 */
export function renderAiLogMarkdown(day: string): string {
  const entries = readAiLogEntries(day)
  const header = [
    `# BiliMusic AI 对话日志 · ${day}`,
    '',
    `> 共 ${entries.length} 条记录。本文件由 BiliMusic 生成，仅保存在本地。`,
    '> 日志包含 AI 的完整输入与输出，可能涉及个人内容，请勿随意分享。',
    '',
  ]
  if (!entries.length) {
    header.push('_这一天没有记录。_', '')
    return header.join('\n')
  }
  // 当天汇总
  const byChannel = new Map<string, number>()
  let errors = 0
  for (const e of entries) {
    const label = CHANNEL_LABELS[e.channel] || e.channel
    byChannel.set(label, (byChannel.get(label) || 0) + 1)
    if (e.error) errors += 1
  }
  header.push('## 汇总', '')
  for (const [label, count] of byChannel) header.push(`- ${label}：${count} 次`)
  if (errors > 0) header.push(`- 其中失败：${errors} 次`)
  header.push('', '---', '')
  const body = entries.map(renderEntry).join('\n')
  return header.join('\n') + '\n' + body
}

/** 把全部日志渲染成一份总 Markdown（导出用），新的日期在前 */
export function renderAllAiLogsMarkdown(): string {
  const days = listAiLogDays()
  if (!days.length) return '# BiliMusic AI 对话日志\n\n_还没有任何记录。_\n'
  return days.map(renderAiLogMarkdown).join('\n\n---\n\n')
}

/** 清空全部日志与索引（不动开关状态） */
export function clearAiLogs(): void {
  const ls = safeLocalStorage()
  if (!ls) return
  try {
    for (const d of readIndex()) {
      ls.removeItem(LOG_DAY_PREFIX + d)
    }
    ls.removeItem(LOG_INDEX_KEY)
  } catch { /* ignore */ }
}

/** 统计：共几天、共几条（给设置页显示用） */
export function aiLogStats(): { days: number; entries: number } {
  const days = listAiLogDays()
  let entries = 0
  for (const d of days) entries += readAiLogEntries(d).length
  return { days: days.length, entries }
}
