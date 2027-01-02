// v1.4.3-pre6 一键全量数据备份：负载收集 / .bmback 加密封装 / 合并恢复
//
// 文件格式（文本，便于走 WebDAV 字符串通道与文件对话框）：
//   第一行魔数  BiliMusic-Backup/v1
//   第二行      base64( 信封 JSON )
// 信封明文只含不含隐私的 meta（版本/导出时间/是否含账号），实际负载（含登录凭证、
// 用户名、各类数据）经 PBKDF2-SHA256 派生密钥后用 AES-256-GCM 加密为 ct。
// 口令不落盘、不存储：忘记即无法解密。

import type { AppSettings, AiSettings, DownloadRecord, Playlist, ThemeMode, Tombstone, Track } from '@/types'
import { platform } from '@/platform'
import {
  DEFAULT_APP_SETTINGS,
  DOWNLOADS_CHANGED_EVENT,
  FAVORITES_CHANGED_EVENT,
  PLAYLISTS_CHANGED_EVENT,
  SETTINGS_CHANGED_EVENT,
  loadAppSettings,
  loadDownloadRecords,
  loadFavoriteTombstones,
  loadFavoriteTracks,
  loadLocalDirs,
  loadLocalTracks,
  loadPlaylistTombstones,
  loadPlaylists,
  loadRecentTracks,
  saveAppSettings,
  saveDownloadRecords,
  saveFavoriteTombstones,
  saveFavoriteTracks,
  saveLocalDirs,
  saveLocalTracks,
  savePlaylistTombstones,
  savePlaylists,
  saveRecentTracks,
} from '@/utils/storage'
import { loadLyricOffsetMap, saveLyricOffsetMap } from '@/services/lyrics'
import { getNavInfo } from '@/services/bilibiliApi'
import { readStoredItemSync, writeStoredItem } from '@/utils/persistentStorage'
import { loadPlayStats, savePlayStatsRaw } from '@/utils/storage'
import { mergeItems } from '@/utils/sync'

// 歌词偏移合并：本地优先（与 sync.ts 内部逻辑一致，就近定义避免额外导出）
function mergeLyricOffsets(localMap: Record<string, number>, remoteMap?: Record<string, number>): Record<string, number> {
  const merged: Record<string, number> = { ...(remoteMap || {}) }
  for (const [k, v] of Object.entries(localMap)) merged[k] = v
  return merged
}

const MAGIC = 'BiliMusic-Backup/v1'
const FORMAT_VERSION = 1
const RECENT_EVENT = 'bilimusic:recent-changed'
const THEME_MODE_KEY = 'theme-mode'
export const THEME_CHANGED_EVENT = 'bilimusic:theme-changed'

// 与 useTheme 的 system 解析保持一致：system 取当前系统偏好
function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode !== 'system') return mode
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

const PBKDF2_ITERATIONS = 150000
const KEY_LENGTH = 256

export interface BackupAccount {
  dedeUserId: string
  sessdata: string
  biliJct: string
  ckMd5?: string
  username: string
  avatar: string
}

/**
 * v1.5.3：把备份里各种形态的账号字段统一成 BackupAccount。
 *
 * 历史/异形来源包括：
 * - 旧备份 account 是纯字符串（只记了 uid）；
 * - 字段大小写/命名不一致（uid / dedeUserId / dede_user_id / DedeUserID / mid，
 *   sessData / sessdata / SESSDATA，biliJct / bili_jct，ckMd5 / dedeCkMd5 / DedeUserID__ckMd5，
 *   uname / username / name，face / avatar）；
 * - payload.cookies 可能是一整串 Cookie 文本（SESSDATA=...; bili_jct=...）。
 *
 * 空字符串/纯空白视为缺省；一个可识别字段都没有时返回 null。
 */
function pickAccountString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const v = obj[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return String(v)
  }
  return ''
}

function parseCookiePairs(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of text.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k && v) out[k] = v
  }
  return out
}

export function normalizeBackupAccount(raw: unknown): BackupAccount | null {
  if (raw == null) return null
  if (typeof raw === 'string' || typeof raw === 'number') {
    const text = String(raw).trim()
    if (!text) return null
    // 整串 Cookie 文本（SESSDATA=...; bili_jct=...）按字段解析；否则视为旧格式纯 uid
    if (text.includes('=') && /(^|;\s*)[A-Za-z0-9_]+\s*=/.test(text)) {
      return normalizeBackupAccount(parseCookiePairs(text))
    }
    return { dedeUserId: text, sessdata: '', biliJct: '', ckMd5: '', username: '', avatar: '' }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const dedeUserId = pickAccountString(obj, [
    'dedeUserId', 'dede_user_id', 'dede_userid', 'DedeUserID', 'uid', 'UID', 'mid', 'userId', 'user_id', 'userIdStr',
  ])
  const sessdata = pickAccountString(obj, ['sessdata', 'sessData', 'SESSDATA', 'sess_data'])
  const biliJct = pickAccountString(obj, ['biliJct', 'bili_jct', 'BILI_JCT', 'csrf', 'csrfToken'])
  const ckMd5 = pickAccountString(obj, [
    'ckMd5', 'dedeCkMd5', 'DedeUserID__ckMd5', 'dede_ck_md5', 'ck_md5', 'dedeCkMD5',
  ])
  const username = pickAccountString(obj, ['username', 'uname', 'name', 'userName', 'user_name', 'nickname'])
  const avatar = pickAccountString(obj, ['avatar', 'face', 'avatarUrl', 'avatar_url', 'head_url', 'headUrl'])
  if (!dedeUserId && !sessdata && !biliJct && !ckMd5 && !username && !avatar) return null
  return { dedeUserId, sessdata, biliJct, ckMd5, username, avatar }
}

/**
 * v1.5.3：从整个备份负载里提取账号。
 *
 * 兼容账号字段落在 payload 别处（旧格式 payload.user / payload.cookies 等）或
 * account 只记了 uid、凭证在 cookies 里的情况：逐候选提取后按字段取第一个非空合并。
 */
export function extractBackupAccount(payload: unknown): BackupAccount | null {
  if (!payload || typeof payload !== 'object') return normalizeBackupAccount(payload)
  const p = payload as Record<string, unknown>
  const candidates: unknown[] = [
    p.account, p.cookies, p.cookie, p.user, p.userInfo, p.biliAccount, p.bilibili, p.auth, p,
  ]
  let merged: BackupAccount | null = null
  for (const candidate of candidates) {
    const acc = normalizeBackupAccount(candidate)
    if (!acc) continue
    if (!merged) { merged = { ...acc }; continue }
    merged.dedeUserId = merged.dedeUserId || acc.dedeUserId
    merged.sessdata = merged.sessdata || acc.sessdata
    merged.biliJct = merged.biliJct || acc.biliJct
    merged.ckMd5 = (merged.ckMd5 || '') || (acc.ckMd5 || '')
    merged.username = merged.username || acc.username
    merged.avatar = merged.avatar || acc.avatar
  }
  return merged
}

/** 备份里是否真的带有可恢复的登录凭证（以 SESSDATA 为准，UID 可缺省后补） */
export function hasBackupCredentials(account: BackupAccount | null | undefined): boolean {
  return !!normalizeBackupAccount(account)?.sessdata
}

export interface BackupPayload {
  app: 'biliMusic'
  type: 'backup'
  formatVersion: number
  exportedAt: string
  account: BackupAccount | null
  playlists: Playlist[]
  playlistTombstones: Tombstone[]
  favorites: Track[]
  favoriteTombstones: Tombstone[]
  recent: Track[]
  downloads: DownloadRecord[]
  lyricOffsets: Record<string, number>
  settings: AppSettings
  theme: ThemeMode
  /**
   * v1.4.11-pre3 AI Provider 配置（含 API 密钥）。
   * 用户明确要求「导出所有数据时一定要一并导出」，因此这里带上明文密钥——
   * 整个 .bmback 本身由用户口令经 PBKDF2+AES-GCM 加密，密钥落在密文负载里，
   * 与数据库口令同一保护级别，不额外降级。
   */
  aiConfig?: AiSettings | null
  /**
   * v1.4.13-pre4 补齐导出完整性：以下三项此前都没进备份，
   * 但都是用户实际产生的数据，换机后丢失会让「导出所有数据」名不副实。
   */
  /** 用户画像文件正文（userData/user-profile.md） */
  userProfileText?: string
  /** 播放行为统计（次数/时长/完成数），AI 听歌画像的数据源 */
  playStats?: Record<string, unknown>
  /** AI 学习信号（ai-learned.json），影响后续推荐/歌单/歌词 */
  aiLearned?: unknown
  /**
   * v1.4.14-pre10（用户第 2 项）：WorkBuddy 网页登录凭据。
   *
   * 此前只导出 aiConfig，而 WorkBuddy 的 accessToken 存在 userData/workbuddy.json、
   * 由系统 safeStorage 加密——换机后模型与区域还在，凭证却丢了，AI 一律 401。
   * 与 API 密钥同一处理口径：明文落在 AES-256-GCM 密文负载内，保护级别不降级。
   */
  workbuddyCredential?: WorkBuddyBackupCredential | null
  /**
   * Trae 中国版凭据（userData/trae.json，由主进程 safeStorage 加密）。
   * 与 WorkBuddy 凭据同口径：明文只落在 .bmback 的 AES-256-GCM 密文负载内，
   * 恢复时由主进程用本机 safeStorage 重新加密落盘。
   */
  traeCredential?: TraeBackupCredential | null
  /**
   * v1.4.16-pre3：本地音乐索引（`bilimusic_local_tracks`）。
   *
   * 此前备份不含本地曲库，跨机恢复后歌单/我喜欢里带 localPath 的条目
   * 全部指向不存在的路径，本地页则是空的——用户看到的「导出所有数据」
   * 缺了一整块自己产出的数据。这里只带**索引**，不带音频文件本身：
   * 备份体积不因几百首曲目膨胀，恢复后由既有口径提示「文件已丢失」。
   */
  localTracks?: Track[]
  /** 已导入过的目录列表（`bilimusic_local_dirs`），恢复后仍可一键重扫 */
  localDirs?: string[]
}

/** 备份里的 WorkBuddy 凭据（与主进程 WorkBuddyCredential 同形） */
export interface WorkBuddyBackupCredential {
  accessToken: string
  region: 'cn' | 'global'
  account?: string
  expiresAt?: number
}

/** 备份里的 Trae 中国版凭据（与 electron/trae.ts 的 TraeCredential 同形，仅中国版个人账号） */
export interface TraeBackupCredential {
  accessToken: string
  refreshToken?: string
  userId: string
  accountName?: string
  tenantId?: string
  host: string
  userRegion?: string
  expiresAtMs: number
  refreshExpiresAtMs?: number
  edition: 'cn'
  source: 'saved'
}

// 信封（base64 文件里编码的对象）；meta 明文，密文负载在 ct
interface Envelope {
  v: number
  meta: { formatVersion: number; exportedAt: string; hasAccount: boolean }
  salt: string // base64
  iv: string // base64
  iterations: number
  ct: string // base64（AES-GCM 密文，内含完整 BackupPayload JSON）
}

export interface BackupMeta {
  formatVersion: number
  exportedAt: string
  hasAccount: boolean
}

// ===== base64 工具（Uint8Array <-> 字符串，UTF-8 安全）=====
function bytesToB64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
// UTF-8 安全的 base64（信封 JSON 可能含非 ASCII 时间戳等）
function strToB64(str: string): string {
  return bytesToB64(new TextEncoder().encode(str))
}
function b64ToStr(b64: string): string {
  return new TextDecoder().decode(b64ToBytes(b64))
}

function subtle(): SubtleCrypto {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('当前环境不支持加密（Web Crypto 不可用）')
  }
  return crypto.subtle
}

async function deriveKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const enc = new TextEncoder()
  const baseKey = await subtle().importKey('raw', enc.encode(password) as unknown as BufferSource, 'PBKDF2', false, ['deriveKey'])
  return subtle().deriveKey(
    { name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: KEY_LENGTH },
    false,
    ['encrypt', 'decrypt'],
  )
}

// ===== 负载收集 =====

/**
 * v1.4.17-pre2：导出时「带什么、不带什么」。
 *
 * 此前 collectBackup 无条件收集全部数据，用户想把备份发给别人、或者只是
 * 换台机器搬歌单时，B 站 Cookie 与 AI 密钥也会一起被打包——一份本来就
 * 不该离开本机的数据。现在每一项都可单独关闭。
 *
 * 默认全开：不传 options 时行为与 v1.4.16 完全一致（既有调用方零改动）。
 */
export interface BackupSelection {
  /** B 站登录凭证（Cookie）。关掉后备份不含账号，导入侧也不会出现切换账号选项 */
  account: boolean
  /** 歌单与歌单墓碑 */
  playlists: boolean
  /** 我喜欢 */
  favorites: boolean
  /** 最近播放 */
  recent: boolean
  /** 下载记录 */
  downloads: boolean
  /** 歌词偏移 */
  lyricOffsets: boolean
  /** 应用设置与主题 */
  settings: boolean
  /** AI 配置（含 API 密钥） */
  aiConfig: boolean
  /** AI 画像正文 / 播放统计 / 学习信号 */
  aiProfile: boolean
  /** WorkBuddy 登录凭证 */
  workbuddyCredential: boolean
  /** Trae 中国版登录凭证 */
  traeCredential: boolean
  /** 本地音乐索引与已导入目录 */
  localMusic: boolean
}

/** 默认全选：保持 v1.4.16 的既有导出行为 */
export const DEFAULT_BACKUP_SELECTION: BackupSelection = {
  account: true,
  playlists: true,
  favorites: true,
  recent: true,
  downloads: true,
  lyricOffsets: true,
  settings: true,
  aiConfig: true,
  aiProfile: true,
  workbuddyCredential: true,
  traeCredential: true,
  localMusic: true,
}

/**
 * 只带「可安全分享」的部分：歌单、我喜欢、最近播放、下载记录、歌词偏移、设置。
 *
 * 不含账号、AI 密钥、WorkBuddy 凭证、画像与本地路径——这份备份可以发给别人，
 * 或者放进一个自己不信任的位置。
 */
export const SHAREABLE_BACKUP_SELECTION: BackupSelection = {
  account: false,
  playlists: true,
  favorites: true,
  recent: true,
  downloads: true,
  lyricOffsets: true,
  settings: true,
  aiConfig: false,
  aiProfile: false,
  workbuddyCredential: false,
  traeCredential: false,
  localMusic: false,
}

/** 规范化选择：缺省项按「开」处理，避免老调用方传入不完整对象时静默丢数据 */
export function normalizeBackupSelection(partial?: Partial<BackupSelection>): BackupSelection {
  if (!partial) return { ...DEFAULT_BACKUP_SELECTION }
  return { ...DEFAULT_BACKUP_SELECTION, ...partial }
}

/** 备份里是否含任何敏感项（用于导出前的隐私提示措辞与导入侧的「不含账号」判断） */
export function selectionHasSecrets(sel: BackupSelection): boolean {
  return sel.account || sel.aiConfig || sel.workbuddyCredential || sel.traeCredential || sel.aiProfile
}

/**
 * v1.4.17-pre2：这个负载里带了哪些项（按数据是否存在判断）。
 *
 * 用途有二：导入侧据此说明「这份备份含/不含账号」——不看 selection 而看实际负载，
 * 因为导出侧的选择最终就体现在负载字段有没有值上，而旧备份没有 selection 记录。
 */
export function describeBackupContents(payload: BackupPayload): string[] {
  const items: string[] = []
  // v1.5.3：按规范化后的账号判断（兼容旧格式字符串 uid / 凭证落在 payload.cookies 等）
  if (extractBackupAccount(payload)) items.push('B 站账号')
  if (payload.playlists?.length) items.push(`歌单 ${payload.playlists.length} 个`)
  if (payload.favorites?.length) items.push(`我喜欢 ${payload.favorites.length} 首`)
  if (payload.recent?.length) items.push(`最近播放 ${payload.recent.length} 首`)
  if (payload.downloads?.length) items.push(`下载记录 ${payload.downloads.length} 条`)
  if (payload.localTracks?.length || payload.localDirs?.length) items.push('本地曲库索引')
  if (payload.lyricOffsets && Object.keys(payload.lyricOffsets).length) items.push('歌词偏移')
  if (payload.aiConfig) items.push('AI 配置')
  if (payload.userProfileText || payload.playStats || payload.aiLearned) items.push('AI 画像与统计')
  if (payload.workbuddyCredential) items.push('WorkBuddy 凭证')
  if (payload.traeCredential) items.push('Trae 中国版凭证')
  return items
}

export async function collectBackup(options?: Partial<BackupSelection>): Promise<BackupPayload> {
  const sel = normalizeBackupSelection(options)
  let account: BackupAccount | null = null
  if (sel.account) try {
    const cookies = await platform.auth?.getCookies?.()
    let cachedUser: { username?: string; avatar?: string } = {}
    try {
      const raw = localStorage.getItem('bilimusic_user')
      if (raw) cachedUser = JSON.parse(raw)
    } catch { /* ignore */ }
    /*
     * v1.5.3：只要拿到 SESSDATA 就写入账号，不再要求 isLoggedIn/dedeUserId。
     * 之前一旦后端没给出 dedeUserId，备份里 account 就是 null，导入侧误报「不含账号」；
     * UID 缺失时 restoreBackupAccount 会用 SESSDATA 调 nav 接口补全。
     */
    if (cookies?.sessdata) {
      account = {
        dedeUserId: cookies.dedeUserId || '',
        sessdata: cookies.sessdata || '',
        biliJct: cookies.biliJct || '',
        ckMd5: cookies.dedeCkMd5 || '',
        username: cachedUser.username || '',
        avatar: cachedUser.avatar || '',
      }
    }
  } catch { /* 无主进程 Cookie 能力时，账号项留空 */ }

  /*
   * v1.4.17-pre2：逐项按选择收集。
   *
   * 被关掉的项一律写成「空值」而不是留 undefined——applyBackup 对空数组是
   * 「并集合并」（本地数据不受影响），对 null/undefined 是「跳过」，
   * 两种写法都安全；统一成空值让负载形状保持稳定，便于调试与将来的迁移。
   */
  return {
    app: 'biliMusic',
    type: 'backup',
    formatVersion: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    account: sel.account ? account : null,
    playlists: sel.playlists ? loadPlaylists() : [],
    playlistTombstones: sel.playlists ? loadPlaylistTombstones() : [],
    favorites: sel.favorites ? loadFavoriteTracks() : [],
    favoriteTombstones: sel.favorites ? loadFavoriteTombstones() : [],
    recent: sel.recent ? loadRecentTracks() : [],
    downloads: sel.downloads ? loadDownloadRecords() : [],
    lyricOffsets: sel.lyricOffsets ? loadLyricOffsetMap() : {},
    // 设置与主题同属一项：只带主题却不带设置没有意义，反之亦然
    settings: sel.settings ? loadAppSettings() : ({ ...DEFAULT_APP_SETTINGS } as AppSettings),
    theme: sel.settings
      ? ((readStoredItemSync(THEME_MODE_KEY) as ThemeMode) || 'system')
      : 'system',
    // AI 配置随备份一并导出（用户明确要求）。取不到就置 null，不让备份因它失败。
    aiConfig: sel.aiConfig ? await loadAiConfigForBackup() : null,
    // v1.4.13-pre4 导出完整性：画像文件、播放统计、学习信号
    userProfileText: sel.aiProfile ? await loadProfileTextForBackup() : '',
    playStats: sel.aiProfile ? (loadPlayStats() as unknown as Record<string, unknown>) : undefined,
    aiLearned: sel.aiProfile ? await loadLearnedForBackup() : null,
    // v1.4.14-pre10：WorkBuddy 凭证随备份一并导出（用户第 2 项）
    workbuddyCredential: sel.workbuddyCredential ? await loadWorkBuddyCredentialForBackup() : null,
    // Trae 中国版凭据同口径：只在当前 AI 来源为 trae 时导出，取不到为 null
    traeCredential: sel.traeCredential ? await loadTraeCredentialForBackup() : null,
    // v1.4.16-pre3：本地音乐索引与目录，见 BackupPayload 里的说明
    localTracks: sel.localMusic ? loadLocalTracks() : [],
    localDirs: sel.localMusic ? loadLocalDirs() : [],
  }
}

/**
 * v1.4.14-pre10：备份用的 WorkBuddy 凭证读取。
 *
 * 只在「当前 AI 用的是 WorkBuddy」时导出：走 OpenAI 兼容 Provider 的用户
 * 没有这份凭证，带上只会让备份多一份与本人无关的账号令牌。
 * 读不到一律返回 null——备份是「能导出多少算多少」。
 */
async function loadWorkBuddyCredentialForBackup(): Promise<WorkBuddyBackupCredential | null> {
  try {
    if (!platform.workbuddy?.savedCredential) return null
    const cfg = platform.aiConfig ? await platform.aiConfig.get().catch(() => null) : null
    if (cfg && cfg.source !== 'workbuddy') return null
    const cred = await platform.workbuddy.savedCredential()
    if (!cred?.accessToken) return null
    return {
      accessToken: cred.accessToken,
      region: cred.region === 'global' ? 'global' : 'cn',
      account: cred.account,
      expiresAt: cred.expiresAt,
    }
  } catch {
    return null
  }
}

/**
 * 备份用的 Trae 中国版凭据读取：只在「当前 AI 来源是 trae」时导出。
 * 与 WorkBuddy 同口径——读不到一律返回 null，不让备份因它失败。
 */
async function loadTraeCredentialForBackup(): Promise<TraeBackupCredential | null> {
  try {
    if (!platform.trae?.savedCredential) return null
    const cfg = platform.aiConfig ? await platform.aiConfig.get().catch(() => null) : null
    if (cfg && cfg.source !== 'trae') return null
    const cred = await platform.trae.savedCredential()
    if (!cred?.accessToken) return null
    return {
      accessToken: cred.accessToken,
      ...(cred.refreshToken ? { refreshToken: cred.refreshToken } : {}),
      userId: cred.userId || '',
      ...(cred.accountName ? { accountName: cred.accountName } : {}),
      ...(cred.tenantId ? { tenantId: cred.tenantId } : {}),
      host: cred.host || '',
      ...(cred.userRegion ? { userRegion: cred.userRegion } : {}),
      expiresAtMs: cred.expiresAtMs || 0,
      ...(cred.refreshExpiresAtMs ? { refreshExpiresAtMs: cred.refreshExpiresAtMs } : {}),
      edition: 'cn',
      source: 'saved',
    }
  } catch {
    return null
  }
}

/** 画像文件正文；非桌面平台或读不到返回空串 */
async function loadProfileTextForBackup(): Promise<string> {
  try {
    if (!platform.userProfile) return ''
    const r = await platform.userProfile.read()
    return r?.text || ''
  } catch {
    return ''
  }
}

/** AI 学习信号；读不到返回 null */
async function loadLearnedForBackup(): Promise<unknown> {
  try {
    if (!platform.userProfile) return null
    return await platform.userProfile.getLearned()
  } catch {
    return null
  }
}

/**
 * v1.4.11-pre3：备份用的 AI 配置读取。
 * 非桌面平台（无 aiConfig capability）返回 null；主进程读失败也降级为 null，
 * 备份是「能导出多少算多少」，不能因为一个可选能力整体失败。
 */
async function loadAiConfigForBackup(): Promise<AiSettings | null> {
  try {
    if (!platform.aiConfig) return null
    const cfg = await platform.aiConfig.get()
    // 空配置不入备份，避免导入时用空值覆盖已填好的设置
    if (!cfg.baseUrl && !cfg.apiKey && !cfg.model) return null
    return cfg
  } catch {
    return null
  }
}

// ===== 加密封装：负载 -> .bmback 文本 =====
export async function buildBackupFile(payload: BackupPayload, password: string): Promise<string> {
  if (!password) throw new Error('请设置备份口令')
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(password, salt, PBKDF2_ITERATIONS)
  const plain = new TextEncoder().encode(JSON.stringify(payload))
  const ctBuf = await subtle().encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    plain as unknown as BufferSource,
  )

  const envelope: Envelope = {
    v: FORMAT_VERSION,
    // v1.5.3：hasAccount 与 collectBackup 口径一致——只要带 SESSDATA 就算含账号
    meta: {
      formatVersion: payload.formatVersion,
      exportedAt: payload.exportedAt,
      hasAccount: hasBackupCredentials(payload.account),
    },
    salt: bytesToB64(salt),
    iv: bytesToB64(iv),
    iterations: PBKDF2_ITERATIONS,
    ct: bytesToB64(new Uint8Array(ctBuf)),
  }
  return `${MAGIC}\n${strToB64(JSON.stringify(envelope))}`
}

function parseEnvelope(fileText: string): Envelope {
  const lines = fileText.trim().split('\n')
  if (lines.length < 2 || lines[0].trim() !== MAGIC) {
    throw new Error('文件格式不正确，不是有效的 BiliMusic 备份文件')
  }
  let env: Envelope
  try {
    env = JSON.parse(b64ToStr(lines[1].trim())) as Envelope
  } catch {
    throw new Error('文件已损坏，无法解析')
  }
  if (!env || env.v !== FORMAT_VERSION || !env.ct || !env.salt || !env.iv) {
    throw new Error('备份文件版本不受支持或已损坏')
  }
  return env
}

// ===== 解析信封（不解密，仅取明文 meta 供 UI 展示）=====
export function readBackupMeta(fileText: string): BackupMeta {
  return parseEnvelope(fileText).meta
}

// ===== 解密：.bmback 文本 -> 负载 =====
export async function decryptBackup(fileText: string, password: string): Promise<BackupPayload> {
  const env = parseEnvelope(fileText)
  const salt = b64ToBytes(env.salt)
  const iv = b64ToBytes(env.iv)
  const key = await deriveKey(password, salt, env.iterations || PBKDF2_ITERATIONS)
  let plainBuf: ArrayBuffer
  try {
    plainBuf = await subtle().decrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      key,
      b64ToBytes(env.ct) as unknown as BufferSource,
    )
  } catch {
    throw new Error('口令错误或文件已损坏')
  }
  const payload = JSON.parse(new TextDecoder().decode(plainBuf)) as BackupPayload
  if (payload?.type !== 'backup' || !Array.isArray(payload.playlists)) {
    throw new Error('备份内容不完整或版本不受支持')
  }
  return payload
}

// ===== 合并恢复：负载 -> 本地存储（账号交由调用方按策略处理）=====
export interface ApplyResult {
  playlists: number
  favorites: number
  recent: number
  downloads: number
  /** v1.4.16-pre3：本地曲库合并后的条目数（备份里有本地索引时才 > 0） */
  localTracks?: number
}

export function applyBackup(payload: BackupPayload): ApplyResult {
  // 歌单：mergeItems 处理增删（updatedAt 为版本，墓碑防复活）→ 再对存留歌单做曲项目录级合并
  const localPl = loadPlaylists()
  const plMerge = mergeItems<Playlist>(
    localPl, payload.playlists || [],
    loadPlaylistTombstones(), payload.playlistTombstones || [],
    (p) => p.id, (p) => p.updatedAt,
  )
  const playlists = mergePlaylistTracks(plMerge.items, localPl, payload.playlists || [])
  savePlaylists(playlists)
  savePlaylistTombstones(plMerge.tombstones)

  // 我喜欢：mergeItems（likedAt 为版本，墓碑防复活）
  const localFav = loadFavoriteTracks()
  const favMerge = mergeItems<Track>(
    localFav, payload.favorites || [],
    loadFavoriteTombstones(), payload.favoriteTombstones || [],
    (t) => t.id, (t) => t.likedAt || t.addedAt || '',
  )
  const favorites = favMerge.items.slice(0, 2000)
  saveFavoriteTracks(favorites)
  saveFavoriteTombstones(favMerge.tombstones)

  // 最近播放：按 id 并集去重（备份在前，保留更近语义），截断 50
  const recent = dedupeById([...(payload.recent || []), ...loadRecentTracks()], 50)
  saveRecentTracks(recent)

  // 下载记录：按 id 并集、downloadedAt 倒序、截断 200
  const downloads = dedupeById([...(payload.downloads || []), ...loadDownloadRecords()], 200)
    .sort((a, b) => ((b.downloadedAt || '') > (a.downloadedAt || '') ? 1 : -1))
  saveDownloadRecords(downloads)

  /*
   * 本地音乐索引（v1.4.16-pre3）：按 localPath 并集合并，本机条目优先。
   *
   * 只搬索引不搬音频：跨机恢复后这些条目指向的路径多半不存在，
   * 播放时按既有口径提示「文件已丢失」并停下（localPlayback 的验收口径），
   * 比整库静默消失更接近用户预期——至少看得见自己导入过什么。
   * 目录列表同理并集：换机后路径不同，留着可让用户自行移除或重选。
   */
  const backupLocal = Array.isArray(payload.localTracks) ? payload.localTracks : []
  if (backupLocal.length > 0) {
    const byPath = new Map<string, Track>()
    for (const t of loadLocalTracks()) {
      if (t.localPath) byPath.set(t.localPath.toLowerCase(), t)
    }
    for (const t of backupLocal) {
      if (!t?.localPath) continue
      const key = t.localPath.toLowerCase()
      if (!byPath.has(key)) byPath.set(key, t)
    }
    saveLocalTracks([...byPath.values()])
  }
  if (Array.isArray(payload.localDirs) && payload.localDirs.length > 0) {
    const merged = [...new Set([...loadLocalDirs(), ...payload.localDirs])]
    saveLocalDirs(merged)
  }

  // 歌词偏移：本地优先合并
  saveLyricOffsetMap(mergeLyricOffsets(loadLyricOffsetMap(), payload.lyricOffsets))

  // 设置：整份覆盖（导入确认框已明示），与默认值合并防字段缺失
  saveAppSettings({ ...DEFAULT_APP_SETTINGS, ...(payload.settings || {}) } as AppSettings)

  // v1.4.11-pre3 AI 配置：备份里有就写回主进程（密钥重新经 safeStorage 加密落盘）。
  // applyBackup 是同步函数，这里只能 fire-and-forget；写失败不阻断整体恢复——
  // AI 是可选能力，用户可稍后在设置页重填密钥。
  if (payload.aiConfig && platform.aiConfig) {
    void platform.aiConfig.set(payload.aiConfig).catch(() => {})
  }

  // v1.4.13-pre4 恢复完整性：播放统计整份写回；画像与学习信号交给主进程
  if (payload.playStats && typeof payload.playStats === 'object') {
    try {
      savePlayStatsRaw(payload.playStats as Record<string, never>)
    } catch {
      /* ignore */
    }
  }
  if (payload.userProfileText !== undefined && platform.userProfile) {
    void platform.userProfile.writeText?.(payload.userProfileText).catch(() => {})
  }
  if (payload.aiLearned && platform.userProfile) {
    void platform.userProfile.setLearned?.(payload.aiLearned).catch(() => {})
  }
  /*
   * v1.4.14-pre10（用户第 2 项）：WorkBuddy 凭证写回。
   *
   * 主进程会用系统 safeStorage 重新加密落盘（saveCredential 内），
   * 因此备份里是明文、磁盘上仍是密文，与 AI 密钥同一口径。
   * 与 applyBackup 其余部分一样 fire-and-forget：凭证写失败不该让整次恢复失败。
   */
  if (payload.workbuddyCredential?.accessToken && platform.workbuddy?.saveCredential) {
    void platform.workbuddy.saveCredential(payload.workbuddyCredential).catch(() => {})
  }
  // Trae 中国版凭据写回：主进程 saveCredential 会校验仅中国版个人账号并用 safeStorage 重新加密
  if (payload.traeCredential?.accessToken && platform.trae?.saveCredential) {
    void platform.trae.saveCredential(payload.traeCredential).catch(() => {})
  }

  // 深浅色模式：写回存储并即时应用到 DOM（v1.4.3-pre7 修复：主题此前未纳入备份）
  if (payload.theme) {
    const mode: ThemeMode = payload.theme
    localStorage.setItem(THEME_MODE_KEY, mode)
    void writeStoredItem(THEME_MODE_KEY, mode)
    document.documentElement.setAttribute('data-theme', resolveTheme(mode))
    window.dispatchEvent(new CustomEvent(THEME_CHANGED_EVENT))
  }

  // 触发各页刷新事件
  window.dispatchEvent(new CustomEvent(PLAYLISTS_CHANGED_EVENT))
  window.dispatchEvent(new CustomEvent(FAVORITES_CHANGED_EVENT))
  window.dispatchEvent(new CustomEvent(DOWNLOADS_CHANGED_EVENT))
  window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT))
  window.dispatchEvent(new CustomEvent(RECENT_EVENT))

  return {
    playlists: playlists.length,
    favorites: favorites.length,
    recent: recent.length,
    downloads: downloads.length,
    localTracks: backupLocal.length > 0 ? loadLocalTracks().length : 0,
  }
}

// ===== 账号恢复（v1.4.3-pre7；v1.5.3 支持缺 UID 时用 SESSDATA 查 nav 补全）=====
// 把备份里的 B 站登录凭证写回 defaultSession，并主动跑一遍正常登录链路的验证。
// 验证优先走平台代理通道（Electron 主进程 net.fetch / Rust 侧带 Cookie，避免渲染层
// 跨域与风控 HTML），平台无代理时退回渲染层 getNavInfo（credentials:include）。
export interface RestoreAccountResult {
  ok: boolean
  loginVerified: boolean
  message?: string
  uname?: string
  face?: string
  /** 恢复/补全后的账号 UID（缺 UID 时来自 nav 接口的 data.mid） */
  dedeUserId?: string
  /** 是否由 nav 接口补全了备份里缺失的 UID */
  uidResolved?: boolean
}

interface RestoreNavInfo {
  isLogin?: boolean
  mid?: number | string
  uname?: string
  face?: string
}

async function fetchNavForRestore(): Promise<RestoreNavInfo | null> {
  const fetchJson = platform.biliRequest?.fetchBiliJson
  if (fetchJson) {
    try {
      const nav = (await fetchJson('/x/web-interface/nav')) as RestoreNavInfo | null
      if (nav && typeof nav === 'object') return nav
    } catch { /* 代理通道失败时再试渲染层通道 */ }
  }
  try {
    const nav = (await getNavInfo()) as unknown as RestoreNavInfo
    return nav && typeof nav === 'object' ? nav : null
  } catch {
    return null
  }
}

function cacheBackupUser(uname: string, face: string): void {
  try {
    localStorage.setItem('bilimusic_user', JSON.stringify({ username: uname, avatar: face }))
  } catch { /* ignore */ }
}

export async function restoreBackupAccount(account: BackupAccount | null): Promise<RestoreAccountResult> {
  // v1.5.3：先规范化（兼容旧字段名/纯 uid 字符串），只要求 SESSDATA 存在
  const acc = normalizeBackupAccount(account)
  if (!acc || !acc.sessdata) {
    return { ok: false, loginVerified: false, message: '备份中不含可用的登录凭证（缺少 SESSDATA）' }
  }
  const setCookies = platform.auth?.setCookies
  if (!setCookies) {
    return { ok: false, loginVerified: false, message: '当前环境不支持写入登录凭证' }
  }
  let uid = acc.dedeUserId

  /*
   * v1.5.3：备份有 SESSDATA 但没记录 UID 时，先只写 SESSDATA/bili_jct，
   * 再用 nav 接口的 data.mid 补出 UID，最后补写完整 Cookie（含 DedeUserID）。
   * 注意：这一步依赖后端放宽 setCookies 校验（Electron/Rust 均已支持仅凭 SESSDATA 写入）；
   * 老后端会返回失败，此时给出明确提示，而不是误报「备份不含账号」。
   */
  if (!uid) {
    const probe = await setCookies({
      sessdata: acc.sessdata,
      biliJct: acc.biliJct,
      dedeUserId: '',
      dedeCkMd5: acc.ckMd5 || '',
    })
    if (!probe?.success) {
      return {
        ok: false,
        loginVerified: false,
        message: `备份包含账号但未记录账号 UID，且当前版本不支持仅凭 SESSDATA 写入登录凭证${probe?.message ? `（${probe.message}）` : ''}；请更新到最新版本，或在 B 站重新登录后重新导出备份`,
      }
    }
    const nav = await fetchNavForRestore()
    const mid = nav?.mid != null ? String(nav.mid) : ''
    if (!nav?.isLogin || !mid) {
      return {
        ok: true,
        loginVerified: false,
        message: '已用备份的 SESSDATA 写入凭证，但未能从 B 站取得账号 UID（Cookie 可能已失效或网络异常），请重新登录后再试',
      }
    }
    uid = mid
    const res = await setCookies({
      sessdata: acc.sessdata,
      biliJct: acc.biliJct,
      dedeUserId: uid,
      dedeCkMd5: acc.ckMd5 || '',
    })
    if (!res?.success) {
      return { ok: false, loginVerified: false, message: res?.message || '补全账号 UID 后写入登录凭证失败' }
    }
    const uname = nav.uname || acc.username
    const face = nav.face || acc.avatar
    cacheBackupUser(uname, face)
    return { ok: true, loginVerified: true, uname, face, dedeUserId: uid, uidResolved: true }
  }

  const res = await setCookies({
    sessdata: acc.sessdata,
    biliJct: acc.biliJct,
    dedeUserId: uid,
    dedeCkMd5: acc.ckMd5 || '',
  })
  if (!res?.success) {
    return { ok: false, loginVerified: false, message: res?.message || '写入登录凭证失败' }
  }
  // 写入成功≠登录生效，用 nav 接口实际验证
  const nav = await fetchNavForRestore()
  if (nav?.isLogin) {
    const uname = nav.uname || acc.username
    const face = nav.face || acc.avatar
    cacheBackupUser(uname, face)
    return { ok: true, loginVerified: true, uname, face, dedeUserId: uid }
  }
  if (nav) {
    return { ok: true, loginVerified: false, message: '凭证已写入，但 B 站未确认登录（Cookie 可能已失效，需重新登录）' }
  }
  return { ok: true, loginVerified: false, message: '凭证已写入，验证登录态时请求未通过（网络/风控或 Cookie 失效），若异常请重新登录' }
}

// mergeItems 已决定存留哪些歌单 id；这里对这些存留歌单把本地与备份的同 id 曲项目录做并集合并
function mergePlaylistTracks(survivors: Playlist[], local: Playlist[], remote: Playlist[]): Playlist[] {
  const map = new Map<string, Playlist>()
  for (const p of [...local, ...remote]) {
    const ex = map.get(p.id)
    if (!ex) { map.set(p.id, { ...p, tracks: [...(p.tracks || [])] }); continue }
    const tracks = dedupeTracksById([...ex.tracks, ...(p.tracks || [])])
    const newer = new Date(p.updatedAt) > new Date(ex.updatedAt) ? p : ex
    map.set(p.id, { ...newer, tracks })
  }
  return survivors.map((s) => map.get(s.id) || s)
}

function dedupeTracksById(tracks: Track[]): Track[] {
  const byId = new Map<string, Track>()
  for (const t of tracks) {
    if (!t || !t.id) continue
    const cur = byId.get(t.id)
    if (!cur || (t.addedAt || '') >= (cur.addedAt || '')) byId.set(t.id, t)
  }
  return [...byId.values()].sort((a, b) => ((b.addedAt || '') > (a.addedAt || '') ? 1 : -1))
}

function dedupeById<T extends { id?: string }>(list: T[], limit: number): T[] {
  const byId = new Map<string, T>()
  for (const item of list) {
    if (!item || !item.id || byId.has(item.id)) continue
    byId.set(item.id, item)
  }
  return [...byId.values()].slice(0, limit)
}
