/**
 * WorkBuddy 接入（国内版 / 国际版），对齐上游 dsh-connect-workbuddy v5.43.4。
 *
 * 实现参考 github.com/dingminhua/dsh-connect-workbuddy（MIT，作者 dingminhua）：
 * - 区域基址：国内 https://www.codebuddy.cn（聊天走 copilot.tencent.com），
 *   国际 https://www.workbuddy.ai（凭据域是 codebuddy.ai 时走 www.codebuddy.ai）
 * - 登录：auth/state（POST + ?platform=workbuddy）→ auth/token 轮询换凭据，
 *   这两个挂在 /v2/plugin 下；随后 GET /v2/plugin/account（失败回退
 *   /v2/plugin/login/account）补账号资料，再不行从 JWT 声明兜底
 * - 模型目录：裸 /v3/config，必须以 App 的 UA 读；国际版再以 CLI UA 读一次并合并；
 *   国内版失败回退 /v2/enterprises/personal/models
 * - 本地凭据：桌面端把登录态写在 ~/.workbuddy/auth（5.13+）与
 *   CodeBuddyExtension/Data/Public/auth 下的 workbuddy-desktop.info /
 *   workbuddy-desktop-ai.info 及同目录时间戳备份；Windows 版把 token 存成
 *   {$wbEncrypted:1, envelope} 的加密字段，必须借桌面端自己的原生模块取密钥解密
 * - chat：/v2/chat/completions，强制 stream:true、system 头、对话身份三元组，
 *   读取 SSE（兼容裸 NDJSON 行）里的 content 与 reasoning_content 等思考字段
 * - 积分：POST /v2/billing/meter/get-user-resource（企业账号走
 *   /billing/meter/get-enterprise-user-usage），只统计 credits 容量包
 * - 凭据持久化：userData/workbuddy.json，safeStorage 加密的 `enc`（access token）
 *   与 `refreshEnc`（refresh token），可刷新的 plugin 凭据走 /v2/plugin/auth/token/refresh
 *
 * 本文件只实现「取凭据 + 列模型 + 发一次 chat + 查积分」——不搬插件的账号池调度、
 * 猫猫旅行、DSH 0.4 适配、图片/视频等能力；BiliMusic 只需要把 WorkBuddy 当成
 * 一个模型来源。对外 10 个 wb:* 通道与 preload 的 workbuddy 对象保持兼容。
 */

import { app, ipcMain, shell } from 'electron'
import { promises as fs, existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { createDecipheriv, createHash, randomUUID } from 'crypto'
import { execFile, execFileSync } from 'child_process'
import path from 'path'
import os from 'os'

export type WorkBuddyRegion = 'cn' | 'global'

/** 区域基址（与插件 upstream.ts / oauth.ts 一致） */
const REGION_BASE: Record<WorkBuddyRegion, string> = {
  cn: 'https://www.codebuddy.cn',
  global: 'https://www.workbuddy.ai',
}

/**
 * 网页登录（auth/state、auth/token）挂在 /v2/plugin 下；模型目录与对话**不在**这个前缀里。
 * 实测：带 /v2/plugin 前缀的 v3/config → 404 Route Not Found，裸 /v3/config → 200。
 */
const API_PREFIX = '/v2/plugin'

const CN_CHAT_BASE = 'https://copilot.tencent.com'
const CN_BILLING_BASE = 'https://www.codebuddy.cn'
const GLOBAL_BASE = 'https://www.workbuddy.ai'
const GLOBAL_CODEBUDDY_BASE = 'https://www.codebuddy.ai'

/** 对话网关。国内版聊天走 copilot.tencent.com，不是 codebuddy.cn（实测 401 vs 200） */
const CHAT_BASE: Record<WorkBuddyRegion, string> = {
  cn: CN_CHAT_BASE,
  global: GLOBAL_BASE,
}

const GLOBAL_CONFIG_PATH = '/v3/config'
const MODELS_CATALOG_PATH = '/v2/enterprises/personal/models'

/**
 * 读模型目录必须用 App 自己的客户端身份。
 * /v3/config 按 UA 里的客户端通道裁剪答案：CLI 通道不发布 modelPromotions / modelTiers，
 * 且模型名册是 App 通道的子集。
 */
const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'
/** 国际版网关的 App 通道 UA（WorkBuddy/<version>，不带 CLI 段） */
const APP_CHANNEL_UA = 'WorkBuddy/5.8.3'
/** CLI 通道 UA（chat 契约与目录读取共用同一字符串，但用途分开） */
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'
const CATALOG_CLI_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'
/** 从 PRODUCT_UA 解析出的 App 版本（X-IDE-Version 与 UA 保持一致） */
const APP_VERSION = PRODUCT_UA.match(/WorkBuddy\/([^\s]+)/u)?.[1] ?? '5.8.3'

const WORKBUDDY_FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.'
const PRIVATE_DATA_HEADER = 'X-Private-Data'
const PRIVATE_DATA_CACHE_MS = 30_000

const ROUTER_MODEL_IDS: ReadonlySet<string> = new Set(['auto', 'default-model'])

/** 已实测拒绝 reasoning_effort:"off" 的模型（off-thinking.ts 的同一份表） */
const REFUSES_OFF_MODEL_IDS: ReadonlySet<string> = new Set([
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-sg',
  'deepseek-v4-pro',
  'primary-model',
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gemini-3.5-flash',
])

/** 刷新窗口：上限 5 天，且不超过 token 自身寿命的 25%（对齐 auth.ts） */
const CREDENTIAL_REFRESH_MARGIN_MS = 5 * 24 * 60 * 60 * 1000
const CREDENTIAL_REFRESH_MARGIN_RATIO = 0.25
const AT_REST_KEY_FAILURE_TTL_MS = 60_000

/**
 * 模型静态回落表（取自插件 catalog.ts 的 2026-12-10 快照；线上会刷新覆盖）。
 * 只保留 id / name 两个字段，供 BiliMusic 的模型下拉使用。
 */
export const FALLBACK_MODELS: Record<WorkBuddyRegion, { id: string; name: string }[]> = {
  cn: [
    { id: 'hy4std', name: 'Hy4' },
    { id: 'hy4flash-free', name: 'Hy4 flash' },
    { id: 'hy4flash', name: 'Hy4 flash' },
    { id: 'minimax-m4', name: 'MiniMax-M4' },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
    { id: 'glm-5.4', name: 'GLM-5.4' },
    { id: 'glm-5.3', name: 'GLM-5.3' },
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
    { id: 'glm-5.2', name: 'GLM-5.2' },
    { id: 'space-bunny', name: 'Space-Bunny' },
    { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash' },
    { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro' },
    { id: 'kimi-k3-1', name: 'Kimi-K3' },
    { id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview' },
    { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
    { id: 'step-5', name: 'Step-5' },
    { id: 'mimo-v2.6-pro', name: 'Xiaomi MiMo-V2.6-Pro' },
  ],
  global: [
    { id: 'fast-model', name: 'Fast' },
    { id: 'balanced-model', name: 'Balanced' },
    { id: 'primary-model', name: 'Primary' },
    { id: 'hy4-preview', name: 'Hy4 Preview' },
    { id: 'hy3', name: 'Hy3' },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
    { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek-V4.1-Flash' },
    { id: 'gpt-6-astra', name: 'GPT-6-Astra' },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' },
    { id: 'gpt-6-sol', name: 'GPT-6-Sol' },
    { id: 'gpt-6-luna', name: 'GPT-6-Luna' },
    { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol' },
    { id: 'gpt-5.6-terra', name: 'GPT-5.6-Terra' },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna' },
    { id: 'gpt-5.5', name: 'GPT-5.5' },
    { id: 'gpt-5.4', name: 'GPT-5.4' },
    { id: 'grok-4.7', name: 'Grok-4.7' },
    { id: 'gemini-3.8-flash', name: 'Gemini-3.8-Flash' },
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
    { id: 'glm-5.3', name: 'GLM-5.3' },
    { id: 'glm-5.2', name: 'GLM-5.2' },
    { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash' },
    { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro' },
    { id: 'kimi-k3.1-pro-highspeed', name: 'Kimi-K3.1-Pro-Highspeed' },
    { id: 'kimi-k3', name: 'Kimi-K3' },
    { id: 'max-model', name: 'Max' },
    { id: 'hy4std', name: 'Hy4' },
    { id: 'hy4flash', name: 'Hy4 flash' },
    { id: 'hy4flash-free', name: 'Hy4 flash' },
    { id: 'minimax-m4', name: 'MiniMax-M4' },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1-Terra' },
    { id: 'gemini-4-hydrogen', name: 'Gemini-4-Hydrogen' },
    { id: 'gemini-4-argon', name: 'Gemini-4-Argon' },
    { id: 'glm-5.4', name: 'GLM-5.4' },
    { id: 'step-5', name: 'Step-5' },
  ],
}

export interface WorkBuddyCredential {
  accessToken: string
  /** 凭据归属区域 */
  region: WorkBuddyRegion
  /** 账号标识（展示名：displayName > enterpriseUserName > nickname > uin > uid），仅用于展示 */
  account?: string
  /** 过期时间（epoch ms），0 表示未知 */
  expiresAt?: number
  /** v5.43.4 对齐：refresh token（仅 plugin 来源的凭据可刷新） */
  refreshToken?: string
  /** refresh token 过期时间（epoch ms） */
  refreshExpiresAt?: number
  /** 登录域（决定国际版网关是 workbuddy.ai 还是 codebuddy.ai，以及区域判定） */
  domain?: string
  uid?: string
  uin?: string
  enterpriseId?: string
  nickname?: string
  displayName?: string
  enterpriseUserName?: string
  /** token 最近签发时间（epoch ms，来自 auth.lastRefreshTime 或 JWT iat） */
  lastRefreshAt?: number
  /** 来源文件路径（本机扫描的凭据：live 文件名优先于备份，见 isFresher） */
  filePath?: string
  /**
   * 凭据归属（对齐上游 owner）：desktop / import 只读；plugin 可刷新。
   * 旧版 workbuddy.json 没有该字段时按「有 refreshToken 视为 plugin，否则 desktop」推断。
   */
  owner?: 'desktop' | 'plugin' | 'import'
}

/** 一个可选的本地账号（token-free，供账号池面板展示） */
export interface WorkBuddyAccount {
  /** 稳定 id：上游 workbuddyAccountId（sha256(uin ?? uid ?? nickname) 前 24 hex） */
  id: string
  region: WorkBuddyRegion
  account: string
  expiresAt: number
  /** 来源：本机桌面端扫描 / 网页登录保存 */
  origin: 'local' | 'saved'
  /** 是否当前使用中 */
  active: boolean
}

// ===== 通用小工具 =====

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 首个非空字符串（数字按字符串处理，与插件 firstString 一致） */
function firstString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function optionalString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  const value = firstString(source, keys)
  return value === '' ? undefined : value
}

/** 服务端把数据包在 {code, data} 里；data 不是对象时按空对象处理（对齐 oauth.ts） */
function envelopeData(doc: Record<string, unknown>): Record<string, unknown> {
  const d = doc['data']
  return isPlainObject(d) ? d : {}
}

/** 解析一次 JSON 响应；非 JSON / 非对象返回 undefined（调用方决定 pending 还是报错） */
async function readJsonDoc(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await response.text()
    const parsed: unknown = JSON.parse(text)
    if (isPlainObject(parsed)) return parsed
  } catch {
    /* fall through */
  }
  return undefined
}

interface Envelope {
  code: number
  msg: string
  data: unknown
}

/** 读上游 JSON envelope（对齐 upstream.ts readEnvelope：缺 code 视为 0） */
async function readEnvelope(response: Response, label: string): Promise<Envelope> {
  const text = await response.text().catch(() => '')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`${label} 返回非 JSON（HTTP ${response.status}）`)
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} 返回了意外的文档（HTTP ${response.status}）`)
  }
  const document = parsed as Record<string, unknown>
  return {
    code: typeof document['code'] === 'number' ? document['code'] : 0,
    msg: typeof document['msg'] === 'string' ? document['msg'] : '',
    data: document['data'],
  }
}

/** 从错误体里尽量取上游自己的话（displayMsg/displayTips/msg），取不到就用原文截断 */
function upstreamErrorMessage(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text)
    if (isPlainObject(parsed)) {
      const doc = parsed as Record<string, unknown>
      const display = doc['displayMsg'] ?? doc['displayTips']
      let displayText = ''
      if (isPlainObject(display)) displayText = firstString(display as Record<string, unknown>, ['zh', 'en'])
      else if (typeof display === 'string') displayText = display.trim()
      if (displayText !== '') return displayText
      const direct = firstString(doc, ['msg', 'message', 'error_msg'])
      if (direct !== '') return direct
    }
  } catch {
    /* not JSON */
  }
  return text.trim().slice(0, 160)
}

function expiryToMs(value: number): number {
  if (value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

/** OAuth token 答案里的到期时间：绝对时间（秒/毫秒）或相对 TTL（秒） */
function expiryMs(
  source: Record<string, unknown>,
  absoluteKeys: readonly string[],
  ttlKeys: readonly string[],
): number | undefined {
  for (const key of absoluteKeys) {
    const value = source[key]
    if (typeof value === 'number' && value > 0) return value > 1e12 ? value : value * 1000
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      const parsed = Number(value)
      return parsed > 1e12 ? parsed : parsed * 1000
    }
  }
  for (const key of ttlKeys) {
    const value = source[key]
    if (typeof value === 'number' && value > 0) return Date.now() + value * 1000
  }
  return undefined
}

/** 不依赖 AbortSignal.timeout 的请求超时信号（jsdom / 老运行时都可用） */
function timeoutSignal(ms: number): AbortSignal | undefined {
  const maybe = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }
  if (typeof maybe.timeout === 'function') return maybe.timeout(ms)
  if (typeof AbortController === 'undefined') return undefined
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  const unref = (timer as unknown as { unref?: () => void }).unref
  if (typeof unref === 'function') unref.call(timer)
  return controller.signal
}

// ===== JWT 身份（不验签，仅作展示元数据与稳定账号 id 的种子）=====

interface JwtIdentity extends Record<string, unknown> {
  sub: string
  nickname: string
  uin: string
  preferredUsername: string
  uid: string
  enterpriseId: string
  domain: string
}

function jwtPayloadOf(token: string): Record<string, unknown> | undefined {
  if (typeof token !== 'string') return undefined
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    const decoded = Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')
    const parsed: unknown = JSON.parse(decoded)
    return isPlainObject(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

export function jwtIdentityOf(token: string): JwtIdentity {
  const empty: JwtIdentity = {
    sub: '',
    nickname: '',
    uin: '',
    preferredUsername: '',
    uid: '',
    enterpriseId: '',
    domain: '',
  }
  const payload = jwtPayloadOf(token)
  if (payload === undefined) return empty
  return {
    sub: firstString(payload, ['sub', 'Sub']),
    nickname: firstString(payload, ['nickname', 'NickName']),
    uin: firstString(payload, ['uin', 'Uin']),
    preferredUsername: firstString(payload, ['preferred_username', 'preferredUsername', 'PreferredUsername']),
    uid: firstString(payload, ['uid', 'Uid', 'userId', 'UserID']),
    enterpriseId: firstString(payload, ['enterpriseId', 'EnterpriseId']),
    domain: firstString(payload, ['domain', 'Domain']),
  }
}

/** token 签发时间（JWT iat），作为 lastRefreshTime 缺失时的兜底 */
export function issuanceFromJwt(accessToken: string): number | undefined {
  const payload = jwtPayloadOf(accessToken)
  if (payload === undefined) return undefined
  const iat = payload['iat']
  if (typeof iat !== 'number' || !Number.isFinite(iat) || iat <= 0) return undefined
  const issuedAtMs = iat * 1000
  return issuedAtMs > 0 && issuedAtMs < 8.64e15 ? issuedAtMs : undefined
}

// ===== 区域 / 网关 / 域名 =====

export function regionOfDomain(domain: string): WorkBuddyRegion {
  const lowered = (domain || '').trim().toLowerCase()
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global'
  return 'cn'
}

/** 国际版网关跟随凭据域：codebuddy.ai 的 token 只能被 www.codebuddy.ai 接受 */
function globalBase(domain?: string): string {
  const lowered = (domain || '').trim().toLowerCase()
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return GLOBAL_CODEBUDDY_BASE
  return GLOBAL_BASE
}

function regionOfCredential(cred: Pick<WorkBuddyCredential, 'region' | 'domain'>): WorkBuddyRegion {
  if (cred.domain && cred.domain.trim() !== '') return regionOfDomain(cred.domain)
  return cred.region === 'global' ? 'global' : 'cn'
}

function chatBase(cred: Pick<WorkBuddyCredential, 'region' | 'domain'>): string {
  const region = regionOfCredential(cred)
  if (region === 'global') return globalBase(cred.domain)
  return CHAT_BASE.cn
}

function billingBase(cred: Pick<WorkBuddyCredential, 'region' | 'domain'>): string {
  const region = regionOfCredential(cred)
  if (region === 'global') return globalBase(cred.domain)
  return CN_BILLING_BASE
}

function originReferer(cred: Pick<WorkBuddyCredential, 'region' | 'domain'>): string {
  const region = regionOfCredential(cred)
  return region === 'global' ? globalBase(cred.domain) : CN_BILLING_BASE
}

function acceptLanguageOf(cred: Pick<WorkBuddyCredential, 'region' | 'domain'>): string {
  return regionOfCredential(cred) === 'global' ? 'en-US' : 'zh-CN'
}

// ===== 出站隐私声明头（对齐 private-data.ts，读不到设置时 fail-closed 发 true）=====

let privateDataCache: { at: number; value: 'true' | 'false' } | undefined

export function privateDataValue(): 'true' | 'false' {
  const override = (process.env['DSH_WORKBUDDY_PRIVATE_DATA'] ?? '').trim().toLowerCase()
  if (override === 'on' || override === '1') return 'true'
  if (override === 'off' || override === '0') return 'false'
  const now = Date.now()
  if (privateDataCache !== undefined && now - privateDataCache.at < PRIVATE_DATA_CACHE_MS) {
    return privateDataCache.value
  }
  let enabled: boolean | undefined
  try {
    const settingsFile = (process.env['WORKBUDDY_SETTINGS_FILE'] ?? '').trim()
      || path.join(os.homedir(), '.workbuddy', 'settings.json')
    const parsed: unknown = JSON.parse(readFileSync(settingsFile, 'utf8'))
    if (isPlainObject(parsed)) {
      const gate = (parsed as Record<string, unknown>)['enableModelOptimization']
      if (isPlainObject(gate) && typeof (gate as Record<string, unknown>)['enabled'] === 'boolean') {
        enabled = (gate as Record<string, unknown>)['enabled'] as boolean
      }
    }
  } catch {
    enabled = undefined
  }
  const value: 'true' | 'false' = enabled === true ? 'false' : 'true'
  privateDataCache = { at: now, value }
  return value
}

// ===== 桌面端 at-rest 加密字段 =====

/**
 * 加密字段的 AAD 转录。
 *
 * 逐字节照抄插件 at-rest.ts 的 fieldAad()：这不是可选项，AAD 差一个字节
 * GCM 校验就会失败。字段框架是 2，格式标识 WBEV1，方案名 sym-v1。
 */
export function fieldAad(keyId: string, suite: number, scheme: string = 'sym-v1'): Buffer {
  if (!/^[0-9a-f]{16}$/u.test(keyId)) throw new Error('workbuddy: envelope keyId is malformed')
  const u32 = (v: number) => {
    const b = Buffer.allocUnsafe(4)
    b.writeUInt32BE(v)
    return b
  }
  const lp = (s: string) => {
    const b = Buffer.from(s, 'utf8')
    return Buffer.concat([u32(b.length), b])
  }
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'),
    Buffer.from([1]),
    lp('WBEV1'),
    lp(scheme),
    u32(suite),
    lp(keyId),
    Buffer.from([2]),
    Buffer.from([0]),
    Buffer.from([0]),
  ])
}

export interface WorkBuddyEncryptedField {
  $wbEncrypted: 1
  envelope: string
}

/** 严格形状：恰好两个键 $wbEncrypted / envelope（对齐 at-rest.ts） */
export function isEncryptedFieldWrapper(value: unknown): value is WorkBuddyEncryptedField {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const wrapper = value as Record<string, unknown>
  const keys = Object.keys(wrapper).sort()
  return keys.length === 2
    && keys[0] === '$wbEncrypted'
    && keys[1] === 'envelope'
    && wrapper['$wbEncrypted'] === 1
    && typeof wrapper['envelope'] === 'string'
}

export function deriveAtRestKeyId(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

/** 桌面端拿到的 payload 是 JSON，key 是 atRestSecretKey 这个字符串的 sha256（不是解码后的字节） */
export function deriveAtRestKey(payloadJson: string): Buffer {
  let payload: unknown
  try {
    payload = JSON.parse(payloadJson)
  } catch {
    throw new Error('workbuddy: at-rest key payload is not valid JSON')
  }
  if (!isPlainObject(payload)) throw new Error('workbuddy: at-rest key payload is not an object')
  const secret = (payload as Record<string, unknown>)['atRestSecretKey']
  if (typeof secret !== 'string' || secret === '') {
    throw new Error('workbuddy: at-rest key payload carries no atRestSecretKey')
  }
  return createHash('sha256').update(secret, 'utf8').digest()
}

export function encryptedFieldKeyId(field: WorkBuddyEncryptedField): string | undefined {
  try {
    const envelope: unknown = JSON.parse(Buffer.from(field.envelope, 'base64').toString('utf8'))
    if (!isPlainObject(envelope)) return undefined
    const keyId = (envelope as Record<string, unknown>)['keyId']
    return typeof keyId === 'string' ? keyId : undefined
  } catch {
    return undefined
  }
}

/** 打开一个加密字段；GCM 校验失败/格式错误一律抛错（绝不当成截断的 token） */
export function openEncryptedField(field: WorkBuddyEncryptedField, key: Buffer): string {
  let envelope: unknown
  try {
    envelope = JSON.parse(Buffer.from(field.envelope, 'base64').toString('utf8'))
  } catch {
    throw new Error('workbuddy: encrypted field envelope is not valid JSON')
  }
  if (!isPlainObject(envelope)) throw new Error('workbuddy: encrypted field envelope is not an object')
  const record = envelope as Record<string, unknown>
  const suite = record['suite']
  const keyId = record['keyId']
  const nonce = record['nonce']
  const authTag = record['authTag']
  const ciphertext = record['ciphertext']
  if (typeof suite !== 'number' || typeof keyId !== 'string') {
    throw new Error('workbuddy: encrypted field envelope is missing suite or keyId')
  }
  if (typeof nonce !== 'string' || typeof authTag !== 'string' || typeof ciphertext !== 'string') {
    throw new Error('workbuddy: encrypted field envelope is missing nonce, authTag or ciphertext')
  }
  const expectedKeyId = deriveAtRestKeyId(key)
  if (keyId !== expectedKeyId) {
    throw new Error(`workbuddy: encrypted field belongs to key ${keyId}, not the available key ${expectedKeyId}`)
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), { authTagLength: 16 })
  decipher.setAAD(fieldAad(keyId, suite))
  decipher.setAuthTag(Buffer.from(authTag, 'base64'))
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8')
}

function credentialField(value: unknown, key: Buffer | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (!isEncryptedFieldWrapper(value)) return undefined
  if (key === undefined) return undefined
  return openEncryptedField(value, key)
}

/** 可选字段：解不开/非字符串都当「未知」，不让整份文档失败 */
function optionalCredentialField(value: unknown, key: Buffer | undefined): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value
  if (!isEncryptedFieldWrapper(value)) return undefined
  if (key === undefined) return undefined
  try {
    return openEncryptedField(value, key)
  } catch {
    return undefined
  }
}

// ===== 桌面端凭据文档解析与排序 =====

export interface ParsedWorkBuddyAuth {
  accessToken: string
  refreshToken: string
  expiresAt: number
  refreshExpiresAt?: number
  lastRefreshAt?: number
  domain: string
  uid: string
  enterpriseId?: string
  nickname?: string
  displayName?: string
  enterpriseUserName?: string
  uin?: string
  filePath: string
}

/**
 * 解析桌面端 auth 文档：兼容插件 OAuth 的嵌套形 {auth, account} 与扁平形。
 * 加密字段在传入 atRestKey 时解开；必需 token 打不开视为整份文档不可读。
 */
export function parseWorkBuddyAuth(
  text: string,
  filePath: string,
  atRestKey?: Buffer,
): ParsedWorkBuddyAuth | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isPlainObject(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  let auth: Record<string, unknown>
  let identity: Record<string, unknown>
  if (isPlainObject(document['auth'])) {
    auth = document['auth'] as Record<string, unknown>
    identity = isPlainObject(document['account']) ? (document['account'] as Record<string, unknown>) : {}
  } else {
    auth = document
    identity = document
  }
  let accessToken: string | undefined
  let refreshToken: string | undefined
  try {
    accessToken = credentialField(auth['accessToken'], atRestKey)
    refreshToken = credentialField(auth['refreshToken'], atRestKey)
  } catch {
    return undefined
  }
  if (accessToken === undefined || accessToken === '') return undefined
  const expiresAt = typeof auth['expiresAt'] === 'number' ? expiryToMs(auth['expiresAt']) : 0
  const refreshExpiresAt = typeof auth['refreshExpiresAt'] === 'number'
    ? expiryToMs(auth['refreshExpiresAt'])
    : undefined
  const lastRefreshAt = typeof auth['lastRefreshTime'] === 'number'
    ? expiryToMs(auth['lastRefreshTime'])
    : issuanceFromJwt(accessToken)
  const enterpriseId = optionalCredentialField(identity['enterpriseId'], atRestKey)
  const nickname = optionalCredentialField(identity['nickname'], atRestKey)
  const displayName = optionalCredentialField(identity['displayName'], atRestKey)
  const enterpriseUserName = optionalCredentialField(identity['enterpriseUserName'], atRestKey)
  const uin = optionalCredentialField(identity['uin'], atRestKey)
  return {
    accessToken,
    refreshToken: refreshToken ?? '',
    expiresAt,
    ...(refreshExpiresAt === undefined ? {} : { refreshExpiresAt }),
    ...(lastRefreshAt === undefined ? {} : { lastRefreshAt }),
    domain: optionalCredentialField(auth['domain'], atRestKey) ?? '',
    uid: optionalCredentialField(identity['uid'], atRestKey) ?? '',
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
    ...(nickname === undefined ? {} : { nickname }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(enterpriseUserName === undefined ? {} : { enterpriseUserName }),
    ...(uin === undefined ? {} : { uin }),
    filePath,
  }
}

/** 文档里是否有需要解密才能读的字段（先判断再 spawn 桌面端，避免白付子进程成本） */
export function hasEncryptedCredentialFields(text: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return false
  }
  if (!isPlainObject(parsed)) return false
  const document = parsed as Record<string, unknown>
  const auth = isPlainObject(document['auth']) ? (document['auth'] as Record<string, unknown>) : document
  const identity = isPlainObject(document['account']) ? (document['account'] as Record<string, unknown>) : document
  return isEncryptedFieldWrapper(auth['accessToken'])
    || isEncryptedFieldWrapper(auth['refreshToken'])
    || isEncryptedFieldWrapper(identity['nickname'])
    || isEncryptedFieldWrapper(identity['uin'])
    || isEncryptedFieldWrapper(identity['uid'])
    || isEncryptedFieldWrapper(identity['enterpriseId'])
    || isEncryptedFieldWrapper(auth['domain'])
}

function encryptedCredentialKeyId(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isPlainObject(parsed)) return undefined
    const document = parsed as Record<string, unknown>
    const auth = isPlainObject(document['auth']) ? (document['auth'] as Record<string, unknown>) : document
    for (const field of [auth['accessToken'], auth['refreshToken']]) {
      if (isEncryptedFieldWrapper(field)) return encryptedFieldKeyId(field)
    }
  } catch {
    /* malformed JSON */
  }
  return undefined
}

/** 桌面端 live auth 文件名（5.7.x Windows 写 workbuddy-desktop-ai.info） */
export const WORKBUDDY_LIVE_FILENAMES: readonly string[] = [
  'workbuddy-desktop.info',
  'workbuddy-desktop-ai.info',
]

export function isLiveDesktopAuthFileName(name: string): boolean {
  return WORKBUDDY_LIVE_FILENAMES.includes(name)
}

function authFileName(filePath: string): string {
  const separator = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return separator === -1 ? filePath : filePath.slice(separator + 1)
}

/** live 文件永远优先于备份：备份 token 即使 expiresAt 更晚也可能已被上游吊销 */
function fileRank(filePath: string): number {
  return isLiveDesktopAuthFileName(authFileName(filePath)) ? 0 : 1
}

export function preferredAccountName(fields: {
  displayName?: string
  enterpriseUserName?: string
  nickname?: string
}): string {
  for (const candidate of [fields.displayName, fields.enterpriseUserName, fields.nickname]) {
    if (candidate !== undefined && candidate.trim() !== '') return candidate
  }
  return ''
}

export function mergeCredentialDisplayNames<T extends {
  displayName?: string
  enterpriseUserName?: string
  nickname?: string
}>(previous: T | undefined, next: T): T {
  if (previous === undefined) return next
  return {
    ...next,
    ...next.displayName === undefined && previous.displayName !== undefined ? { displayName: previous.displayName } : {},
    ...next.enterpriseUserName === undefined && previous.enterpriseUserName !== undefined
      ? { enterpriseUserName: previous.enterpriseUserName }
      : {},
    ...next.nickname === undefined && previous.nickname !== undefined ? { nickname: previous.nickname } : {},
  }
}

/**
 * 同一账号多份文件的排序：live 文件 > 最近 lastRefreshAt > expiresAt。
 * 只比 expiresAt 会把已被吊销但到期时间很晚的备份排在 live 前面。
 */
export function isFresher(
  candidate: Pick<WorkBuddyCredential, 'lastRefreshAt' | 'expiresAt'> & { filePath?: string },
  incumbent: Pick<WorkBuddyCredential, 'lastRefreshAt' | 'expiresAt'> & { filePath?: string },
): boolean {
  const rankDiff = fileRank(candidate.filePath ?? '') - fileRank(incumbent.filePath ?? '')
  if (rankDiff !== 0) return rankDiff < 0
  const candidateRefresh = candidate.lastRefreshAt
  const incumbentRefresh = incumbent.lastRefreshAt
  if (candidateRefresh !== undefined && incumbentRefresh !== undefined) {
    if (candidateRefresh !== incumbentRefresh) return candidateRefresh > incumbentRefresh
  } else if (candidateRefresh !== undefined) {
    return true
  } else if (incumbentRefresh !== undefined) {
    return false
  }
  return (candidate.expiresAt || 0) > (incumbent.expiresAt || 0)
}

/** 稳定账号 id：sha256('workbuddy\0' + (uin ?? uid ?? nickname ?? 'unknown')) 前 24 hex */
export function workbuddyAccountId(credential: Pick<WorkBuddyCredential, 'uin' | 'uid' | 'nickname'>): string {
  const stable = credential.uin ?? credential.uid ?? credential.nickname ?? 'unknown'
  return createHash('sha256').update(`workbuddy\0${stable}`).digest('hex').slice(0, 24)
}

// ===== 主机环境（含 WSL 宿主探测，对齐 host-environment.ts 的紧凑实现）=====

interface DriveMount {
  drive: string
  mount: string
}

interface HostEnvironment {
  kind: 'native' | 'wsl'
  desktopAuthDirs(): string[]
  appExecutableCandidates(): string[]
  windowsPathOf(p: string): string | undefined
  crossBoundaryEnv(names: readonly string[]): NodeJS.ProcessEnv | undefined
}

const NATIVE_HOST: HostEnvironment = {
  kind: 'native',
  desktopAuthDirs: () => [],
  appExecutableCandidates: () => [],
  windowsPathOf: () => undefined,
  crossBoundaryEnv: () => undefined,
}

function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/gu, (_m, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)))
}

function parseDrvfsMounts(mountsFile: string): DriveMount[] {
  const mounts: DriveMount[] = []
  for (const line of mountsFile.split('\n')) {
    const marker = /aname=drvfs;path=([A-Za-z]):/u.exec(line)
    if (marker === null) continue
    const fields = line.trim().split(/\s+/u)
    const rawMount = fields[1]
    if (rawMount === undefined) continue
    const mount = unescapeMountField(rawMount)
    if (!mount.startsWith('/')) continue
    mounts.push({ drive: (marker[1] as string).toUpperCase(), mount })
  }
  return mounts
}

const SKIPPED_WINDOWS_USER_DIRS = new Set(['Public', 'Default', 'Default User', 'All Users', 'defaultuser0'])

function windowsUserHomes(mounts: readonly DriveMount[], readDir: (dir: string) => string[]): string[] {
  const homes: string[] = []
  for (const { mount } of mounts) {
    let names: string[]
    try {
      names = readDir(path.posix.join(mount, 'Users'))
    } catch {
      continue
    }
    for (const name of names) {
      if (SKIPPED_WINDOWS_USER_DIRS.has(name)) continue
      homes.push(path.posix.join(mount, 'Users', name))
    }
  }
  return homes
}

function createWslHost(mounts: readonly DriveMount[], userHomes: readonly string[]): HostEnvironment {
  let cachedExecutables: string[] | undefined
  return {
    kind: 'wsl',
    desktopAuthDirs() {
      const dirs: string[] = []
      for (const home of userHomes) {
        dirs.push(path.posix.join(home, '.workbuddy', 'auth'))
        for (const base of ['Local', 'Roaming']) {
          dirs.push(path.posix.join(home, 'AppData', base, 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
        }
      }
      return dirs
    },
    appExecutableCandidates() {
      if (cachedExecutables !== undefined) return cachedExecutables
      const flat: string[] = []
      for (const { mount } of mounts) {
        for (const programFiles of ['Program Files', 'Program Files (x86)']) {
          for (const name of APP_EXECUTABLE_NAMES) {
            flat.push(path.posix.join(mount, programFiles, 'WorkBuddy', name))
            flat.push(path.posix.join(mount, programFiles, 'WorkBuddyAI', name))
          }
        }
      }
      for (const home of userHomes) {
        const local = path.posix.join(home, 'AppData', 'Local')
        for (const subdirectory of WINDOWS_APP_SUBDIRECTORIES) {
          for (const name of APP_EXECUTABLE_NAMES) flat.push(path.posix.join(local, ...subdirectory, name))
        }
      }
      const versioned: string[] = []
      for (const candidate of flat) {
        const real = resolveVersionedExecutable(candidate, path.posix)
        if (real !== undefined && real !== candidate && !versioned.includes(real)) versioned.push(real)
      }
      cachedExecutables = [...versioned, ...flat]
      return cachedExecutables
    },
    windowsPathOf(p) {
      for (const { drive, mount } of mounts) {
        const prefix = mount.endsWith('/') ? mount : `${mount}/`
        if (p === mount) return `${drive}:/`
        if (p.startsWith(prefix)) return `${drive}:/${p.slice(prefix.length)}`
      }
      return undefined
    },
    crossBoundaryEnv(names) {
      return names.length === 0 ? undefined : { WSLENV: names.join(':') }
    },
  }
}

function resolveHostEnvironment(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): HostEnvironment {
  if (platform !== 'linux') return NATIVE_HOST
  const distro = (env['WSL_DISTRO_NAME'] ?? '').trim()
  const interop = (env['WSL_INTEROP'] ?? '').trim()
  if (distro === '' && interop === '') return NATIVE_HOST
  let mounts: DriveMount[]
  try {
    mounts = parseDrvfsMounts(readFileSync('/proc/mounts', 'utf8'))
  } catch {
    return NATIVE_HOST
  }
  let userHomes: string[]
  try {
    userHomes = windowsUserHomes(mounts, dir => readdirSync(dir))
  } catch {
    userHomes = []
  }
  return createWslHost(mounts, userHomes)
}

let cachedHost: HostEnvironment | undefined
function currentHost(): HostEnvironment {
  if (cachedHost !== undefined) return cachedHost
  cachedHost = resolveHostEnvironment()
  return cachedHost
}

/**
 * 桌面端 auth 目录（对齐 auth.ts defaultDesktopAuthDirs）。
 * - macOS / Windows：5.13+ 的 ~/.workbuddy/auth 排最前，旧 AppData / Application Support 保留
 * - Linux：先 XDG_CONFIG_HOME 再 XDG_DATA_HOME（data 放后面，保持旧探测顺序），WSL 追加宿主侧
 */
export function defaultDesktopAuthDirs(
  platform: string = process.platform,
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  host: HostEnvironment = NATIVE_HOST,
): string[] {
  if (platform === 'darwin') {
    return [
      path.posix.join(home, '.workbuddy', 'auth'),
      path.posix.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ]
  }
  if (platform === 'win32') {
    const local = (env['LOCALAPPDATA'] ?? '').trim() || path.win32.join(home, 'AppData', 'Local')
    const roaming = (env['APPDATA'] ?? '').trim() || path.win32.join(home, 'AppData', 'Roaming')
    return [
      path.win32.join(home, '.workbuddy', 'auth'),
      path.win32.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      path.win32.join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ]
  }
  if (platform === 'linux') {
    const config = (env['XDG_CONFIG_HOME'] ?? '').trim() || path.posix.join(home, '.config')
    const data = (env['XDG_DATA_HOME'] ?? '').trim() || path.posix.join(home, '.local', 'share')
    return [
      path.posix.join(config, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      path.posix.join(data, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      ...host.desktopAuthDirs(),
    ]
  }
  return []
}

// ===== 桌面端可执行文件发现（取 at-rest 密钥用）=====

const APP_EXECUTABLE_NAMES: readonly string[] = ['WorkBuddy.exe', 'WorkBuddyAI.exe']
const VERSIONED_EXECUTABLE_NAMES: readonly string[] = ['WorkBuddy-app.exe', ...APP_EXECUTABLE_NAMES]
const WINDOWS_APP_SUBDIRECTORIES: readonly (readonly string[])[] = [
  ['Programs', 'WorkBuddy'],
  ['WorkBuddy'],
  ['Programs', 'WorkBuddyAI'],
  ['WorkBuddyAI'],
]
const MACOS_APP_BUNDLE_NAMES: readonly string[] = ['WorkBuddy.app', 'WorkBuddy AI.app']
const APP_BUNDLE_IDENTIFIER_PREFIXES: readonly string[] = ['com.tencent.workbuddy', 'com.workbuddy']

function macosBundleExecutable(bundle: string): string | undefined {
  let plist: string
  try {
    plist = readFileSync(path.posix.join(bundle, 'Contents', 'Info.plist'), 'utf8')
  } catch {
    return undefined
  }
  const match = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)
  const name = match?.[1]?.trim()
  if (name === undefined || name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    return undefined
  }
  return path.posix.join(bundle, 'Contents', 'MacOS', name)
}

function isWorkbuddyBundle(bundle: string): boolean {
  let plist: string
  try {
    plist = readFileSync(path.posix.join(bundle, 'Contents', 'Info.plist'), 'utf8')
  } catch {
    return false
  }
  const match = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)
  const identifier = match?.[1]?.trim().toLowerCase()
  if (identifier === undefined || identifier === '') return false
  return APP_BUNDLE_IDENTIFIER_PREFIXES.some(prefix => identifier === prefix || identifier.startsWith(`${prefix}.`))
}

function macosNestedAppBundles(parent: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(parent)
  } catch {
    return []
  }
  const bundles: string[] = []
  for (const entry of entries) {
    const nested = path.posix.join(parent, entry)
    for (const name of MACOS_APP_BUNDLE_NAMES) {
      const bundle = path.posix.join(nested, name)
      try {
        if (!statSync(bundle).isDirectory()) continue
      } catch {
        continue
      }
      if (isWorkbuddyBundle(bundle)) bundles.push(bundle)
    }
  }
  return bundles
}

/** 把 Windows 版本化布局的 stub（根目录 WorkBuddy.exe）校正为真正的 Electron 本体 */
function resolveVersionedExecutable(executable: string, flavor: typeof path.win32 | typeof path.posix): string | undefined {
  const exists = (p: string): boolean => {
    try {
      return existsSync(p)
    } catch {
      return false
    }
  }
  const readFileSafe = (p: string): string | undefined => {
    try {
      return readFileSync(p, 'utf8')
    } catch {
      return undefined
    }
  }
  const readDirSafe = (p: string): string[] => {
    try {
      return readdirSync(p)
    } catch {
      return []
    }
  }
  const install = flavor.dirname(executable)
  if (exists(flavor.join(install, 'resources', 'app.asar'))) return executable
  const versionsDir = flavor.join(install, 'versions')
  const record = readFileSafe(flavor.join(install, 'activation.record'))
  if (record !== undefined) {
    const version = record.split(/\r?\n/u)[3]?.trim()
    if (version !== undefined && /^\d[\w.\-+]*$/u.test(version)) {
      for (const name of VERSIONED_EXECUTABLE_NAMES) {
        const candidate = flavor.join(versionsDir, version, name)
        if (exists(candidate)) return candidate
      }
    }
  }
  const versionEntries = readDirSafe(versionsDir)
  for (const entry of versionEntries) {
    const layout = readFileSafe(flavor.join(versionsDir, entry, '.versioned-layout-complete.json'))
    if (layout === undefined) continue
    try {
      const parsed = JSON.parse(layout) as { version?: unknown; executable?: unknown }
      if (typeof parsed.version !== 'string' || typeof parsed.executable !== 'string') continue
      const name = path.win32.basename(parsed.executable)
      if (!VERSIONED_EXECUTABLE_NAMES.some(allowed => allowed.toLowerCase() === name.toLowerCase())) continue
      const candidate = flavor.join(versionsDir, parsed.version, name)
      if (exists(candidate)) return candidate
    } catch {
      /* bad layout file */
    }
  }
  for (const entry of [...versionEntries].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
    if (entry.startsWith('.')) continue
    if (!exists(flavor.join(versionsDir, entry, 'resources', 'app.asar'))) continue
    for (const name of VERSIONED_EXECUTABLE_NAMES) {
      const candidate = flavor.join(versionsDir, entry, name)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

function correctVersionedExecutable(platform: string, executable: string): string {
  if (platform !== 'win32') return executable
  return resolveVersionedExecutable(executable, path.win32) ?? executable
}

function stripRegistryQuotes(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (!trimmed.startsWith('"')) return trimmed
  const closing = trimmed.indexOf('"', 1)
  if (closing === -1) return undefined
  return trimmed.slice(1, closing).trim()
}

function normalizeRegistryExecutable(value: string): string | undefined {
  const unquoted = stripRegistryQuotes(value)
  if (unquoted === undefined || unquoted === '') return undefined
  const withoutIndex = unquoted.replace(/,\s*-?\d+\s*$/u, '')
  if (withoutIndex === '') return undefined
  const base = path.win32.basename(withoutIndex).toLowerCase()
  if (!VERSIONED_EXECUTABLE_NAMES.some(name => name.toLowerCase() === base)) return undefined
  return withoutIndex
}

/**
 * 从注册表卸载项里取 WorkBuddy 的可执行文件候选。
 *
 * 同步读（execFileSync）是刻意的：候选列表被同步发现流程消费，而这条路径只在
 * 真的需要取密钥时走一次。三套卸载视图都查（HKCU / HKLM / WOW6432Node），
 * 并解析 DisplayIcon、InstallLocation、UninstallString 三种写法。
 */
function registryInstalledExecutables(): string[] {
  const keys = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ]
  const candidates: string[] = []
  for (const hive of keys) {
    let listing: string | undefined
    try {
      listing = execFileSync('reg', ['query', hive, '/s', '/f', 'WorkBuddy', '/t', 'REG_SZ'], {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      })
    } catch {
      continue
    }
    for (const rawLine of listing.split(/\r?\n/)) {
      const line = rawLine.trim()
      const icon = /DisplayIcon\s+REG_SZ\s+(.*?)\s*$/i.exec(line)
      if (icon) {
        const exe = normalizeRegistryExecutable(icon[1] ?? '')
        if (exe !== undefined) candidates.push(exe)
        continue
      }
      const location = /InstallLocation\s+REG_SZ\s+(.*?)\s*$/i.exec(line)
      if (location) {
        const dir = stripRegistryQuotes(location[1] ?? '')
        if (dir !== undefined && dir !== '') {
          for (const name of APP_EXECUTABLE_NAMES) candidates.push(path.win32.join(dir, name))
        }
        continue
      }
      const uninstall = /UninstallString\s+REG_SZ\s+(.*?)\s*$/i.exec(line)
      if (uninstall) {
        const uninstaller = stripRegistryQuotes(uninstall[1] ?? '')
        if (uninstaller !== undefined && uninstaller !== '') {
          const base = path.win32.basename(uninstaller).toLowerCase()
          if (base.includes('uninstall') && base.includes('workbuddy')) {
            const dir = path.win32.dirname(uninstaller)
            for (const name of APP_EXECUTABLE_NAMES) candidates.push(path.win32.join(dir, name))
          }
        }
      }
    }
    if (candidates.length > 0) break
  }
  return [...new Set(candidates)]
}

function appExecutableCandidates(
  platform: string = process.platform,
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  host: HostEnvironment = NATIVE_HOST,
): string[] {
  const out: string[] = []
  const envExe = (env['WORKBUDDY_APP_EXECUTABLE'] ?? '').trim()
  if (envExe !== '') out.push(envExe)
  if (platform === 'win32') {
    const local = (env['LOCALAPPDATA'] ?? '').trim() || path.win32.join(home, 'AppData', 'Local')
    const programFiles = (env['ProgramFiles'] ?? '').trim()
    const programFilesX86 = (env['ProgramFiles(x86)'] ?? '').trim()
    for (const base of [local, programFiles, programFilesX86]) {
      if (base === '') continue
      for (const subdirectory of WINDOWS_APP_SUBDIRECTORIES) {
        for (const name of APP_EXECUTABLE_NAMES) out.push(path.win32.join(base, ...subdirectory, name))
      }
    }
    out.push(...registryInstalledExecutables())
  } else if (platform === 'darwin') {
    for (const name of MACOS_APP_BUNDLE_NAMES) {
      for (const parent of ['/Applications', path.posix.join(home, 'Applications')]) {
        const executable = macosBundleExecutable(path.posix.join(parent, name))
        if (executable !== undefined) out.push(executable)
      }
    }
    for (const parent of ['/Applications', path.posix.join(home, 'Applications')]) {
      for (const bundle of macosNestedAppBundles(parent)) {
        const executable = macosBundleExecutable(bundle)
        if (executable !== undefined) out.push(executable)
      }
    }
  } else if (platform === 'linux') {
    out.push(...host.appExecutableCandidates())
  }
  return [...new Set(out.filter(candidate => candidate !== ''))]
}

function findAppExecutable(): string | undefined {
  const platform = process.platform
  const envExe = (process.env['WORKBUDDY_APP_EXECUTABLE'] ?? '').trim()
  for (const candidate of appExecutableCandidates(platform, os.homedir(), process.env, currentHost())) {
    try {
      if (!existsSync(candidate)) continue
    } catch {
      continue
    }
    return candidate === envExe ? candidate : correctVersionedExecutable(platform, candidate)
  }
  return undefined
}

function atRestSpawnEnv(executable: string): NodeJS.ProcessEnv {
  const host = currentHost()
  const crossBoundary = host.windowsPathOf(executable) === undefined
    ? undefined
    : host.crossBoundaryEnv(['ELECTRON_RUN_AS_NODE'])
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...crossBoundary }
}

/**
 * 把桌面端当成纯 Node 跑一行代码，调它自己的原生模块
 * electron_browser_workbuddy_storage.loggerGet() 拿 key payload——
 * 这样本仓库不必携带任何与具体构建绑定的常量。
 */
function fetchAtRestKeyPayload(executable: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const source =
      "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}" +
      'catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}'
    execFile(
      executable,
      ['-e', source],
      { env: atRestSpawnEnv(executable), timeout: 10_000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(error ? undefined : (String(stdout).trim() || undefined)),
    )
  })
}

let cachedAtRestKey: Buffer | undefined
let inflightAtRestKey: Promise<Buffer | undefined> | undefined
let failedAtRestKeyAt = 0
let atRestKeyGeneration = 0

/** 密钥缓存失效（envelope keyId 与当前 key 不匹配时重试一次，通常是桌面端升级换了构建密钥） */
export function clearAtRestKeyCache(): void {
  atRestKeyGeneration += 1
  cachedAtRestKey = undefined
  inflightAtRestKey = undefined
  failedAtRestKeyAt = 0
}

async function readAtRestKey(): Promise<Buffer | undefined> {
  if (cachedAtRestKey !== undefined) return cachedAtRestKey
  if (inflightAtRestKey !== undefined) return inflightAtRestKey
  if (failedAtRestKeyAt !== 0 && Date.now() - failedAtRestKeyAt < AT_REST_KEY_FAILURE_TTL_MS) return undefined
  const generation = atRestKeyGeneration
  const pending = (async (): Promise<Buffer | undefined> => {
    const executable = findAppExecutable()
    if (executable === undefined) return undefined
    const payload = await fetchAtRestKeyPayload(executable)
    if (payload === undefined) return undefined
    try {
      return deriveAtRestKey(payload)
    } catch {
      return undefined
    }
  })().then((key) => {
    if (generation === atRestKeyGeneration) {
      cachedAtRestKey = key
      failedAtRestKeyAt = key === undefined ? Date.now() : 0
    }
    return key
  }, () => {
    if (generation === atRestKeyGeneration) failedAtRestKeyAt = Date.now()
    return undefined
  }).finally(() => {
    if (generation === atRestKeyGeneration) inflightAtRestKey = undefined
  })
  inflightAtRestKey = pending
  return pending
}

// ===== 本机凭据发现 =====

function toLocalCredential(parsed: ParsedWorkBuddyAuth): WorkBuddyCredential {
  const account = preferredAccountName(parsed) || parsed.uin || parsed.uid || undefined
  return {
    accessToken: parsed.accessToken,
    ...(parsed.refreshToken !== '' ? { refreshToken: parsed.refreshToken } : {}),
    region: regionOfDomain(parsed.domain),
    ...(account === undefined ? {} : { account }),
    expiresAt: parsed.expiresAt,
    ...(parsed.refreshExpiresAt === undefined ? {} : { refreshExpiresAt: parsed.refreshExpiresAt }),
    ...(parsed.domain === '' ? {} : { domain: parsed.domain }),
    ...(parsed.uid === '' ? {} : { uid: parsed.uid }),
    ...(parsed.uin === undefined ? {} : { uin: parsed.uin }),
    ...(parsed.enterpriseId === undefined ? {} : { enterpriseId: parsed.enterpriseId }),
    ...(parsed.nickname === undefined ? {} : { nickname: parsed.nickname }),
    ...(parsed.displayName === undefined ? {} : { displayName: parsed.displayName }),
    ...(parsed.enterpriseUserName === undefined ? {} : { enterpriseUserName: parsed.enterpriseUserName }),
    ...(parsed.lastRefreshAt === undefined ? {} : { lastRefreshAt: parsed.lastRefreshAt }),
    ...(parsed.filePath === '' ? {} : { filePath: parsed.filePath }),
    owner: 'desktop',
  }
}

async function probeAuthFile(filePath: string): Promise<WorkBuddyCredential | undefined> {
  let text: string
  try {
    text = await fs.readFile(filePath, 'utf8')
  } catch {
    return undefined
  }
  const plain = parseWorkBuddyAuth(text, filePath)
  if (plain !== undefined) return toLocalCredential(plain)
  if (!hasEncryptedCredentialFields(text)) return undefined
  let key: Buffer | undefined
  try {
    key = await readAtRestKey()
  } catch {
    key = undefined
  }
  if (key === undefined) return undefined
  const decrypted = parseWorkBuddyAuth(text, filePath, key)
  const envelopeKeyId = encryptedCredentialKeyId(text)
  if (decrypted === undefined && envelopeKeyId !== undefined && envelopeKeyId !== deriveAtRestKeyId(key)) {
    // 桌面端升级可能轮换了构建密钥：清缓存重取一次；同一 key 的坏信封不再重复 spawn
    clearAtRestKeyCache()
    let freshKey: Buffer | undefined
    try {
      freshKey = await readAtRestKey()
    } catch {
      freshKey = undefined
    }
    if (freshKey !== undefined && !freshKey.equals(key)) {
      const retried = parseWorkBuddyAuth(text, filePath, freshKey)
      if (retried !== undefined) return toLocalCredential(retried)
    }
  }
  return decrypted === undefined ? undefined : toLocalCredential(decrypted)
}

async function desktopAuthCandidateFiles(): Promise<string[]> {
  const files: string[] = []
  const seen = new Set<string>()
  const addFile = (file: string): void => {
    if (seen.has(file)) return
    seen.add(file)
    files.push(file)
  }
  const explicit = (process.env['WORKBUDDY_AUTH_FILE'] ?? '').trim()
  if (explicit !== '') {
    addFile(explicit)
    const dir = path.dirname(explicit)
    let entries: string[] = []
    try {
      entries = await fs.readdir(dir)
    } catch {
      entries = []
    }
    for (const name of entries.filter(n => n.endsWith('.info')).sort().reverse()) addFile(path.join(dir, name))
    return files
  }
  for (const dir of defaultDesktopAuthDirs(process.platform, os.homedir(), process.env, currentHost())) {
    let entries: string[] = []
    try {
      entries = await fs.readdir(dir)
    } catch {
      continue
    }
    for (const name of WORKBUDDY_LIVE_FILENAMES) addFile(path.join(dir, name))
    const backups = entries.filter(name => name.endsWith('.info') && !WORKBUDDY_LIVE_FILENAMES.includes(name)).sort().reverse()
    for (const name of backups) addFile(path.join(dir, name))
  }
  return files
}

/** 记住 token 对应的凭据元数据，供只有 (region, token) 的 wb:models 补账号身份头 */
const tokenCredentials = new Map<string, WorkBuddyCredential>()

function rememberCredential(cred: WorkBuddyCredential): void {
  if (!cred.accessToken) return
  if (tokenCredentials.has(cred.accessToken)) tokenCredentials.delete(cred.accessToken)
  tokenCredentials.set(cred.accessToken, cred)
  while (tokenCredentials.size > 32) {
    const oldest = tokenCredentials.keys().next()
    if (oldest.done === true) break
    tokenCredentials.delete(oldest.value)
  }
}

function credentialForToken(region: WorkBuddyRegion, token: string): WorkBuddyCredential {
  const known = tokenCredentials.get(token)
  if (known !== undefined) return { ...known, region }
  const jwt = jwtIdentityOf(token)
  const uid = jwt.uid !== '' ? jwt.uid : jwt.sub
  return {
    accessToken: token,
    region,
    ...(jwt.domain !== '' ? { domain: jwt.domain } : {}),
    ...(uid !== '' ? { uid } : {}),
    ...(jwt.uin !== '' ? { uin: jwt.uin } : {}),
    ...(jwt.enterpriseId !== '' ? { enterpriseId: jwt.enterpriseId } : {}),
    ...(jwt.nickname !== '' ? { nickname: jwt.nickname } : {}),
  }
}

/**
 * 扫描本地桌面端凭据。
 *
 * 同一目录下会留下多份 .info（live + 时间戳备份），各持不同账号或旧 token；
 * 按上游规则排序：live 文件名优先，其次 lastRefreshTime，最后 expiresAt。
 */
export async function readLocalCredentials(): Promise<WorkBuddyCredential[]> {
  const files = await desktopAuthCandidateFiles()
  const byId = new Map<string, WorkBuddyCredential>()
  for (const file of files) {
    const credential = await probeAuthFile(file)
    if (credential === undefined) continue
    rememberCredential(credential)
    const key = `${credential.region}|${workbuddyAccountId(credential)}`
    const existing = byId.get(key)
    if (existing === undefined) {
      byId.set(key, credential)
      continue
    }
    if (isFresher(credential, existing)) {
      byId.set(key, mergeCredentialDisplayNames(existing, credential))
    } else {
      byId.set(key, mergeCredentialDisplayNames(credential, existing))
    }
  }
  return [...byId.values()]
}

// ===== 凭据持久化与刷新（userData/workbuddy.json，safeStorage 加密）=====

const CRED_FILE = 'workbuddy.json'

function credPath(): string {
  return path.join(app.getPath('userData'), CRED_FILE)
}

function isRefreshable(cred: WorkBuddyCredential): boolean {
  return !!cred.refreshToken && cred.owner !== 'desktop' && cred.owner !== 'import'
}

function refreshMarginMsFor(cred: WorkBuddyCredential): number {
  const issuedAt = cred.lastRefreshAt ?? 0
  const expiresAt = cred.expiresAt ?? 0
  const lifetime = issuedAt > 0 && expiresAt > issuedAt ? expiresAt - issuedAt : 0
  if (lifetime <= 0) return CREDENTIAL_REFRESH_MARGIN_MS
  return Math.min(CREDENTIAL_REFRESH_MARGIN_MS, lifetime * CREDENTIAL_REFRESH_MARGIN_RATIO)
}

function needsRefresh(cred: WorkBuddyCredential): boolean {
  const now = Date.now()
  const expiresAt = cred.expiresAt ?? 0
  if (expiresAt <= 0) return isRefreshable(cred)
  if (now >= expiresAt) return true
  return now + refreshMarginMsFor(cred) >= expiresAt
}

export async function loadSavedCredential(): Promise<WorkBuddyCredential | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(credPath(), 'utf8'))
    if (!isPlainObject(parsed)) return null
    const raw = parsed as Record<string, unknown>
    const enc = typeof raw['enc'] === 'string' ? raw['enc'] : ''
    if (!enc) return null
    const { safeStorage } = await import('electron')
    if (!safeStorage.isEncryptionAvailable()) return null
    const accessToken = safeStorage.decryptString(Buffer.from(enc, 'base64'))
    if (!accessToken) return null
    let refreshToken: string | undefined
    if (typeof raw['refreshEnc'] === 'string' && raw['refreshEnc'] !== '') {
      try {
        const decrypted = safeStorage.decryptString(Buffer.from(raw['refreshEnc'], 'base64'))
        if (decrypted) refreshToken = decrypted
      } catch {
        refreshToken = undefined
      }
    }
    const ownerRaw = raw['owner']
    const owner: WorkBuddyCredential['owner'] = ownerRaw === 'plugin' || ownerRaw === 'import' || ownerRaw === 'desktop'
      ? ownerRaw
      : (refreshToken ? 'plugin' : 'desktop')
    const cred: WorkBuddyCredential = {
      accessToken,
      region: raw['region'] === 'global' ? 'global' : 'cn',
      ...(typeof raw['account'] === 'string' && raw['account'] !== '' ? { account: raw['account'] } : {}),
      ...(typeof raw['expiresAt'] === 'number' ? { expiresAt: raw['expiresAt'] } : {}),
      ...(refreshToken ? { refreshToken } : {}),
      ...(typeof raw['refreshExpiresAt'] === 'number' ? { refreshExpiresAt: raw['refreshExpiresAt'] } : {}),
      ...(typeof raw['domain'] === 'string' && raw['domain'] !== '' ? { domain: raw['domain'] } : {}),
      ...(typeof raw['uid'] === 'string' && raw['uid'] !== '' ? { uid: raw['uid'] } : {}),
      ...(typeof raw['uin'] === 'string' && raw['uin'] !== '' ? { uin: raw['uin'] } : {}),
      ...(typeof raw['enterpriseId'] === 'string' && raw['enterpriseId'] !== '' ? { enterpriseId: raw['enterpriseId'] } : {}),
      ...(typeof raw['nickname'] === 'string' && raw['nickname'] !== '' ? { nickname: raw['nickname'] } : {}),
      ...(typeof raw['displayName'] === 'string' && raw['displayName'] !== '' ? { displayName: raw['displayName'] } : {}),
      ...(typeof raw['enterpriseUserName'] === 'string' && raw['enterpriseUserName'] !== ''
        ? { enterpriseUserName: raw['enterpriseUserName'] }
        : {}),
      ...(typeof raw['lastRefreshAt'] === 'number' ? { lastRefreshAt: raw['lastRefreshAt'] } : {}),
      owner,
    }
    rememberCredential(cred)
    if (isRefreshable(cred) && needsRefresh(cred)) {
      try {
        const refreshed = await refreshCredentialDedup(cred)
        rememberCredential(refreshed)
        try {
          await saveCredential(refreshed)
        } catch {
          /* 写回失败不阻断本次使用 */
        }
        return refreshed
      } catch {
        // 刷新失败但 token 尚未过期：继续沿用旧 token（对齐上游 fail-soft）
        return cred
      }
    }
    return cred
  } catch {
    return null
  }
}

export async function saveCredential(cred: WorkBuddyCredential): Promise<void> {
  const { safeStorage } = await import('electron')
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用，拒绝以明文保存 WorkBuddy 凭据')
  const owner: WorkBuddyCredential['owner'] = cred.owner === 'plugin' || cred.owner === 'import' || cred.owner === 'desktop'
    ? cred.owner
    : (cred.refreshToken ? 'plugin' : 'desktop')
  const payload: Record<string, unknown> = {
    enc: safeStorage.encryptString(cred.accessToken).toString('base64'),
    region: cred.region === 'global' ? 'global' : 'cn',
    account: cred.account || '',
    expiresAt: cred.expiresAt || 0,
  }
  if (cred.refreshToken) payload['refreshEnc'] = safeStorage.encryptString(cred.refreshToken).toString('base64')
  if (cred.refreshExpiresAt) payload['refreshExpiresAt'] = cred.refreshExpiresAt
  if (cred.domain) payload['domain'] = cred.domain
  if (cred.uid) payload['uid'] = cred.uid
  if (cred.uin) payload['uin'] = cred.uin
  if (cred.enterpriseId) payload['enterpriseId'] = cred.enterpriseId
  if (cred.nickname) payload['nickname'] = cred.nickname
  if (cred.displayName) payload['displayName'] = cred.displayName
  if (cred.enterpriseUserName) payload['enterpriseUserName'] = cred.enterpriseUserName
  if (cred.lastRefreshAt) payload['lastRefreshAt'] = cred.lastRefreshAt
  payload['owner'] = owner
  await fs.mkdir(path.dirname(credPath()), { recursive: true })
  await fs.writeFile(credPath(), JSON.stringify(payload, null, 2), 'utf8')
  rememberCredential({ ...cred, owner })
}

/** POST 刷新接口并合并结果（对齐 upstream.ts refreshToken） */
export async function refreshCredential(cred: WorkBuddyCredential): Promise<WorkBuddyCredential> {
  if (!cred.refreshToken) {
    throw new Error('workbuddy: access token expired and no refresh token is stored; sign in again')
  }
  const response = await fetch(`${chatBase(cred)}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers: refreshHeaders(cred),
    signal: timeoutSignal(30_000),
  })
  const envelope = await readEnvelope(response, 'WorkBuddy 刷新凭据')
  if (!response.ok || envelope.code !== 0) {
    const detail = envelope.msg !== '' ? `：${envelope.msg}` : ''
    throw new Error(`workbuddy: token refresh failed（HTTP ${response.status}）${detail}`)
  }
  const data = isPlainObject(envelope.data) ? (envelope.data as Record<string, unknown>) : {}
  const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
  if (accessToken === '') {
    throw new Error('workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app')
  }
  const now = Date.now()
  const refreshToken = typeof data['refreshToken'] === 'string' && data['refreshToken'] !== ''
    ? data['refreshToken']
    : cred.refreshToken
  const expiresIn = typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0 ? data['expiresIn'] : undefined
  const refreshExpiresIn = typeof data['refreshExpiresIn'] === 'number' && data['refreshExpiresIn'] > 0
    ? data['refreshExpiresIn']
    : undefined
  const domain = typeof data['domain'] === 'string' && data['domain'] !== '' ? data['domain'] : cred.domain
  const updated: WorkBuddyCredential = {
    ...cred,
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn === undefined ? {} : { expiresAt: now + expiresIn * 1000 }),
    ...(refreshExpiresIn === undefined ? {} : { refreshExpiresAt: now + refreshExpiresIn * 1000 }),
    ...(domain ? { domain } : {}),
    ...(domain ? { region: regionOfDomain(domain) } : {}),
    lastRefreshAt: now,
    owner: cred.owner,
  }
  return updated
}

const inflightRefreshes = new Map<string, Promise<WorkBuddyCredential>>()

function refreshCredentialDedup(cred: WorkBuddyCredential): Promise<WorkBuddyCredential> {
  const key = `${cred.accessToken}|${cred.refreshToken ?? ''}`
  const existing = inflightRefreshes.get(key)
  if (existing !== undefined) return existing
  const pending = refreshCredential(cred).finally(() => {
    inflightRefreshes.delete(key)
  })
  inflightRefreshes.set(key, pending)
  return pending
}

async function maybeRefreshCredential(cred: WorkBuddyCredential): Promise<WorkBuddyCredential> {
  if (isRefreshable(cred) && needsRefresh(cred)) {
    try {
      return await refreshCredentialDedup(cred)
    } catch (error) {
      if ((cred.expiresAt ?? 0) > Date.now() + 30_000) return cred
      throw error
    }
  }
  const expired = (cred.expiresAt ?? 0) > 0 && Date.now() >= (cred.expiresAt ?? 0)
  if (expired && !isRefreshable(cred)) {
    if (cred.owner === 'desktop') {
      throw new Error('WorkBuddy 本机桌面端凭据已过期且只读，请在 WorkBuddy 桌面端重新登录后再试')
    }
    throw new Error('WorkBuddy 登录已过期，请重新登录')
  }
  return cred
}

// ===== 请求头（对齐 upstream.ts 的 balanced 档位；无设备盐故不发设备头）=====

function legacyCommonHeaders(cred: WorkBuddyCredential): Record<string, string> {
  const origin = originReferer(cred)
  return {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': origin,
    'Referer': `${origin}/`,
    'User-Agent': CLIENT_UA,
  }
}

function attributionHeaders(): Record<string, string> {
  return {
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': APP_VERSION,
    'X-Product': 'WorkBuddy',
  }
}

function commonHeaders(cred: WorkBuddyCredential): Record<string, string> {
  return {
    ...legacyCommonHeaders(cred),
    'X-CodeBuddy-Request': '1',
    'Accept-Language': acceptLanguageOf(cred),
    [PRIVATE_DATA_HEADER]: privateDataValue(),
  }
}

function catalogIdentityHeaders(cred: Pick<WorkBuddyCredential, 'uid' | 'enterpriseId' | 'domain'>): Record<string, string> {
  const hasUser = typeof cred.uid === 'string' && cred.uid !== ''
  return {
    ...(hasUser ? { 'X-User-Id': cred.uid as string } : {}),
    ...(hasUser && cred.enterpriseId !== undefined && cred.enterpriseId !== ''
      ? { 'X-Enterprise-Id': cred.enterpriseId, 'X-Tenant-Id': cred.enterpriseId }
      : {}),
    ...(cred.domain !== undefined && cred.domain !== '' ? { 'X-Domain': cred.domain } : {}),
  }
}

function formatAsUuidV4(hex: string): string {
  const chars = hex.slice(0, 32).split('')
  chars[12] = '4'
  chars[16] = ['8', '9', 'a', 'b'][Number.parseInt(chars[16] as string, 16) % 4] as string
  return `${chars.slice(0, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}-${chars.slice(16, 20).join('')}-${chars.slice(20, 32).join('')}`
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalize(value[key])
    return sorted
  }
  return value === undefined ? null : value
}

const EMPTY_CANONICAL_KEYS = new Set(['null', '""', '[]', '{}'])
const STABLE_KEY_SCHEME = 'dsh-stable-conversation-id/v1'

/**
 * 请求前缀亲和键（对齐 upstream.ts deriveStableConversationId，默认开启）：
 * 对 model + 第一条 system 内容 + 第一条 user 内容做 sha256，输出 v4 形状 UUID。
 * 不满足条件时返回 undefined，由调用方回退为每请求现生成的 UUID。
 */
export function deriveStableConversationId(bodyJson: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return undefined
  }
  if (!isPlainObject(parsed)) return undefined
  const body = parsed as Record<string, unknown>
  const model = typeof body['model'] === 'string' ? (body['model'] as string) : ''
  const messages = body['messages']
  if (model === '' || !Array.isArray(messages)) return undefined
  let systemKey: string | undefined
  let firstUserKey: string | undefined
  for (const value of messages) {
    if (!isPlainObject(value)) continue
    const message = value as Record<string, unknown>
    const role = message['role']
    if (role === 'system' && systemKey === undefined) systemKey = JSON.stringify(canonicalize(message['content']))
    if (role === 'user' && firstUserKey === undefined) firstUserKey = JSON.stringify(canonicalize(message['content']))
  }
  if (systemKey === undefined || EMPTY_CANONICAL_KEYS.has(systemKey)) return undefined
  if (firstUserKey === undefined || EMPTY_CANONICAL_KEYS.has(firstUserKey)) return undefined
  const tuple = JSON.stringify([STABLE_KEY_SCHEME, model, systemKey, firstUserKey])
  return formatAsUuidV4(createHash('sha256').update(tuple).digest('hex'))
}

function chatHeaders(cred: WorkBuddyCredential, bodyJson: string): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(cred),
    'Content-Type': 'application/json',
    ...(cred.uid ? { 'X-User-Id': cred.uid } : { 'X-No-User-Id': '1' }),
    ...(cred.enterpriseId ? { 'X-Enterprise-Id': cred.enterpriseId } : { 'X-No-Enterprise-Id': '1' }),
    ...(cred.domain ? { 'X-Domain': cred.domain } : { 'X-No-Department-Info': '1' }),
    ...attributionHeaders(),
  }
  const messageId = randomUUID()
  const conversationRequestId = randomUUID()
  headers['X-Conversation-ID'] = deriveStableConversationId(bodyJson) ?? randomUUID()
  headers['X-Conversation-Request-ID'] = conversationRequestId
  headers['X-Root-Request-ID'] = conversationRequestId
  headers['X-Conversation-Message-ID'] = messageId
  return headers
}

function billingHeaders(cred: WorkBuddyCredential): Record<string, string> {
  const origin = originReferer(cred)
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${cred.accessToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': `WorkBuddy/${APP_VERSION}`,
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': acceptLanguageOf(cred),
    'Origin': origin,
    'Referer': `${origin}/`,
    ...attributionHeaders(),
  }
  if (cred.uid) headers['X-User-Id'] = cred.uid
  if (cred.enterpriseId) {
    headers['X-Enterprise-Id'] = cred.enterpriseId
    headers['X-Tenant-Id'] = cred.enterpriseId
  }
  if (cred.domain) headers['X-Domain'] = cred.domain
  return headers
}

function refreshHeaders(cred: WorkBuddyCredential): Record<string, string> {
  const headers: Record<string, string> = {
    ...legacyCommonHeaders(cred),
    'X-Refresh-Token': cred.refreshToken ?? '',
    'X-Auth-Refresh-Source': 'workbuddy',
  }
  if (cred.enterpriseId) headers['X-Enterprise-Id'] = cred.enterpriseId
  return headers
}

// ===== 网页登录（OAuth 轮询，对齐 oauth.ts）=====

interface LoginSession {
  region: WorkBuddyRegion
  base: string
  state: string
  expiresAt: number
  credential?: WorkBuddyCredential
}

const sessions = new Map<string, LoginSession>()
const OAUTH_LOGIN_TIMEOUT_MS = 600_000

/**
 * 申请登录态。
 * 插件用的是 POST + body '{}'；GET 会被网关拒（实测 404）。
 */
export async function startWebLogin(region: WorkBuddyRegion): Promise<{ key: string; url: string }> {
  const base = REGION_BASE[region]
  const resp = await fetch(`${base}${API_PREFIX}/auth/state?platform=workbuddy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: '{}',
    signal: timeoutSignal(30_000),
  })
  const text = await resp.text().catch(() => '')
  let doc: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isPlainObject(parsed)) throw new Error('not object')
    doc = parsed as Record<string, unknown>
  } catch {
    throw new Error(`登录服务返回非 JSON（HTTP ${resp.status}）`)
  }
  const data = envelopeData(doc)
  const state = firstString(data, ['state', 'State'])
  if (state === '') {
    const msg = firstString(doc, ['message', 'msg', 'error_msg'])
    throw new Error(`申请登录态失败（HTTP ${resp.status}）${msg ? '：' + msg : ''}`)
  }
  const url = firstString(data, ['authUrl', 'auth_url', 'url', 'Url'])
    || `${base}/login?state=${encodeURIComponent(state)}`
  const key = `wbo_${randomUUID().replace(/-/g, '')}`
  sessions.set(key, { region, base, state, expiresAt: Date.now() + OAUTH_LOGIN_TIMEOUT_MS })
  return { key, url }
}

function buildOAuthCredential(
  session: LoginSession,
  accessToken: string,
  tokenData: Record<string, unknown>,
  profile: Record<string, unknown>,
  jwt: JwtIdentity,
): WorkBuddyCredential {
  const tokenDomain = firstString(tokenData, ['domain', 'Domain'])
  const domain = tokenDomain !== '' ? tokenDomain : firstString(profile, ['domain', 'Domain'])
  const uid = firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) || jwt.sub || jwt.uid
  const displayName = optionalString(profile, ['displayName', 'DisplayName'])
  const enterpriseUserName = optionalString(profile, ['enterpriseUserName', 'EnterpriseUserName'])
  const nickname = optionalString(profile, ['nickname', 'NickName', 'ScreenName'])
    ?? (jwt.nickname !== '' ? jwt.nickname : undefined)
    ?? (jwt.preferredUsername !== '' ? jwt.preferredUsername : undefined)
  const uin = optionalString(profile, ['uin', 'Uin']) ?? (jwt.uin !== '' ? jwt.uin : undefined)
  const enterpriseId = optionalString(profile, ['enterpriseId', 'EnterpriseId'])
    ?? (jwt.enterpriseId !== '' ? jwt.enterpriseId : undefined)
  const expiresAt = expiryMs(tokenData, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in']) ?? 0
  const refreshExpiresAt = expiryMs(
    tokenData,
    ['refreshExpiresAt', 'refresh_expires_at'],
    ['refreshExpiresIn', 'refresh_expires_in'],
  )
  const refreshToken = firstString(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken'])
  const account = preferredAccountName({ displayName, enterpriseUserName, nickname }) || uin || uid || undefined
  const region = domain !== '' ? regionOfDomain(domain) : session.region
  return {
    accessToken,
    region,
    ...(account === undefined ? {} : { account }),
    expiresAt,
    ...(refreshToken !== '' ? { refreshToken } : {}),
    ...(refreshExpiresAt === undefined ? {} : { refreshExpiresAt }),
    ...(domain !== '' ? { domain } : {}),
    ...(uid !== '' ? { uid } : {}),
    ...(uin === undefined ? {} : { uin }),
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
    ...(nickname === undefined ? {} : { nickname }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(enterpriseUserName === undefined ? {} : { enterpriseUserName }),
    lastRefreshAt: issuanceFromJwt(accessToken) ?? Date.now(),
    owner: 'plugin',
  }
}

/** 先试 /v2/plugin/account（旧 /login/account 对任何凭据都回 12151 空 data），再回退 JWT 声明 */
async function collectOAuthCredential(
  session: LoginSession,
  accessToken: string,
  tokenData: Record<string, unknown>,
): Promise<WorkBuddyCredential> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  }
  const domain = firstString(tokenData, ['domain', 'Domain'])
  if (domain !== '') headers['X-Domain'] = domain
  let profile: Record<string, unknown> = {}
  for (const profilePath of [`${API_PREFIX}/account`, `${API_PREFIX}/login/account`]) {
    try {
      const response = await fetch(`${session.base}${profilePath}`, {
        method: 'GET',
        headers,
        signal: timeoutSignal(30_000),
      })
      const document = await readJsonDoc(response)
      if (document === undefined) continue
      const candidate = envelopeData(document)
      if (firstString(candidate, ['uid', 'Uid', 'userId', 'UserID']) === '') continue
      profile = candidate
      break
    } catch {
      /* 资料只是展示元数据，失败继续 */
    }
  }
  return buildOAuthCredential(session, accessToken, tokenData, profile, jwtIdentityOf(accessToken))
}

/** 轮询换取凭据；未完成时返回 pending */
export async function pollWebLogin(key: string): Promise<
  | { status: 'pending' }
  | { status: 'ok'; credential: WorkBuddyCredential }
  | { status: 'expired' }
> {
  const s = sessions.get(key)
  if (!s) return { status: 'expired' }
  if (s.credential) return { status: 'ok', credential: s.credential }
  if (Date.now() > s.expiresAt) {
    sessions.delete(key)
    return { status: 'expired' }
  }
  let resp: Response
  try {
    resp = await fetch(`${s.base}${API_PREFIX}/auth/token?state=${encodeURIComponent(s.state)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: timeoutSignal(30_000),
    })
  } catch {
    return { status: 'pending' }
  }
  const doc = await readJsonDoc(resp)
  if (doc === undefined) return { status: 'pending' }
  // 插件口径：pending 时返回业务错误码，只有 code 0 / 200 才带数据
  const code = typeof doc['code'] === 'number' ? (doc['code'] as number) : -1
  if (code !== 0 && code !== 200) return { status: 'pending' }
  const data = envelopeData(doc)
  const accessToken = firstString(data, ['accessToken', 'access_token', 'AccessToken'])
  if (accessToken === '') return { status: 'pending' }
  let credential: WorkBuddyCredential
  try {
    credential = await collectOAuthCredential(s, accessToken, data)
  } catch {
    credential = buildOAuthCredential(s, accessToken, data, {}, jwtIdentityOf(accessToken))
  }
  s.credential = credential
  sessions.delete(key)
  rememberCredential(credential)
  return { status: 'ok', credential }
}

// ===== 模型目录（对齐 upstream.ts fetchModels / selectCliModels / mergeModelRosters）=====

export function parseUpstreamModel(value: unknown): { id: string; name: string } | undefined {
  if (!isPlainObject(value)) return undefined
  const raw = value as Record<string, unknown>
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  if (id === '' || raw['disabled'] === true) return undefined
  const input = typeof raw['maxInputTokens'] === 'number' ? raw['maxInputTokens'] : 0
  const output = typeof raw['maxOutputTokens'] === 'number' ? raw['maxOutputTokens'] : 0
  if (input <= 0 || output <= 0) return undefined
  const name = typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : id
  return { id, name }
}

export function selectCliModels(rawModels: unknown, agents: unknown): { id: string; name: string }[] {
  const byId = new Map<string, { id: string; name: string }>()
  for (const model of Array.isArray(rawModels) ? rawModels : []) {
    const parsed = parseUpstreamModel(model)
    if (parsed !== undefined) byId.set(parsed.id, parsed)
  }
  let cliIds: readonly string[] | undefined
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (isPlainObject(agent)) {
      const wrapped = agent as Record<string, unknown>
      if (wrapped['name'] === 'cli' && Array.isArray(wrapped['models'])) {
        cliIds = (wrapped['models'] as unknown[]).filter((id): id is string => typeof id === 'string')
        break
      }
    }
  }
  const ids = cliIds !== undefined && cliIds.length > 0 ? cliIds : [...byId.keys()]
  const models = ids
    .filter(id => !ROUTER_MODEL_IDS.has(id))
    .map(id => byId.get(id))
    .filter((model): model is { id: string; name: string } => model !== undefined)
  if (models.length === 0) throw new Error('workbuddy model catalog resolved to an empty list')
  return models
}

export function mergeModelRosters(
  primary: readonly { id: string; name: string }[],
  secondary: readonly { id: string; name: string }[],
): { id: string; name: string }[] {
  const byId = new Map<string, { id: string; name: string }>()
  for (const model of primary) byId.set(model.id, model)
  const merged = [...primary]
  for (const model of secondary) {
    if (byId.has(model.id)) continue
    byId.set(model.id, model)
    merged.push(model)
  }
  return merged
}

/**
 * 拉取区域模型列表；失败回落静态表。
 *
 * v5.43.4 对齐点：
 * 1. 国内版走 copilot.tencent.com 的裸 /v3/config，带 Origin/Referer 与账号身份头
 *    （X-User-Id / X-Enterprise-Id / X-Tenant-Id / X-Domain），失败回退旧目录
 *    /v2/enterprises/personal/models；
 * 2. 国际版以 CLI UA 与 App UA 各读一次 /v3/config 并按 id 合并（CLI 为主）；
 * 3. 过滤 disabled / 缺 token 上限的条目与 auto / default-model 路由器；
 *    名册优先取 agents 里 name==='cli' 的 models 数组。
 */
export async function listModels(region: WorkBuddyRegion, token: string): Promise<{ id: string; name: string }[]> {
  const context = credentialForToken(region, token)
  const readCatalog = async (base: string, configPath: string, headers: Record<string, string>): Promise<{ id: string; name: string }[]> => {
    const response = await fetch(`${base}${configPath}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...headers,
      },
      signal: timeoutSignal(30_000),
    })
    const envelope = await readEnvelope(response, 'WorkBuddy 模型目录')
    if (!response.ok || envelope.code !== 0) {
      throw new Error(`WorkBuddy 模型目录失败（HTTP ${response.status}）${envelope.msg ? '：' + envelope.msg : ''}`)
    }
    const data = isPlainObject(envelope.data) ? (envelope.data as Record<string, unknown>) : {}
    return selectCliModels(data['models'], data['agents'])
  }
  try {
    if (region === 'global') {
      const base = globalBase(context.domain)
      const headers = (userAgent: string): Record<string, string> => ({
        ...catalogIdentityHeaders(context),
        'X-Product': 'SaaS',
        'X-Requested-With': 'XMLHttpRequest',
        'Connection': 'close',
        'User-Agent': userAgent,
      })
      let cliRoster: { id: string; name: string }[] | undefined
      try {
        cliRoster = await readCatalog(base, GLOBAL_CONFIG_PATH, headers(CATALOG_CLI_UA))
      } catch {
        cliRoster = undefined
      }
      let appRoster: { id: string; name: string }[] | undefined
      try {
        appRoster = await readCatalog(base, GLOBAL_CONFIG_PATH, headers(APP_CHANNEL_UA))
      } catch {
        appRoster = undefined
      }
      if (cliRoster !== undefined && appRoster !== undefined) return mergeModelRosters(cliRoster, appRoster)
      if (cliRoster !== undefined) return cliRoster
      if (appRoster !== undefined) return appRoster
    } else {
      const base = CN_CHAT_BASE
      const origin = originReferer(context)
      const headers = {
        Origin: origin,
        Referer: `${origin}/`,
        'User-Agent': PRODUCT_UA,
        ...catalogIdentityHeaders(context),
      }
      try {
        return await readCatalog(base, GLOBAL_CONFIG_PATH, headers)
      } catch {
        /* 回退旧目录 */
      }
      try {
        return await readCatalog(base, MODELS_CATALOG_PATH, headers)
      } catch {
        /* 回落静态表 */
      }
    }
  } catch {
    /* 回落静态表 */
  }
  return FALLBACK_MODELS[region]
}

// ===== 账号列表与积分 =====

/**
 * 列出全部可用账号（本机桌面端 + 已保存的网页登录）。
 * 同一账号在多处出现时以「本机桌面端」为准——它的 token 是活的。
 */
export async function listAccounts(): Promise<WorkBuddyAccount[]> {
  const [local, saved] = await Promise.all([readLocalCredentials(), loadSavedCredential()])
  const out: WorkBuddyAccount[] = []
  const seen = new Set<string>()
  for (const cred of local) {
    const id = workbuddyAccountId(cred)
    const key = `${cred.region}|${id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      id,
      region: cred.region,
      account: cred.account || '(未命名)',
      expiresAt: cred.expiresAt || 0,
      origin: 'local',
      active: false,
    })
  }
  if (saved) {
    const id = workbuddyAccountId(saved)
    const key = `${saved.region}|${id}`
    if (!seen.has(key)) {
      out.push({
        id,
        region: saved.region,
        account: saved.account || '(未命名)',
        expiresAt: saved.expiresAt || 0,
        origin: 'saved',
        active: false,
      })
    }
  }
  return out
}

/**
 * 查账号积分（对齐 upstream.ts fetchCredits）。
 * - 企业账号（enterpriseId 非空）走 /billing/meter/get-enterprise-user-usage（无 /v2）：
 *   响应里的 credit 是已用、limitNum 是总额，剩余 = max(0, limitNum - credit)；
 * - 个人账号走 POST /v2/billing/meter/get-user-resource，按包统计 remaining，
 *   只计入 credits 容量包（CapacityUnit credits/credit，排除 point / resource_points），
 *   优先读 *Precise 字段；used 优先取响应显式字段，否则按 size - remain 估算。
 * 上游不提供/不可读时返回 null——不猜、不用本地统计冒充。
 */
export async function fetchCredits(cred: WorkBuddyCredential): Promise<{ remaining: number; used: number } | null> {
  try {
    const fresh = await maybeRefreshCredential(cred)
    const base = billingBase(fresh)
    if (fresh.enterpriseId !== undefined && fresh.enterpriseId !== '') {
      const response = await fetch(`${base}/billing/meter/get-enterprise-user-usage`, {
        method: 'POST',
        headers: billingHeaders(fresh),
        body: '{}',
        signal: timeoutSignal(30_000),
      })
      const envelope = await readEnvelope(response, 'WorkBuddy 企业积分')
      if (!response.ok || envelope.code !== 0) return null
      const wrapper = isPlainObject(envelope.data) ? (envelope.data as Record<string, unknown>) : {}
      const inner = isPlainObject(wrapper['Data']) ? (wrapper['Data'] as Record<string, unknown>) : wrapper
      const limit = typeof inner['limitNum'] === 'number' && Number.isFinite(inner['limitNum'])
        ? (inner['limitNum'] as number)
        : undefined
      const used = typeof inner['credit'] === 'number' && Number.isFinite(inner['credit'])
        ? (inner['credit'] as number)
        : undefined
      if (limit === undefined || used === undefined) return null
      return { remaining: Math.max(0, limit - used), used }
    }
    const now = new Date()
    const format = (date: Date): string => [
      date.getFullYear().toString().padStart(4, '0'),
      (date.getMonth() + 1).toString().padStart(2, '0'),
      date.getDate().toString().padStart(2, '0'),
    ].join('-') + ' ' + [
      date.getHours().toString().padStart(2, '0'),
      date.getMinutes().toString().padStart(2, '0'),
      date.getSeconds().toString().padStart(2, '0'),
    ].join(':')
    const response = await fetch(`${base}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: billingHeaders(fresh),
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 100,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        PackageEndTimeRangeBegin: format(now),
        PackageEndTimeRangeEnd: format(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
      }),
      signal: timeoutSignal(30_000),
    })
    const envelope = await readEnvelope(response, 'WorkBuddy 积分')
    if (!response.ok || envelope.code !== 0) return null
    const responseWrapper = isPlainObject(envelope.data) ? (envelope.data as Record<string, unknown>) : {}
    const data = isPlainObject(responseWrapper['Response']) ? (responseWrapper['Response'] as Record<string, unknown>) : {}
    const inner = isPlainObject(data['Data']) ? (data['Data'] as Record<string, unknown>) : {}
    const rawAccounts = Array.isArray(inner['Accounts']) ? (inner['Accounts'] as unknown[]) : []
    if (rawAccounts.length === 0) return null
    let remaining = 0
    let computedUsed = 0
    let parsedAny = false
    const nowMs = Date.now()
    const parseDate = (raw: unknown): number | undefined => {
      if (typeof raw === 'number' && raw > 1_000_000_000_000) return raw
      if (typeof raw === 'string' && raw !== '') {
        const parsed = Date.parse(raw)
        if (!Number.isNaN(parsed)) return parsed
      }
      return undefined
    }
    for (const raw of rawAccounts) {
      if (!isPlainObject(raw)) continue
      const account = raw as Record<string, unknown>
      const unitRaw = account['CapacityUnit']
      const hasUnit = typeof unitRaw === 'string' && unitRaw.trim() !== ''
      const unit = hasUnit ? (unitRaw as string).trim().toLowerCase() : ''
      const isCreditsUnit = unit === 'credits' || unit === 'credit'
      const subProductRaw = account['SubProductCode']
      const isResourcePointsSubProduct = typeof subProductRaw === 'string'
        && subProductRaw.trim().toLowerCase().includes('resource_points')
      if (hasUnit ? !isCreditsUnit : isResourcePointsSubProduct) continue
      const numberField = (key: string): number => (typeof account[key] === 'number' ? (account[key] as number) : 0)
      const preciseField = (key: string): number => {
        const precise = account[`${key}Precise`]
        if (typeof precise === 'string' && precise !== '') {
          const parsed = Number.parseFloat(precise)
          if (Number.isFinite(parsed)) return parsed
        }
        if (typeof precise === 'number' && Number.isFinite(precise)) return precise
        return numberField(key)
      }
      const monthly = numberField('CapacityType') === 4
      const size = preciseField('CycleCapacitySize') || preciseField('CapacitySize')
      const hasCycle = account['CycleCapacityRemain'] !== undefined || account['CycleCapacityRemainPrecise'] !== undefined
      const rawRemain = hasCycle ? preciseField('CycleCapacityRemain') : preciseField('CapacityRemain')
      const cappedRemain = rawRemain < 0 ? 0 : rawRemain
      const cycleEndMs = parseDate(account['CycleEndTime'])
      const expiresAtMs = monthly ? undefined : (parseDate(account['ExpiredTime']) ?? cycleEndMs)
      if (!monthly && (cappedRemain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) continue
      remaining += cappedRemain
      if (size > cappedRemain) computedUsed += size - cappedRemain
      parsedAny = true
    }
    if (!parsedAny) return null
    const explicitUsed = ['usedCredit', 'used', 'consume', 'usedCredits']
      .map(key => inner[key])
      .find((value): value is number => typeof value === 'number' && Number.isFinite(value))
    return { remaining, used: explicitUsed !== undefined ? explicitUsed : computedUsed }
  } catch {
    return null
  }
}

// ===== chat =====

function ensureSystemHead(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages) || messages.length === 0) return
  const head = messages[0]
  if (!isPlainObject(head)) return
  const role = (head as Record<string, unknown>)['role']
  if (typeof role === 'string' && role.trim().toLowerCase() === 'system') return
  messages.unshift({ role: 'system', content: WORKBUDDY_FALLBACK_SYSTEM_PROMPT })
}

/** 历史 assistant 的 reasoning_content 镜像到 reasoning（网关只认后者，对齐 issue #390） */
function mirrorReasoningContentField(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const value of messages) {
    if (!isPlainObject(value)) continue
    const message = value as Record<string, unknown>
    if (message['role'] !== 'assistant') continue
    const rc = message['reasoning_content']
    if (typeof rc !== 'string' || rc === '') continue
    if (message['reasoning'] !== undefined) continue
    message['reasoning'] = rc
  }
}

/** 去掉会被网关 11133 拒绝的 reasoning_effort:"off"（与 off-thinking.ts 同一张表） */
function dropRefusedReasoning(obj: Record<string, unknown>): void {
  const effort = obj['reasoning_effort']
  if (typeof effort !== 'string' || effort.trim().toLowerCase() !== 'off') return
  const model = obj['model']
  if (typeof model !== 'string' || !REFUSES_OFF_MODEL_IDS.has(model)) return
  delete obj['reasoning_effort']
}

/** v1.4.13-pre11：最近一次对话消耗的积分，供渲染层记录用量 */
let lastCredits = 0

/**
 * 发一次 chat；返回首个 choice 的正文文本（content）。
 *
 * 网关有两道门，缺一即 400 / code 11128：
 * 1. messages[0] 必须是 system（developer 归一为 system，ensureSystemHead 兜底）；
 * 2. 必须带官方客户端的对话身份三元组 X-Conversation-ID / -Request-ID / -Message-ID
 *    （balanced 档位另发 X-Root-Request-ID，与 Request-ID 同值）。
 * 这个网关**只支持流式**：固定 stream:true，按 SSE 逐块拼内容（兼容裸 NDJSON 行）。
 * 思考字段 reasoning_content / reasoning / reasoning_text 不算正文，不并入返回文本。
 */
export async function chat(cred: WorkBuddyCredential, model: string, messages: unknown[], temperature = 0.7): Promise<string> {
  const fresh = await maybeRefreshCredential(cred)
  const wire: unknown[] = Array.isArray(messages)
    ? messages.map(value => (isPlainObject(value) ? { ...(value as Record<string, unknown>) } : value))
    : []
  for (const value of wire) {
    if (!isPlainObject(value)) continue
    const message = value as Record<string, unknown>
    // 网关拒绝 developer 角色（11128），等价角色是 system
    if (message['role'] === 'developer') message['role'] = 'system'
  }
  const bodyObj: Record<string, unknown> = { model, messages: wire, temperature, stream: true }
  ensureSystemHead(bodyObj)
  mirrorReasoningContentField(bodyObj)
  dropRefusedReasoning(bodyObj)
  const bodyJson = JSON.stringify(bodyObj)
  const resp = await fetch(`${chatBase(fresh)}/v2/chat/completions`, {
    method: 'POST',
    headers: {
      ...chatHeaders(fresh, bodyJson),
      Accept: 'text/event-stream',
      Authorization: `Bearer ${fresh.accessToken}`,
    },
    body: bodyJson,
  })
  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    const detail = body ? '：' + upstreamErrorMessage(body) : ''
    throw new Error(`WorkBuddy 请求失败（${resp.status}）${detail}`)
  }
  const raw = await resp.text()
  let text = ''
  let thinking = ''
  /** 本次对话消耗的积分（上游在 usage 块里给，只认 usage.credit） */
  let creditsUsed = 0
  for (const line of raw.split(/\r?\n/)) {
    let payload = ''
    if (line.startsWith('data:')) {
      payload = line.slice(5).trim()
    } else if (line.trim().startsWith('{')) {
      // 兼容把帧直接按行输出的代理（NDJSON）
      payload = line.trim()
    } else {
      continue
    }
    if (!payload || payload === '[DONE]') continue
    try {
      const chunk = JSON.parse(payload) as Record<string, unknown>
      const code = typeof chunk['code'] === 'number' ? (chunk['code'] as number) : 0
      if (code !== 0) {
        const msg = typeof chunk['msg'] === 'string'
          ? chunk['msg']
          : (typeof chunk['message'] === 'string' ? chunk['message'] : '')
        throw new Error(`WorkBuddy 返回错误 ${code}${msg ? '：' + msg : ''}`)
      }
      const usage = chunk['usage']
      if (isPlainObject(usage)) {
        const credit = (usage as Record<string, unknown>)['credit']
        if (typeof credit === 'number' && Number.isFinite(credit) && credit >= 0) creditsUsed = credit
      }
      const choices = chunk['choices']
      const first = Array.isArray(choices) ? choices[0] : undefined
      if (!isPlainObject(first)) continue
      const delta = (first as Record<string, unknown>)['delta']
      if (!isPlainObject(delta)) continue
      const d = delta as Record<string, unknown>
      // 思考字段（reasoning_content / reasoning / reasoning_text）与正文分开统计
      for (const field of ['reasoning_content', 'reasoning', 'reasoning_text'] as const) {
        const value = d[field]
        if (typeof value === 'string') thinking += value
      }
      const content = d['content']
      if (typeof content === 'string') text += content
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('WorkBuddy 返回错误')) throw e
      /* 单块解析失败不致命 */
    }
  }
  if (!text.trim()) {
    if (thinking.trim() !== '') throw new Error('WorkBuddy 仅返回思考内容，没有最终回答')
    throw new Error('WorkBuddy 返回内容为空')
  }
  // 积分随最后一次调用累积到进程内，由 wb:last-credits 取走（不污染返回值）
  lastCredits = creditsUsed
  return text
}

export function registerWorkBuddyHandlers(): void {
  ipcMain.handle('wb:local-credentials', async () => readLocalCredentials())
  ipcMain.handle('wb:saved-credential', async () => loadSavedCredential())
  ipcMain.handle('wb:start-login', async (_e, region: WorkBuddyRegion) => {
    try {
      const r = await startWebLogin(region === 'global' ? 'global' : 'cn')
      await shell.openExternal(r.url)
      return { ok: true, key: r.key }
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle('wb:poll-login', async (_e, key: string) => pollWebLogin(key))
  ipcMain.handle('wb:save-credential', async (_e, cred: WorkBuddyCredential) => {
    try {
      await saveCredential(cred)
      return { ok: true }
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle('wb:models', async (_e, region: WorkBuddyRegion, token: string) => listModels(region, token))
  ipcMain.handle('wb:accounts', async () => listAccounts())
  ipcMain.handle('wb:credits', async (_e, cred: WorkBuddyCredential) => fetchCredits(cred))
  ipcMain.handle('wb:last-credits', async () => lastCredits)
  ipcMain.handle('wb:chat', async (_e, cred: WorkBuddyCredential, model: string, messages: unknown[], temperature?: number) =>
    chat(cred, model, messages, temperature),
  )
}
