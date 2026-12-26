/**
 * 歌词服务（渲染层）
 *
 * 自动匹配数据源：OIAPI QQ Music Lyric（不变）。主进程负责跨域请求，本层负责：
 * B站视频标题清洗 → 关键词候选 → QQ音乐候选评分 → LRC 解析 → 缓存 → 手动纠正。
 *
 * v1.3.7：手动匹配面板改为多源（QQ 音乐 + 网易云 + LRCLIB），结果合并去重并
 * 标注来源，支持「加载更多」跨源翻页；自动匹配链路（getLyricForTrack）仍为 QQ 单源。
 */

import type { Track } from '@/types'
import { httpRequest } from './http'
import { platform } from '@/platform'
import type { LyricsApi } from '@/types/electron'
import { checkLyricFileContent, localLyricCacheKey } from './localLyrics'

export interface LyricLine {
  time: number
  text: string
  /**
   * v1.4.9-pre2 歌词双语：该行对应译文（网易云 tlyric）。
   *
   * 可选字段——无翻译的源（QQ / LRCLIB）、纯文本歌词、旧缓存条目都不填，
   * 既有消费方（LyricsView / useMiniWindowSync / mvExport / formatLrc /
   * batchDownloadStore）读的就是 time+text，新增字段不改变既有语义。
   */
  translation?: string
}

export interface LyricResult {
  lines: LyricLine[]
  synced: boolean
  instrumental: boolean
  trackName: string
  artistName: string
  sourceId: string
  offset: number // 时间偏移（毫秒），正数=歌词延后，负数=歌词提前
  noLyric?: boolean // v1.4.5：用户主动选择「不显示歌词」时为 true，视为内容为「无歌词」的歌词态
}

/**
 * 歌词候选来源。
 *
 * v1.3.7 建；v1.4.5 增 'none'（不显示歌词态）；
 * v1.4.16-pre4 增 'local'（用户导入或同目录同名的 .lrc 文件）。
 */
export type LyricSource = 'qq' | 'netease' | 'lrclib' | 'local' | 'none'

export const LYRIC_SOURCE_LABELS: Record<LyricSource, string> = {
  qq: 'QQ',
  netease: '网易',
  lrclib: 'LRCLIB',
  local: '本地',
  none: '不显示歌词',
}

/** v1.4.5「不显示歌词」候选固定 id，跨源唯一前缀 'none' */
export const NO_LYRIC_ID = 'none'

/** 构造一条内容为「无歌词」的结果（lines 空、noLyric=true） */
function noneLyricResult(): LyricResult {
  return {
    lines: [],
    synced: false,
    instrumental: false,
    trackName: '',
    artistName: '',
    sourceId: NO_LYRIC_ID,
    offset: 0,
    noLyric: true,
  }
}

/** 抽屉置顶的「不显示歌词」候选，选中后永久标记该曲目无歌词 */
export const NO_LYRIC_CANDIDATE: LyricCandidate = {
  id: NO_LYRIC_ID,
  songId: NO_LYRIC_ID,
  source: 'none',
  mid: '',
  trackName: '不显示歌词',
  artistName: '',
  albumName: '',
  duration: 0,
  image: '',
}

export interface LyricCandidate {
  /** 全局唯一 id：带源前缀（qq: / ne: / lc:），避免跨源撞号 */
  id: string
  /** 源内原始 id，取词接口用 */
  songId: string | number
  source: LyricSource
  mid: string
  trackName: string
  artistName: string
  albumName: string
  duration: number
  image: string
}

type RawOiapiSong = Awaited<ReturnType<LyricsApi['search']>>[number]
type RawNeteaseSong = Awaited<ReturnType<LyricsApi['searchNetease']>>[number]
type RawLrclibSong = Awaited<ReturnType<LyricsApi['searchLrclib']>>[number]

function bridge() {
  return platform.lyrics
}

// 各源接口地址（与主进程 electron/lyricsApi.ts 保持一致）
const OIAPI_QQ_LYRIC = 'https://www.oiapi.net/api/QQMusicLyric'
const NETEASE_SEARCH = 'https://music.163.com/api/search/get'
const NETEASE_LYRIC = 'https://music.163.com/api/song/lyric'
const LRCLIB_GET = 'https://lrclib.net/api/get'
// 网易云对裸 UA 请求易触发风控；LRCLIB 开放 CORS（ACAO:*），移动端可直连
const NETEASE_REQ_HEADERS: Record<string, string> = {
  Referer: 'https://music.163.com/',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
}

async function oiSearch(keyword: string, limit = 10, page = 1): Promise<LyricCandidate[]> {
  const api = bridge()
  if (!api) {
    // 移动端回退：httpRequest 直连 OIAPI（CapacitorHttp 无 CORS 限制）
    try {
      const json = await httpRequest<{ code: number; data?: RawOiapiSong[] }>(OIAPI_QQ_LYRIC, {
        params: { keyword, page, limit, type: 'json' },
      })
      const rows = json?.data
      if (!Array.isArray(rows)) return []
      return rows.map(normalizeCandidate).filter(Boolean) as LyricCandidate[]
    } catch {
      return []
    }
  }
  try {
    const rows = await api.search(keyword, page, limit)
    return rows.map(normalizeCandidate).filter(Boolean) as LyricCandidate[]
  } catch {
    return []
  }
}

async function neteaseSearch(keyword: string, offset = 0, limit = 20): Promise<LyricCandidate[]> {
  const api = bridge()
  if (!api) {
    // 移动端：CapacitorHttp 无 CORS，带 Referer/UA 防风控
    try {
      const json = await httpRequest<{ result?: { songs?: RawNeteaseSong[] } }>(NETEASE_SEARCH, {
        params: { s: keyword, type: 1, offset, limit },
        headers: NETEASE_REQ_HEADERS,
        credentials: 'omit',
      })
      const rows = json?.result?.songs
      if (!Array.isArray(rows)) return []
      return rows.map(normalizeNetease).filter(Boolean) as LyricCandidate[]
    } catch {
      return []
    }
  }
  try {
    const rows = await api.searchNetease(keyword, offset, limit)
    return rows.map(normalizeNetease).filter(Boolean) as LyricCandidate[]
  } catch {
    return []
  }
}

async function lrclibSearch(keyword: string): Promise<LyricCandidate[]> {
  const api = bridge()
  if (!api) {
    try {
      // LRCLIB ACAO:*，移动端直连
      const rows = await httpRequest<RawLrclibSong[]>('https://lrclib.net/api/search', {
        params: { q: keyword },
        credentials: 'omit',
      })
      if (!Array.isArray(rows)) return []
      return rows.map(normalizeLrclib).filter(Boolean) as LyricCandidate[]
    } catch {
      return []
    }
  }
  try {
    const rows = await api.searchLrclib(keyword)
    return rows.map(normalizeLrclib).filter(Boolean) as LyricCandidate[]
  } catch {
    return []
  }
}

/**
 * 网易云取词（v1.4.9-pre2 起同时取翻译 tlyric）。
 *
 * 主进程 `lyrics:get-netease` 早已用 kv=-1 请求翻译，此前只回传原文；现在桌面链路
 * 直接读返回的 `translation`。移动端回退分支是一份独立实现（CapacitorHttp 直连），
 * 同样从响应里取 `tlyric.lyric`，两条链路行为对齐。
 */
async function neteaseGetLyric(id: string | number): Promise<LyricContent> {
  const api = bridge()
  if (!api) {
    try {
      const json = await httpRequest<{ lrc?: { lyric?: string }; tlyric?: { lyric?: string } }>(NETEASE_LYRIC, {
        params: { id: String(id), lv: -1, kv: -1, tv: -1 },
        headers: NETEASE_REQ_HEADERS,
        credentials: 'omit',
      })
      const content = json?.lrc?.lyric || ''
      const translation = json?.tlyric?.lyric || ''
      return translation.trim() ? { content, translation } : { content }
    } catch {
      return { content: '' }
    }
  }
  try {
    const data = await api.getNetease(id)
    const content = data?.content || data?.conteng || ''
    const translation = data?.translation || ''
    // 旧版主进程（pre2 之前）不带 translation，此处自然退化为单语，无需版本探测
    return translation.trim() ? { content, translation } : { content }
  } catch {
    return { content: '' }
  }
}

async function lrclibGetLyric(id: string | number): Promise<LyricContent> {
  const api = bridge()
  if (!api) {
    try {
      const json = await httpRequest<{ syncedLyrics?: string | null; plainLyrics?: string | null }>(
        `${LRCLIB_GET}/${encodeURIComponent(String(id))}`,
        { credentials: 'omit' },
      )
      return { content: (json?.syncedLyrics && json.syncedLyrics.trim()) ? json.syncedLyrics : (json?.plainLyrics || '') }
    } catch {
      return { content: '' }
    }
  }
  try {
    const data = await api.getLrclib(id)
    return { content: data?.content || data?.conteng || '' }
  } catch {
    return { content: '' }
  }
}

/** 按候选来源分发到对应取词接口（v1.3.7 多源；v1.4.9-pre2 返回原文+可选翻译） */
async function getLyricContent(candidate: LyricCandidate): Promise<LyricContent> {
  if (candidate.source === 'netease') return neteaseGetLyric(candidate.songId)
  if (candidate.source === 'lrclib') return lrclibGetLyric(candidate.songId)
  return oiGetLyric(candidate.songId, candidate.mid)
}

async function oiGetLyric(id: string | number, candidateMid?: string): Promise<LyricContent> {
  const api = bridge()
  if (!api) {
    // 移动端回退：httpRequest 直连 OIAPI 取 LRC（QQ 源无翻译）
    try {
      const json = await httpRequest<{ code: number; data?: string | { content?: string; conteng?: string } }>(
        OIAPI_QQ_LYRIC,
        { params: { id: String(id), format: 'lrc', type: 'json' } },
      )
      if (!json || json.code !== 1) return { content: '' }
      if (typeof json.data === 'string') return { content: json.data }
      if (json.data && typeof json.data === 'object') return { content: json.data.content || json.data.conteng || '' }
      return { content: '' }
    } catch {
      return { content: '' }
    }
  }
  try {
    // v1.4.21-pre1：QQ 官方取词需要 songmid，候选已带；传下去让主进程优先走官方接口
    const data = await api.get(id, 'lrc', candidateMid || undefined)
    return { content: data?.content || data?.conteng || '', translation: data?.translation || '' }
  } catch {
    return { content: '' }
  }
}

export function normalizeCandidate(item: RawOiapiSong): LyricCandidate | null {
  if (!item?.name || !item.id) return null
  return {
    id: `qq:${item.id}`,
    songId: item.id,
    source: 'qq',
    mid: item.mid || '',
    trackName: item.name || '',
    artistName: Array.isArray(item.singer) ? item.singer.join(' / ') : '',
    albumName: item.album || '',
    duration: Number(item.duration) || 0,
    image: item.image || '',
  }
}

/** 网易云 duration 为毫秒，统一折算成秒 */
export function normalizeNetease(item: RawNeteaseSong): LyricCandidate | null {
  if (!item?.name || item.id == null) return null
  return {
    id: `ne:${item.id}`,
    songId: item.id,
    source: 'netease',
    mid: '',
    trackName: item.name || '',
    artistName: Array.isArray(item.artists)
      ? item.artists.map(a => a?.name || '').filter(Boolean).join(' / ')
      : '',
    albumName: item.album?.name || '',
    duration: Math.round((Number(item.duration) || 0) / 1000),
    image: '',
  }
}

export function normalizeLrclib(item: RawLrclibSong): LyricCandidate | null {
  if (!item?.trackName || item.id == null) return null
  return {
    id: `lc:${item.id}`,
    songId: item.id,
    source: 'lrclib',
    mid: '',
    trackName: item.trackName || '',
    artistName: item.artistName || '',
    albumName: item.albumName || '',
    duration: Math.round(Number(item.duration) || 0),
    image: '',
  }
}

// ===== B站标题清洗 / 查询候选构造 =====

const NOISE = /(official|lyrics?|audio|video|m\/?v|hd|4k|8k|live|cover|remix|remaster|reimagined|suno|feat\.?|ft\.?|prod\.?|demo|hi-?res|ost|bgm|歌词|动态歌词|高音质|无损|纯享|完整版|官方|现场|翻唱|翻自|改编|原唱|伴奏|钢琴版|弹唱|直播|街唱|试听|修复|重制|超清|字幕|珍藏|节目|片段|合集|歌单|循环|精选|盘点|排行|榜单|小时|分钟|首|教学|讲解)/i
const CJK_NOISE = /(官方版|官方MV|官方音频|官方|现场版|现场|完整版|纯享版|纯享|高音质|无损音质|无损|动态歌词|歌词版|超清|修复版|高清修复|重制版|中日字幕|双语字幕|字幕|试听|伴奏|钢琴版|翻唱|翻自|改编|原唱|纯音乐|直播弹唱|弹唱|街唱|男声|女声|原调|弱混|珍藏|教学|讲解|课程|合集|歌单|循环|精选|盘点|排行榜|榜单|一小时|小时|分钟|首|后台播放|附下载地址|下载地址)/g
const LATIN_NOISE = /\b(official|lyrics?|audio|video|m\/?v|mv|hd|4k|8k|live|cover|remix|remaster(?:ed)?|reimagined|suno|hi-?res|ost|bgm)\b/gi
const SEP = /[-–—_|/\\·•～~「」『』"'`*:：，,;；]/g
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu
const CJK_QUOTE = /[《<]([^》>]+)[》>]/g

function uniqPush(list: string[], value: string) {
  const v = value.replace(/\s+/g, ' ').trim()
  if (v.length >= 2 && !list.some(x => norm(x) === norm(v))) list.push(v)
}

function cleanSeg(raw: string): string {
  if (!raw) return ''
  let s = raw.normalize('NFKC')
  s = s.replace(/#[^\s#]+/g, ' ')
  s = s.replace(EMOJI, ' ')
  s = s.replace(/[!！?？.。]+/g, ' ')
  s = s.replace(CJK_NOISE, ' ')
  s = s.replace(LATIN_NOISE, ' ')
  s = s.replace(/\b\d+\s*(?:首|小时|分钟|mins?|hours?)\b/gi, ' ')
  s = s.replace(SEP, ' ')
  return s.replace(/\s+/g, ' ').trim()
}

export function cleanTitle(raw: string): string {
  if (!raw) return ''
  let s = raw.normalize('NFKC')
  s = s.replace(CJK_QUOTE, ' $1 ')
  s = s.replace(/[【[(（]([^】\])）]*)[】\])）]/g, (_m, inner: string) => (NOISE.test(inner) ? ' ' : ` ${inner} `))
  return cleanSeg(s) || raw.trim().slice(0, 40)
}

function quotedTitles(raw: string): string[] {
  const out: string[] = []
  const normalized = raw.normalize('NFKC')
  for (const match of normalized.matchAll(CJK_QUOTE)) {
    uniqPush(out, cleanSeg(match[1]))
  }
  return out
}

function stripQuoted(raw: string): string {
  return raw.normalize('NFKC').replace(CJK_QUOTE, ' ')
}

function compactKeywordParts(raw: string): string[] {
  const out: string[] = []
  const normalized = raw.normalize('NFKC')
  const parts = normalized
    .replace(CJK_QUOTE, ' $1 ')
    .split(/[【】[\]()（）]|[-–—_|/\\·•～~「」『』"'`*:：，,;；]/)
  for (const part of parts) uniqPush(out, cleanSeg(part))
  return out.filter(part => !NOISE.test(part))
}

function queryCandidates(raw: string): string[] {
  const cands: string[] = []
  const quotes = quotedTitles(raw)
  const context = cleanSeg(stripQuoted(raw))

  for (const title of quotes) {
    uniqPush(cands, title)
    if (context) uniqPush(cands, `${title} ${context}`)
  }

  for (const part of compactKeywordParts(raw)) uniqPush(cands, part)
  uniqPush(cands, cleanTitle(raw))

  const compact = cleanTitle(raw).split(' ').filter(token => token.length > 1 && !NOISE.test(token))
  for (const token of compact) uniqPush(cands, token)

  return cands
    .filter(candidate => !/^(av|bv)[\da-z]+$/i.test(candidate))
    .slice(0, 8)
}

// ===== LRC 解析 =====

const TIME_TAG = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g
const META_LINE = /^(ti|ar|al|by|offset|kana|tool|length):/i

export function parseLrc(lrc: string): LyricLine[] {
  const out: LyricLine[] = []
  for (const rawLine of lrc.split('\n')) {
    TIME_TAG.lastIndex = 0
    const times: number[] = []
    let m: RegExpExecArray | null
    while ((m = TIME_TAG.exec(rawLine)) !== null) {
      const min = parseInt(m[1], 10)
      const sec = parseInt(m[2], 10)
      const frac = m[3] ? parseInt(m[3].padEnd(3, '0').slice(0, 3), 10) / 1000 : 0
      times.push(min * 60 + sec + frac)
    }
    if (!times.length) continue
    const text = rawLine.replace(TIME_TAG, '').trim()
    if (!text || META_LINE.test(text)) continue
    for (const t of times) out.push({ time: t, text })
  }
  return out.sort((a, b) => a.time - b.time)
}

function plainToLines(plain: string): LyricLine[] {
  return plain
    .split('\n')
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => !META_LINE.test(t.replace(/^\[[^\]]+]/, '')))
    .map((text) => ({ time: -1, text }))
}

// ===== 歌词双语（v1.4.9-pre2）=====

/**
 * 双语合并的时间容差（秒）。
 *
 * 网易云 tlyric 是按整句对齐的，同一句原文与译文的时间戳通常完全一致或相差几毫秒；
 * 但原文/译文偶有分句边界不同（原文一句、译文拆两句），容差放宽到 0.35s 可覆盖这种
 * 抖动，又不至于把相邻两句（一般间隔 ≥1s）错配到同一译文上。
 */
const TRANSLATION_TOLERANCE = 0.35

/**
 * 把原文 LRC 与翻译 LRC 按时间轴合并为带 `translation` 的歌词行。
 *
 * 为什么按时间对齐而不是按行号：两边都是 LRC，行数/顺序不保证一一对应
 * （原文可能有重复时间标签或前奏提示行），只有时间轴是共同的锚点。
 *
 * 规则：
 * - 原文行按原有顺序与数量返回，绝不因为译文而增删条目；
 * - 译文按时间就近匹配（容差 ≤0.35s），每条译文最多用一次，避免一句译文被复用给相邻原文；
 * - 匹配不上（超出容差）或译文为空的行不填 `translation`。
 *
 * 纯文本 / 不同步歌词（无时间标签）自然回退：译文解析不出带时间的行，等于不合并。
 */
export function mergeTranslation(
  lines: LyricLine[],
  translationLrc: string,
  tolerance = TRANSLATION_TOLERANCE,
): LyricLine[] {
  if (!lines.length || !translationLrc) return lines

  const translations = parseLrc(translationLrc)
  if (!translations.length) return lines

  // 时间升序消费译文：原文行本身已按 time 升序（parseLrc 排过序），只需要一条
  // 单向游标，避免每行都全表扫描。
  const matched = new Set<number>()
  return lines.map((line) => {
    if (line.time < 0) return line

    let bestIdx = -1
    let bestDiff = tolerance
    for (let i = 0; i < translations.length; i++) {
      if (matched.has(i)) continue
      const diff = Math.abs(translations[i].time - line.time)
      if (diff <= bestDiff) {
        // 用 <= 取更靠后的候选：同一时刻重复译文取最后一条（网易云重复句的末次翻译通常最完整）
        bestDiff = diff
        bestIdx = i
      }
    }
    if (bestIdx < 0) return line

    const text = translations[bestIdx].text.trim()
    // 译文与原文相同（如纯音乐/未翻译直接复制原句）时不加第二行，避免重复显示
    if (!text || text === line.text.trim()) return line
    matched.add(bestIdx)
    return { ...line, translation: text }
  })
}

/** 取词结果的原文 + 可选翻译；无翻译能力的源 translation 缺省 */
interface LyricContent {
  content: string
  translation?: string
}

/**
 * 原文 LRC + 翻译 LRC → 歌词行数组（带可选 translation）。
 * syncedLrc 为空、或译文解析不出带时间的行时，等价于现状的单语解析。
 */
function linesWithTranslation(syncedLrc: string, translation?: string): LyricLine[] {
  const lines = parseLrc(syncedLrc)
  return translation ? mergeTranslation(lines, translation) : lines
}

// ===== 相似度 / 候选排序 =====

function norm(s: string): string {
  return (s || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
}

function bigrams(s: string): Set<string> {
  const set = new Set<string>()
  if (s.length === 1) { set.add(s); return set }
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2))
  return set
}

export function dice(a: string, b: string): number {
  const na = norm(a)
  const nb = norm(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (na.includes(nb) || nb.includes(na)) return 0.86
  const ba = bigrams(na)
  const bb = bigrams(nb)
  let inter = 0
  for (const g of ba) if (bb.has(g)) inter++
  return (2 * inter) / (ba.size + bb.size)
}

function normIncludes(haystack: string, needle: string): boolean {
  const h = norm(haystack)
  const n = norm(needle)
  return n.length >= 2 && h.includes(n)
}

function scoreCandidate(c: LyricCandidate, ctx: { rawTitle: string; clean: string; duration: number; quoted: string[] }): number {
  const quotedScore = Math.max(0, ...ctx.quoted.map(q => dice(c.trackName, q)))
  let score = 0
  score += normIncludes(ctx.rawTitle, c.trackName) ? 360 : dice(c.trackName, ctx.clean) * 180
  score += normIncludes(ctx.rawTitle, c.artistName) ? 280 : 0
  score += quotedScore * 300
  score += c.albumName && normIncludes(ctx.rawTitle, c.albumName) ? 40 : 0

  if (ctx.duration > 0 && c.duration > 0) {
    const diff = Math.abs(ctx.duration - c.duration)
    if (diff <= 4) score += 130
    else if (diff <= 10) score += 85
    else if (diff <= 25) score += 35
    else score -= Math.min(diff, 240) * 1.25
    if (ctx.duration > 900 && c.duration < 600) score -= 360
  }

  if (/伴奏|karaoke|instrumental/i.test(c.trackName) && !/伴奏|karaoke|instrumental/i.test(ctx.rawTitle)) score -= 120
  if (/翻唱|cover/i.test(c.trackName) && !/翻唱|cover/i.test(ctx.rawTitle)) score -= 80
  return score
}

async function searchBestCandidate(track: Track): Promise<LyricCandidate | null> {
  const queries = queryCandidates(track.title)
  if (!queries.length) return null

  const seen = new Map<string, LyricCandidate>()
  // v1.4.21-pre1：自动匹配不再只依赖 QQ 单源。QQ 官方搜索已接入 oiSearch，
  // 但仍可能在冷门/外文曲上全空；按 QQ → 网易 → LRCLIB 顺序补搜，任一源拿到候选即停。
  const searchers = [oiSearch, neteaseSearch, lrclibSearch]
  outer: for (const search of searchers) {
    for (const q of queries) {
      // neteaseSearch 的第二参是 offset（翻页起点），不能像其它源那样传 limit=10，
      // 否则自动匹配会从第 11 条开始取，漏掉最匹配的前 10 条。
      const rows = search === neteaseSearch
        ? await neteaseSearch(q, 0, 10)
        : await search(q as never, 10 as never)
      for (const row of rows) if (!seen.has(row.id)) seen.set(row.id, row)
      if (seen.size >= 24) break outer
    }
    if (seen.size >= 8) break
  }

  const ctx = {
    rawTitle: track.title,
    clean: cleanTitle(track.title),
    duration: track.duration || 0,
    quoted: quotedTitles(track.title),
  }

  const best = [...seen.values()]
    .map(candidate => ({ candidate, score: scoreCandidate(candidate, ctx) }))
    .sort((a, b) => b.score - a.score)[0]

  if (!best) return null
  if (best.score < 120 && !normIncludes(track.title, best.candidate.trackName)) return null
  return best.candidate
}

function lyricToResult(candidate: LyricCandidate, content: string, translation?: string): LyricResult | null {
  const syncedLines = linesWithTranslation(content, translation)
  const lines = syncedLines.length ? syncedLines : plainToLines(content)
  if (!lines.length) return null
  return {
    lines,
    synced: syncedLines.length > 0,
    instrumental: false,
    trackName: candidate.trackName,
    artistName: candidate.artistName,
    sourceId: String(candidate.songId),
    offset: 0,
  }
}

// ===== 缓存 =====

// v1.4.21-pre1：v2→v3，作废旧版单源 QQ 造成的 24h miss 缓存，让多源匹配重新生效
const CACHE_KEY = 'bilimusic_lyrics_v3'
const MISS_TTL = 24 * 60 * 60 * 1000

/**
 * 缓存条目直接存 `LyricResult`（含 lines），v1.4.9-pre2 的双语译文是 `LyricLine`
 * 上的可选字段，随 result 一并序列化——无需改结构，也无需升 version。
 *
 * 向后兼容：旧条目（无 translation 字段）JSON.parse 后照常读到 time/text，
 * 消费方按 `line.translation` 缺省处理，老用户缓存不会失效；
 * 反之新条目被旧版本读到也只是多一个被忽略的字段。
 */
type CacheEntry =
  | { status: 'ok'; result: LyricResult }
  | { status: 'miss'; ts: number }
  // v1.4.5：用户主动选「不显示歌词」，永久生效（无 ts、不过期），优先于自动匹配
  | { status: 'none' }

function readCache(): Record<string, CacheEntry> {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}')
  } catch {
    return {}
  }
}

function writeCache(map: Record<string, CacheEntry>): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(map))
  } catch {
    // 配额满等情况忽略。
  }
}

function cacheOk(trackId: string, result: LyricResult): void {
  const map = readCache()
  map[trackId] = { status: 'ok', result }
  writeCache(map)
}

function cacheMiss(trackId: string): void {
  const map = readCache()
  map[trackId] = { status: 'miss', ts: Date.now() }
  writeCache(map)
}

function cacheNone(trackId: string): void {
  const map = readCache()
  map[trackId] = { status: 'none' }
  writeCache(map)
}

export function clearLyricCache(trackId: string): void {
  const map = readCache()
  delete map[trackId]
  writeCache(map)
}

// ===== 歌词偏移 =====

const OFFSET_KEY = 'bilimusic_lyric_offset'

function readOffsetMap(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(OFFSET_KEY) || '{}')
  } catch {
    return {}
  }
}

function writeOffsetMap(map: Record<string, number>): void {
  try {
    localStorage.setItem(OFFSET_KEY, JSON.stringify(map))
  } catch {
    // ignore
  }
}

export function getLyricOffset(trackId: string): number {
  return readOffsetMap()[trackId] || 0
}

/** 读取全部歌词偏移 map（供 WebDAV 云端同步） */
export function loadLyricOffsetMap(): Record<string, number> {
  return readOffsetMap()
}

/** 覆盖写入歌词偏移 map（供 WebDAV 云端同步后合并回写） */
export function saveLyricOffsetMap(map: Record<string, number>): void {
  writeOffsetMap(map)
}

/** 偏移变化事件：播放页调整偏移后广播，桌面歌词据此重新拉取歌词以保持同步 */
export const LYRIC_OFFSET_CHANGED_EVENT = 'bilimusic:lyric-offset-changed'

export function setLyricOffset(trackId: string, offsetMs: number): void {
  const map = readOffsetMap()
  if (offsetMs === 0) {
    delete map[trackId]
  } else {
    map[trackId] = offsetMs
  }
  writeOffsetMap(map)
  // 通知桌面歌词等消费方：偏移已变化，应重新应用最新偏移
  window.dispatchEvent(new CustomEvent(LYRIC_OFFSET_CHANGED_EVENT, { detail: { trackId } }))
}

export function applyLyricOffset(result: LyricResult, trackId: string): LyricResult {
  const offset = getLyricOffset(trackId)
  if (offset === 0) return result
  return {
    ...result,
    offset,
    lines: result.lines.map(line => ({
      ...line,
      time: line.time >= 0 ? line.time + offset / 1000 : line.time,
    })),
  }
}

/**
 * v1.4.16-pre4：把一份本地歌词文本变成 LyricResult。
 *
 * 解析复用 parseLrc / plainToLines，与联网歌词同一条时间轴逻辑——
 * 本地 .lrc 与在线歌词不该有任何行为差异。
 * 带时间轴就 synced，纯文本就按 unsynced 逐行展示。
 */
function localLyricToResult(content: string, track: Track, filePath: string): LyricResult | null {
  const checked = checkLyricFileContent(content)
  if (!checked.ok) return null
  const syncedLines = parseLrc(checked.content)
  const lines = syncedLines.length ? syncedLines : plainToLines(checked.content)
  if (!lines.length) return null
  return {
    lines,
    synced: syncedLines.length > 0,
    instrumental: false,
    trackName: track.title || '',
    artistName: track.artist || '',
    // sourceId 存文件路径：界面能显示「已用 xxx.lrc」，也便于用户核对
    sourceId: filePath,
    offset: 0,
  }
}

/**
 * v1.4.16-pre4：取本地歌词（手动导入优先，其次同目录同名）。
 *
 * 手动导入的优先级高于自动匹配：用户明确挑过一个文件，
 * 就不该被旁边恰好同名的 .lrc 顶掉。
 *
 * @returns 命中返回 result 与来源说明；未命中返回 null（调用方继续联网）
 */
export async function getLocalLyricForTrack(
  track: Track,
): Promise<{ result: LyricResult; filePath: string; imported: boolean } | null> {
  const api = platform.lyrics
  if (!api?.readLocal) return null

  // 1. 手动导入过的：缓存里存的就是解析结果，直接用
  const key = localLyricCacheKey(track)
  const imported = readCache()[key]
  if (imported?.status === 'ok') {
    return { result: applyLyricOffset(imported.result, track.id), filePath: imported.result.sourceId, imported: true }
  }

  // 2. 同目录同名自动匹配：只有本地曲目有本地路径
  if (!track.localPath) return null
  try {
    const file = await api.readLocal(track.localPath)
    if (!file?.content) return null
    const result = localLyricToResult(file.content, track, file.path)
    if (!result) return null
    // 自动匹配的也缓存：同一次会话里切歌来回不会反复读盘
    cacheOk(key, result)
    return { result: applyLyricOffset(result, track.id), filePath: file.path, imported: false }
  } catch {
    return null
  }
}

/**
 * v1.4.16-pre4：手动导入一个歌词文件并写入缓存。
 *
 * 本地曲目与 B 站视频共用：后者没有本地路径，只能走这条。
 * 返回导入结果供界面提示（成功几行 / 文件被拒的原因）。
 */
export async function importLocalLyricFile(
  track: Track,
): Promise<{ ok: true; lines: number; synced: boolean; filePath: string } | { ok: false; reason: string }> {
  const api = platform.lyrics
  if (!api?.pickLocal) return { ok: false, reason: '当前环境不支持选择文件' }

  let file: { content: string; path: string } | null = null
  try {
    file = await api.pickLocal()
  } catch {
    return { ok: false, reason: '读取文件失败' }
  }
  if (!file) return { ok: false, reason: '已取消' }

  const checked = checkLyricFileContent(file.content)
  if (!checked.ok) {
    return {
      ok: false,
      reason: checked.reason === 'binary' ? '这个文件看起来不是歌词文本' : '文件是空的',
    }
  }
  const result = localLyricToResult(checked.content, track, file.path)
  if (!result) return { ok: false, reason: '没有解析出歌词内容' }

  cacheOk(localLyricCacheKey(track), result)
  return { ok: true, lines: result.lines.length, synced: result.synced, filePath: file.path }
}

export async function getLyricForTrack(track: Track): Promise<LyricResult | null> {
  // v1.4.16-pre4：本地歌词优先于联网搜索——用户放进来的文件就是他要的结果
  const local = await getLocalLyricForTrack(track)
  if (local) return local.result

  const entry = readCache()[track.id]
  // v1.4.5：用户主动标记「不显示歌词」优先于自动匹配，永久生效、不发起网络搜索
  if (entry?.status === 'none') return noneLyricResult()
  // 缓存命中时也要应用偏移：缓存保存的是原始（未偏移）歌词，
  // 否则第二次及以后播放/桌面歌词会拿到未偏移的时间轴，导致偏移失效
  if (entry?.status === 'ok') return applyLyricOffset(entry.result, track.id)
  if (entry?.status === 'miss' && Date.now() - entry.ts < MISS_TTL) return null

  const candidate = await searchBestCandidate(track)
  if (!candidate) { cacheMiss(track.id); return null }

  // 按候选来源分派取词：QQ 走官方接口（带 songmid）并经 OIAPI 兜底，网易 / LRCLIB 走各自源
  const { content, translation } = await getLyricContent(candidate)
  const result = lyricToResult(candidate, content, translation)
  if (!result) { cacheMiss(track.id); return null }

  cacheOk(track.id, result)
  return applyLyricOffset(result, track.id)
}

/** v1.3.7 多源分页状态：QQ 按页码，网易按 offset，LRCLIB 一次性 */
export interface MultiSourceState {
  qqPage: number
  neteaseOffset: number
  lrclibDone: boolean
}

export const MULTI_PAGE_SIZE = 20

export function initialMultiSourceState(): MultiSourceState {
  return { qqPage: 1, neteaseOffset: 0, lrclibDone: false }
}

/**
 * 合并去重：按「歌名+歌手」归一化为键，先到先得。
 * 传入顺序即优先级（QQ → 网易 → LRCLIB），existing 在前保证已展示项稳定。
 */
export function mergeDedup(existing: LyricCandidate[], incoming: LyricCandidate[]): LyricCandidate[] {
  const out: LyricCandidate[] = []
  const seen = new Set<string>()
  for (const list of [existing, incoming]) {
    for (const c of list) {
      const key = `${norm(c.trackName)}|${norm(c.artistName)}`
      if (seen.has(key) || seen.has(c.id)) continue
      seen.add(key)
      seen.add(c.id)
      out.push(c)
    }
  }
  return out
}

/**
 * 多源搜索一轮（首搜或加载更多）。三源并发，任一源失败不影响其余。
 * 返回去重后完整列表 + 下一页状态 + 是否还有更多。
 */
export async function searchMultiSourceRound(
  query: string,
  existing: LyricCandidate[],
  state: MultiSourceState,
  size = MULTI_PAGE_SIZE,
): Promise<{ candidates: LyricCandidate[]; state: MultiSourceState; hasMore: boolean }> {
  const q = cleanTitle(query.trim())
  if (!q) return { candidates: existing, state, hasMore: false }

  const [qqRows, neRows, lcRows] = await Promise.all([
    oiSearch(q, size, state.qqPage),
    neteaseSearch(q, state.neteaseOffset, size),
    state.lrclibDone ? Promise.resolve([] as LyricCandidate[]) : lrclibSearch(q),
  ])

  const nextState: MultiSourceState = {
    qqPage: state.qqPage + 1,
    neteaseOffset: state.neteaseOffset + size,
    lrclibDone: true,
  }
  const merged = mergeDedup(existing, [...qqRows, ...neRows, ...lcRows])
  // 任一可翻页源返回满页则视为可能还有更多（LRCLIB 只一批）
  const hasMore = qqRows.length >= size || neRows.length >= size
  return { candidates: merged, state: nextState, hasMore }
}

export async function chooseLyricCandidate(trackId: string, record: LyricCandidate): Promise<LyricResult | null> {
  // v1.4.5：选中「不显示歌词」→ 永久标记该曲目无歌词，不发起任何取词请求
  if (record.id === NO_LYRIC_ID || record.source === 'none') {
    cacheNone(trackId)
    return noneLyricResult()
  }
  const { content, translation } = await getLyricContent(record)
  const result = lyricToResult(record, content, translation)
  if (result) cacheOk(trackId, result)
  return result ? applyLyricOffset(result, trackId) : null
}

/**
 * 将 LyricResult 格式化为 LRC 文本（含偏移）
 * 用于下载歌词文件
 */
export function formatLrc(result: LyricResult): string {
  const lines: string[] = []
  if (result.trackName) lines.push(`[ti:${result.trackName}]`)
  if (result.artistName) lines.push(`[ar:${result.artistName}]`)
  lines.push('[al:]')
  lines.push('[by:BiliMusic]')
  for (const line of result.lines) {
    if (line.time >= 0) {
      const min = Math.floor(line.time / 60)
      const sec = Math.floor(line.time % 60)
      const ms = Math.floor((line.time % 1) * 1000)
      lines.push(`[${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}]${line.text}`)
    } else {
      lines.push(line.text)
    }
  }
  return lines.join('\n')
}
