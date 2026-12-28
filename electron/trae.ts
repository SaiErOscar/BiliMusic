/**
 * Trae 中国版（个人版 / cn）接入。
 *
 * 实现对齐上游插件 dsh-connect-trae v4.20.5（MIT，作者 dingminhua）的以下模块：
 * - paths.ts / decrypt.ts：桌面端 storage.json 的 iCubeAuthInfo 解密、CLI 裸 JWT
 * - auth.ts / identity.ts：凭据规范化、区域判定、设备身份（machine/device id + 设备密钥）
 * - refresh.ts：ExchangeToken（DeviceProof + 旧协议兜底）刷新令牌
 * - protocol.ts / agent-v3.ts：国内版 chat 走 agent-v3 create_agent_task，
 *   AES-256-GCM 加密请求体 + 专用请求头 + SSE 解析
 * - solo.ts：模型目录 get_detail_param（function=solo_agent）
 * - usage.ts：api.trae.cn 的 web_user_ent_usage 积分查询
 *
 * 只实现中国版个人账号：读取本机 Trae CN 客户端登录态或 ~/.trae-cn/trae-jwt-token，
 * 过滤 sg / solo-sg / enterprise（tenantId）凭据；不提供网页登录流程。
 */

import { app, ipcMain } from 'electron'
import { promises as fs } from 'fs'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, sign as signPayload } from 'crypto'
import { execFileSync } from 'child_process'
import { cpus, homedir, hostname, release, userInfo } from 'os'
import path from 'path'

// ===== 常量（与上游 paths.ts / region.ts / protocol.ts / agent-v3.ts / usage.ts 一致）=====

export const TRAE_AUTH_STORAGE_KEY = 'iCubeAuthInfo://icube.cloudide'
export const TRAE_CN_APP_NAME = 'Trae CN'
export const TRAE_CN_APP_ALIASES = ['Trae CN', 'trae-cn'] as const
export const TRAE_CLI_HOME = '.trae-cn'
export const TRAE_CLI_TOKEN_FILENAME = 'trae-jwt-token'
export const TRAE_CN_HOST = 'https://api.trae.cn'
export const TRAE_CHAT_GATEWAY = 'https://trae-api-cn.mchost.guru'
export const TRAE_REMOTE_BASE = 'https://solo.trae.cn/api/remote/v1'
export const TRAE_PAY_BASE = 'https://api.trae.cn'
export const TRAE_PAY_USAGE_PATH = '/trae/api/v2/pay/web_user_ent_usage'
export const TRAE_AGENT_V3_ORIGIN = 'https://api5-normal.mchost.guru'
export const TRAE_CN_AGENT_TASK_PATH = '/api/agent/v3/create_agent_task'
export const TRAE_SOLO_MODELS_PATH = '/api/ide/v1/get_detail_param'
export const TRAE_EXCHANGE_TOKEN_PATH = '/trae/api/v3/oauth/ExchangeToken'
export const TRAE_LEGACY_EXCHANGE_TOKEN_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken'
export const TRAE_EXCHANGE_CLIENT_ID = 'ono9krqynydwx5'
export const TRAE_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000
export const TRAE_VERSION_CODE_FALLBACK = '20261124'
export const TRAE_AGENT_V3_FALLBACK_VERSION = '3.4.38'
export const TRAE_AGENT_V3_AVAILABLE_TOOL_SLOTS = 16
export const TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
const TRAE_AGENT_V3_UPLOAD_URL_PATH = '/api/ide/v1/get_resource_upload_url'
const TRAE_AGENT_V3_UPLOAD_COMMIT_PATH = '/api/ide/v1/commit_resource_upload_result'
const AVAILABLE_TERMINAL_TEXT = '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>'

export type TraeEdition = 'cn'
export type TraeCredentialSource = 'desktop' | 'cli' | 'saved'
export type TraeRegion = 'cn' | 'ai' | 'us'

export interface TraeUidFusionInfo {
  businessUid?: string
  oldUid?: string
  newUid?: string
  businessStatus?: number
}

/** 与上游 TraeCredential 同形（只保留中国版字段），source 额外含本应用保存态 'saved' */
export interface TraeCredential {
  accessToken: string
  refreshToken?: string
  userId: string
  accountName?: string
  tenantId?: string
  host: string
  userRegion?: string
  uidFusionInfo?: TraeUidFusionInfo
  expiresAtMs: number
  refreshExpiresAtMs?: number
  edition: TraeEdition
  source: TraeCredentialSource
}

export interface TraeAccount {
  id: string
  accountName: string
  userId: string
  edition: TraeEdition
  source: TraeCredentialSource
  expiresAtMs: number
  refreshExpiresAtMs?: number
  active: boolean
}

export interface TraeDeviceKeyPair {
  privateKeyPEM: string
  publicKeyPEM: string
}

/** 上游 identity.ts 的 TraeIdentity（只留 cn） */
interface TraeDeviceIdentity {
  edition: TraeEdition
  machineId: string
  deviceId: string
  appVersion?: string
  buildVersion?: string
  deviceBrand?: string
  deviceCpu?: string
  deviceName?: string
  deviceModel?: string
  deviceKeyPair?: TraeDeviceKeyPair
  osVersion: string
  platform: NodeJS.Platform
}

export interface TraeStorageCandidate {
  edition: TraeEdition
  path: string
  source: 'desktop' | 'cli'
}

// ===== 小工具 =====

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function textValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part
        const record = asRecord(part)
        return record === undefined ? '' : asString(record['text'])
      })
      .join('')
  }
  return typeof value === 'string' ? value : ''
}

function unique(values: (string | undefined)[]): string[] {
  const out: string[] = []
  for (const value of values) {
    if (typeof value === 'string' && value !== '' && !out.includes(value)) out.push(value)
  }
  return out
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function timeToMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value > 1e12 ? value : value * 1000
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

// ===== decrypt.ts：iCubeAuthInfo 解密 =====

type EncryptionType = 'aes' | 'aes-private'

const SALT_A = Uint8Array.from([82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37])
const SALT_B = Uint8Array.from([31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125])
const SALT_C = Uint8Array.from([191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176, 135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156, 51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6, 18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209])
const SALT_D = Uint8Array.from([246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145, 50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106, 175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154, 86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170])

function xor(a: Uint8Array, b: Uint8Array): Buffer {
  return Buffer.from(a.map((value, index) => value ^ (b[index] ?? 0)))
}

function encryptionType(header: Buffer): EncryptionType {
  if (header.equals(Buffer.from([0x74, 0x63, 0x05, 0x10, 0x00, 0x00]))) return 'aes'
  if (header.equals(Buffer.from([18, 57, 32, 32, 2, 3]))) return 'aes-private'
  throw new Error('unsupported Trae auth encryption header')
}

/** 解密 storage.json 中的 iCubeAuthInfo 值（[6B 头][32B random][AES-128-CBC]） */
export function decryptTraeStorageValue(encoded: string): string {
  const buffer = Buffer.from(encoded, 'base64')
  if (buffer.length <= 102) throw new Error('Trae auth ciphertext is too short')
  const type = encryptionType(buffer.subarray(0, 6))
  const random = buffer.subarray(6, 38)
  const encrypted = buffer.subarray(38)
  const salt = type === 'aes-private' ? xor(SALT_C, SALT_D) : xor(SALT_A, SALT_B)
  const first = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([first, salt])).digest()
  const decipher = createDecipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
  if (decrypted.length < 64) throw new Error('Trae auth plaintext is too short')
  const expected = decrypted.subarray(0, 64)
  const plaintext = decrypted.subarray(64)
  const actual = createHash('sha512').update(plaintext).digest()
  if (!expected.equals(actual)) throw new Error('Trae auth integrity check failed')
  return plaintext.toString('utf8')
}

export function parseTraeAuthValue(value: string): unknown {
  const trimmed = value.trim()
  if (trimmed === '') throw new Error('Trae auth value is empty')
  const plaintext = trimmed.startsWith('{') ? trimmed : decryptTraeStorageValue(trimmed)
  return JSON.parse(plaintext) as unknown
}

export function parseTraeStorageDocument(text: string): unknown {
  const parsed = JSON.parse(text) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Trae storage document must be an object')
  const value = (parsed as Record<string, unknown>)[TRAE_AUTH_STORAGE_KEY]
  if (typeof value !== 'string') throw new Error(`Trae storage document has no ${TRAE_AUTH_STORAGE_KEY}`)
  return parseTraeAuthValue(value)
}

export interface TraeCliTokenClaims {
  accessToken: string
  userId: string
  expiresAtMs?: number
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | undefined {
  try {
    const padded = segment.replace(/-/g, '+').replace(/_/g, '/')
    const decoded = Buffer.from(padded, 'base64').toString('utf8')
    const parsed = JSON.parse(decoded) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** 解析 ~/.trae-cn/trae-jwt-token（裸 JWT 或 JSON 包装） */
export function parseTraeCliToken(text: string): TraeCliTokenClaims {
  const trimmed = text.trim()
  if (trimmed === '') throw new Error('Trae CLI token file is empty')
  let token = trimmed
  if (trimmed.startsWith('{')) {
    const envelope = JSON.parse(trimmed) as Record<string, unknown>
    const candidate = envelope['token'] ?? envelope['accessToken'] ?? envelope['jwt']
    if (typeof candidate !== 'string' || candidate.trim() === '') throw new Error('Trae CLI token document has no token field')
    token = candidate.trim()
  }
  const segments = token.split('.')
  if (segments.length !== 3 || segments.some((segment) => segment === '')) throw new Error('Trae CLI token is not a three-part JWT')
  const payload = decodeBase64UrlJson(segments[1]!)
  if (payload === undefined) throw new Error('Trae CLI token payload is not decodable JSON')
  const data = typeof payload['data'] === 'object' && payload['data'] !== null && !Array.isArray(payload['data'])
    ? (payload['data'] as Record<string, unknown>)
    : undefined
  const userId = typeof data?.['user_id'] === 'string' ? data['user_id'] : undefined
  if (userId === undefined || userId === '') throw new Error('Trae CLI token has no data.user_id claim')
  const exp = payload['exp']
  const expiresAtMs = typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined
  return { accessToken: token, userId, ...(expiresAtMs === undefined ? {} : { expiresAtMs }) }
}

// ===== 路径（只探测中国版：Trae CN 桌面端 + ~/.trae-cn CLI）=====

export function traeCliTokenPath(): string {
  const home = homedir()
  const root = process.platform === 'win32' ? (nonEmpty(process.env.USERPROFILE) ?? home) : home
  return path.join(root, TRAE_CLI_HOME, TRAE_CLI_TOKEN_FILENAME)
}

export function traeStorageCandidates(): TraeStorageCandidate[] {
  const home = homedir()
  const result: TraeStorageCandidate[] = []
  let appNames: readonly string[] = TRAE_CN_APP_ALIASES
  let roots: string[] = []
  if (process.platform === 'win32') {
    roots = unique([process.env.APPDATA, path.join(home, 'AppData', 'Roaming')])
    appNames = TRAE_CN_APP_ALIASES
  } else if (process.platform === 'darwin') {
    roots = [path.join(home, 'Library', 'Application Support')]
    appNames = [TRAE_CN_APP_NAME]
  } else {
    roots = [process.env.XDG_CONFIG_HOME || path.join(home, '.config')]
    appNames = ['trae-cn', TRAE_CN_APP_NAME]
  }
  for (const root of roots) {
    for (const appName of appNames) {
      result.push({ edition: 'cn', path: path.join(root, appName, 'User', 'globalStorage', 'storage.json'), source: 'desktop' })
    }
  }
  // CLI 只探测国内版 ~/.trae-cn；国际版 ~/.trae 不在此列
  result.push({ edition: 'cn', path: traeCliTokenPath(), source: 'cli' })
  return result
}

// ===== auth.ts：规范化与区域判定 =====

function userRegionOf(value: unknown): string | undefined {
  const raw = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)['region']
    : value
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

function hostOfCredential(value: Record<string, unknown>, account: Record<string, unknown> | undefined): string {
  const top = optionalString(value['host'])
  if (top !== undefined) return top
  const boot = account?.['saasBootConfig']
  if (typeof boot === 'object' && boot !== null && !Array.isArray(boot)) {
    const apiHost = optionalString((boot as Record<string, unknown>)['apiHost'])
    if (apiHost !== undefined) return apiHost
  }
  return ''
}

export function normalizeTraeUidFusionInfo(value: unknown): TraeUidFusionInfo | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const businessUid = optionalString(record['businessUid'])
  const oldUid = optionalString(record['oldUid'])
  const newUid = optionalString(record['newUid'])
  const businessStatus = typeof record['businessStatus'] === 'number' && Number.isFinite(record['businessStatus'])
    ? record['businessStatus']
    : undefined
  if (businessUid === undefined && oldUid === undefined && newUid === undefined && businessStatus === undefined) return undefined
  return {
    ...(businessUid === undefined ? {} : { businessUid }),
    ...(oldUid === undefined ? {} : { oldUid }),
    ...(newUid === undefined ? {} : { newUid }),
    ...(businessStatus === undefined ? {} : { businessStatus }),
  }
}

/** 上游 normalizeTraeCredential：展开 storage.json 解密后的 iCubeAuthInfo */
export function normalizeTraeCredential(raw: unknown, edition: TraeEdition, source: TraeCredentialSource): TraeCredential | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const accessToken = optionalString(value['token']) ?? optionalString(value['accessToken'])
  if (accessToken === undefined) return undefined
  const expiresAtMs = timeToMs(value['expiredAt'] ?? value['expiresAt']) ?? 0
  const refreshExpiresAtMs = timeToMs(value['refreshExpiredAt'] ?? value['refreshExpiresAt'])
  const refreshToken = optionalString(value['refreshToken'])
  const userRegion = userRegionOf(value['userRegion'])
  const account = typeof value['account'] === 'object' && value['account'] !== null && !Array.isArray(value['account'])
    ? (value['account'] as Record<string, unknown>)
    : undefined
  const accountName = optionalString(account?.['username'])
  const uidFusionInfo = normalizeTraeUidFusionInfo(value['uidFusionInfo'])
  const tenantId = optionalString(account?.['tenant_id']) ?? (typeof account?.['tenant_id'] === 'number' ? String(account['tenant_id']) : undefined)
  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    userId: optionalString(value['userId']) ?? '',
    ...(accountName === undefined ? {} : { accountName }),
    ...(tenantId === undefined ? {} : { tenantId }),
    host: hostOfCredential(value, account),
    ...(userRegion === undefined ? {} : { userRegion }),
    ...(uidFusionInfo === undefined ? {} : { uidFusionInfo }),
    expiresAtMs,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    edition,
    source,
  }
}

export function regionOfUserRegion(value: unknown): TraeRegion | undefined {
  let raw: unknown = value
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) raw = (value as Record<string, unknown>)['region']
  if (typeof raw !== 'string') return undefined
  const lowered = raw.trim().toLowerCase()
  if (lowered === 'cn') return 'cn'
  if (lowered === 'sg' || lowered === 'ai') return 'ai'
  if (lowered === 'us') return 'us'
  return undefined
}

export function regionOfHost(host: string | undefined): TraeRegion | undefined {
  if (host === undefined) return undefined
  const trimmed = host.trim()
  if (trimmed === '') return undefined
  let hostnameValue: string
  try {
    hostnameValue = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`).hostname
  } catch {
    return undefined
  }
  if (hostnameValue === 'traeapi.us' || hostnameValue.endsWith('.traeapi.us')) return 'us'
  if (hostnameValue === 'trae.ai' || hostnameValue.endsWith('.trae.ai')) return 'ai'
  if (hostnameValue === 'trae.cn' || hostnameValue.endsWith('.trae.cn') || hostnameValue.endsWith('.trae.com.cn')) return 'cn'
  return undefined
}

export function regionOfCredential(credential: Pick<TraeCredential, 'edition' | 'host' | 'userRegion'>): TraeRegion {
  return regionOfUserRegion(credential.userRegion)
    ?? regionOfHost(credential.host)
    ?? (credential.edition === 'cn' ? 'cn' : 'ai')
}

export function isEnterpriseAccount(credential: Pick<TraeCredential, 'tenantId'> | undefined): boolean {
  return credential?.tenantId !== undefined && credential.tenantId.trim() !== ''
}

/** 仅接受中国版个人账号：过滤 sg / solo-sg（区域）与 enterprise（tenantId） */
export function isCnPersonalCredential(credential: Pick<TraeCredential, 'edition' | 'host' | 'userRegion' | 'tenantId'>): boolean {
  if (credential.edition !== 'cn') return false
  if (isEnterpriseAccount(credential)) return false
  return regionOfCredential(credential) === 'cn'
}

export function traeAccountId(credential: Pick<TraeCredential, 'edition' | 'userId' | 'accountName' | 'uidFusionInfo'>): string {
  const canonicalUserId = credential.uidFusionInfo?.newUid
    || credential.uidFusionInfo?.businessUid
    || credential.userId
    || credential.accountName
    || 'unknown'
  const stable = `${credential.edition}\0${canonicalUserId}`
  return createHash('sha256').update(stable).digest('hex').slice(0, 24)
}

// ===== 读取本机凭据 =====

export async function readLocalCredentials(): Promise<TraeCredential[]> {
  const found: TraeCredential[] = []
  for (const candidate of traeStorageCandidates()) {
    try {
      const text = await fs.readFile(candidate.path, 'utf8')
      let credential: TraeCredential | undefined
      if (candidate.source === 'cli') {
        const claims = parseTraeCliToken(text)
        credential = normalizeTraeCredential({
          token: claims.accessToken,
          userId: claims.userId,
          host: TRAE_CN_HOST,
          expiredAt: claims.expiresAtMs,
        }, 'cn', 'cli')
      } else {
        credential = normalizeTraeCredential(parseTraeStorageDocument(text), 'cn', 'desktop')
      }
      if (credential === undefined) continue
      if (!isCnPersonalCredential(credential)) continue
      const key = credential.userId || credential.accountName || ''
      const index = found.findIndex((existing) => (existing.userId || existing.accountName || '') === key)
      if (index === -1) found.push(credential)
      else if (credential.expiresAtMs > found[index]!.expiresAtMs) {
        const previous = found[index]!
        found[index] = { ...credential, ...(previous.uidFusionInfo === undefined ? {} : { uidFusionInfo: { ...credential.uidFusionInfo, ...previous.uidFusionInfo } }) }
      }
    } catch {
      /* 单个候选坏文件/不存在不影响其它候选 */
    }
  }
  const now = Date.now()
  return found.sort((a, b) => {
    const av = a.expiresAtMs > now ? 1 : 0
    const bv = b.expiresAtMs > now ? 1 : 0
    if (av !== bv) return bv - av
    return b.expiresAtMs - a.expiresAtMs
  })
}

// ===== 凭据持久化（userData/trae.json，敏感字段经 safeStorage 加密）=====

const CRED_FILE = 'trae.json'

interface SavedTraeFile {
  enc?: string
  userId?: string
  accountName?: string
  tenantId?: string
  host?: string
  userRegion?: string
  expiresAtMs?: number
  refreshExpiresAtMs?: number
  edition?: string
  deviceKeyEnc?: string
  deviceId?: string
  machineId?: string
  appVersion?: string
  buildVersion?: string
}

function credPath(): string {
  return path.join(app.getPath('userData'), CRED_FILE)
}

export async function loadSavedCredential(): Promise<TraeCredential | null> {
  try {
    const { safeStorage } = await import('electron')
    const raw = JSON.parse(await fs.readFile(credPath(), 'utf8')) as SavedTraeFile
    if (!raw.enc || !safeStorage.isEncryptionAvailable()) return null
    const tokens = JSON.parse(safeStorage.decryptString(Buffer.from(raw.enc, 'base64'))) as { accessToken?: string; refreshToken?: string }
    if (!tokens.accessToken) return null
    return {
      accessToken: tokens.accessToken,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      userId: raw.userId || '',
      ...(raw.accountName ? { accountName: raw.accountName } : {}),
      ...(raw.tenantId ? { tenantId: raw.tenantId } : {}),
      host: raw.host || '',
      ...(raw.userRegion ? { userRegion: raw.userRegion } : {}),
      expiresAtMs: raw.expiresAtMs || 0,
      ...(raw.refreshExpiresAtMs ? { refreshExpiresAtMs: raw.refreshExpiresAtMs } : {}),
      edition: 'cn',
      source: 'saved',
    }
  } catch {
    return null
  }
}

export async function saveCredential(cred: TraeCredential): Promise<void> {
  const { safeStorage } = await import('electron')
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用，拒绝以明文保存 Trae 中国版凭据')
  const identity = await readTraeIdentity().catch(() => undefined)
  const payload: SavedTraeFile = {
    enc: safeStorage.encryptString(JSON.stringify({ accessToken: cred.accessToken, refreshToken: cred.refreshToken || '' })).toString('base64'),
    userId: cred.userId || '',
    accountName: cred.accountName || '',
    tenantId: cred.tenantId || '',
    host: cred.host || '',
    userRegion: cred.userRegion || '',
    expiresAtMs: cred.expiresAtMs || 0,
    refreshExpiresAtMs: cred.refreshExpiresAtMs || 0,
    edition: 'cn',
    deviceKeyEnc: identity?.deviceKeyPair ? safeStorage.encryptString(JSON.stringify(identity.deviceKeyPair)).toString('base64') : '',
    deviceId: identity?.deviceId || '',
    machineId: identity?.machineId || '',
    appVersion: identity?.appVersion || '',
    buildVersion: identity?.buildVersion || '',
  }
  await fs.mkdir(path.dirname(credPath()), { recursive: true })
  await fs.writeFile(credPath(), JSON.stringify(payload, null, 2), 'utf8')
}

async function readSavedDeviceSnapshot(): Promise<Partial<TraeDeviceIdentity> | undefined> {
  try {
    const { safeStorage } = await import('electron')
    const raw = JSON.parse(await fs.readFile(credPath(), 'utf8')) as SavedTraeFile
    if (!raw.deviceKeyEnc || !safeStorage.isEncryptionAvailable()) return undefined
    const pair = JSON.parse(safeStorage.decryptString(Buffer.from(raw.deviceKeyEnc, 'base64'))) as TraeDeviceKeyPair
    if (!pair.privateKeyPEM || !pair.publicKeyPEM) return undefined
    return {
      ...(raw.deviceId ? { deviceId: raw.deviceId } : {}),
      ...(raw.machineId ? { machineId: raw.machineId } : {}),
      ...(raw.appVersion ? { appVersion: raw.appVersion } : {}),
      ...(raw.buildVersion ? { buildVersion: raw.buildVersion } : {}),
      deviceKeyPair: pair,
    }
  } catch {
    return undefined
  }
}

// ===== identity.ts：设备身份（x-device-id / x-machine-id / 设备密钥）=====

const ICUBE_DC_PREFIX = 'iCubeAuthInfo://icube-dc:'

interface DeviceCenterEntry {
  key: string
  deviceId: string
}

function canonicalDeviceCenterEntry(storage: Record<string, unknown>): DeviceCenterEntry | undefined {
  const entries = Object.keys(storage)
    .filter((key) => key.startsWith(ICUBE_DC_PREFIX))
    .map((key) => ({ key, suffix: key.slice(ICUBE_DC_PREFIX.length) }))
    .filter((entry) => entry.suffix !== '')
  const numeric = entries.filter((entry) => /^\d+$/.test(entry.suffix))
  if (numeric.length === 1) return { key: numeric[0]!.key, deviceId: numeric[0]!.suffix }
  if (entries.length === 1) return { key: entries[0]!.key, deviceId: entries[0]!.suffix }
  return undefined
}

export function deviceKeyPairOf(storage: Record<string, unknown>, resolved?: DeviceCenterEntry): TraeDeviceKeyPair | undefined {
  const entry = resolved ?? canonicalDeviceCenterEntry(storage)
  if (entry === undefined) return undefined
  const encoded = storage[entry.key]
  if (typeof encoded !== 'string' || encoded.trim() === '') return undefined
  try {
    const plaintext = parseTraeAuthValue(encoded)
    if (typeof plaintext !== 'object' || plaintext === null || Array.isArray(plaintext)) return undefined
    const value = plaintext as Record<string, unknown>
    const privateKeyPEM = nonEmpty(value['privateKeyPEM'])
    const publicKeyPEM = nonEmpty(value['publicKeyPEM'])
    return privateKeyPEM === undefined || publicKeyPEM === undefined ? undefined : { privateKeyPEM, publicKeyPEM }
  } catch {
    return undefined
  }
}

function safeUsername(): string | undefined {
  try {
    return nonEmpty(userInfo().username)
  } catch {
    return undefined
  }
}

async function firstReadable(paths: readonly string[]): Promise<string | undefined> {
  for (const file of paths) {
    try {
      const text = await fs.readFile(file, 'utf8')
      return text
    } catch {
      /* 试下一个 */
    }
  }
  return undefined
}

export async function readTraeIdentity(): Promise<TraeDeviceIdentity> {
  const platform = process.platform
  const osLabel = platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform
  for (const candidate of traeStorageCandidates()) {
    if (candidate.source !== 'desktop') continue
    try {
      const text = await fs.readFile(candidate.path, 'utf8')
      const storage = JSON.parse(text) as Record<string, unknown>
      const appRoot = path.dirname(path.dirname(path.dirname(candidate.path)))
      const machineText = await fs.readFile(path.join(appRoot, 'machineid'), 'utf8').catch(() => '')
      const dcEntry = canonicalDeviceCenterEntry(storage)
      const telemetryMachine = nonEmpty(storage['telemetry.machineId'])
      const devDevice = nonEmpty(storage['telemetry.devDeviceId'])
      const machineId = telemetryMachine
        ?? nonEmpty(machineText)
        ?? createHash('sha256').update(`trae-cn\0${hostname()}\0${safeUsername() ?? 'unknown-user'}`).digest('hex')
      const deviceId = dcEntry?.deviceId ?? devDevice ?? createHash('sha256').update(machineId).digest('hex').slice(0, 32)
      const buildVersion = nonEmpty(storage['iCubeLastVersion'])
      const productPaths: string[] = []
      if (platform === 'win32') {
        for (const root of unique([process.env.LOCALAPPDATA, path.join(homedir(), 'AppData', 'Local')])) {
          for (const spelling of TRAE_CN_APP_ALIASES) productPaths.push(path.join(root, 'Programs', spelling, 'resources', 'app', 'product.json'))
        }
      } else if (platform === 'darwin') {
        productPaths.push('/Applications/Trae CN.app/Contents/Resources/app/product.json')
      }
      let appVersion: string | undefined
      for (const productPath of productPaths) {
        try {
          const product = JSON.parse(await fs.readFile(productPath, 'utf8')) as Record<string, unknown>
          appVersion = nonEmpty(product['appVersion'])
          if (appVersion !== undefined) break
        } catch {
          /* 试下一个 */
        }
      }
      const deviceName = safeUsername()
      const deviceKeyPair = deviceKeyPairOf(storage, dcEntry)
      return {
        edition: 'cn',
        machineId,
        deviceId,
        ...(appVersion === undefined ? {} : { appVersion }),
        ...(buildVersion === undefined ? {} : { buildVersion }),
        ...(deviceName === undefined ? {} : { deviceName }),
        deviceCpu: cpus()[0]?.model.split(' ')[0],
        ...(deviceKeyPair === undefined ? {} : { deviceKeyPair }),
        osVersion: `${osLabel} ${release()}`,
        platform,
      }
    } catch {
      /* 该安装不可读，试下一个 */
    }
  }
  return readTraeCliIdentity(platform, osLabel)
}

async function readTraeCliIdentity(platform: NodeJS.Platform, osLabel: string): Promise<TraeDeviceIdentity> {
  const home = homedir()
  const cliHome = path.join(home, TRAE_CLI_HOME)
  const readJson = async (file: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown
      return asRecord(parsed)
    } catch {
      return undefined
    }
  }
  const argv = await readJson(path.join(cliHome, 'argv.json'))
  const version = await readJson(path.join(cliHome, 'builtin', 'ide_version.json'))
  const host = nonEmpty(process.env.HOSTNAME) ?? hostname() ?? 'unknown-host'
  const user = nonEmpty(process.env.USER) ?? nonEmpty(process.env.USERNAME) ?? userInfo().username
  const deviceId = nonEmpty(argv?.['crash-reporter-id']) ?? createHash('sha256').update(`trae-cli\0${host}\0${user}`).digest('hex').slice(0, 32)
  const machineId = createHash('sha256').update(`trae-cli-machine\0${deviceId}\0${host}`).digest('hex')
  const appVersion = nonEmpty(version?.['version'])
  return {
    edition: 'cn',
    machineId,
    deviceId,
    ...(appVersion === undefined ? {} : { appVersion }),
    deviceCpu: cpus()[0]?.model.split(' ')[0],
    osVersion: `${osLabel} ${release()}`,
    platform,
  }
}

/** 结合已保存的设备快照：只有本机 storage 读不到密钥时才用快照补齐 */
async function identityForRequests(): Promise<TraeDeviceIdentity> {
  const identity = await readTraeIdentity()
  if (identity.deviceKeyPair) return identity
  const snapshot = await readSavedDeviceSnapshot()
  if (snapshot?.deviceKeyPair) {
    return {
      ...identity,
      deviceKeyPair: snapshot.deviceKeyPair,
      ...(identity.appVersion === undefined && snapshot.appVersion ? { appVersion: snapshot.appVersion } : {}),
      ...(identity.buildVersion === undefined && snapshot.buildVersion ? { buildVersion: snapshot.buildVersion } : {}),
    }
  }
  return identity
}

// ===== refresh.ts：ExchangeToken（DeviceProof + 旧协议兜底）=====

export interface TraeRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresAtMs: number
  refreshExpiresAtMs?: number
  host?: string
}

function normalizeHost(host: string): string {
  const value = host.trim()
  if (value === '') throw new Error('Trae refresh host is missing')
  return value.replace(/\/$/, '')
}

function refreshHostOf(credential: TraeCredential): string {
  const claimed = typeof credential.host === 'string' ? credential.host.trim() : ''
  return normalizeHost(claimed !== '' ? claimed : TRAE_CN_HOST)
}

function osInfoOf(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform
}

function traeDeviceProofMessage(input: { path: string; clientId: string; refreshToken: string; timestamp: number; nonce: string }): string {
  return ['POST', input.path, input.clientId, input.refreshToken, String(input.timestamp), input.nonce].join('\n')
}

export function signTraeDeviceProof(input: { path: string; clientId: string; refreshToken: string; privateKeyPEM: string; timestamp?: number; nonce?: string }): { Signature: string; Timestamp: number; Nonce: string } {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000)
  const nonce = input.nonce ?? randomBytes(16).toString('hex')
  const message = traeDeviceProofMessage({ path: input.path, clientId: input.clientId, refreshToken: input.refreshToken, timestamp, nonce })
  const Signature = signPayload('sha256', Buffer.from(message), input.privateKeyPEM).toString('base64')
  return { Signature, Timestamp: timestamp, Nonce: nonce }
}

export function traeDeviceInfoBody(device: TraeDeviceIdentity): Record<string, unknown> {
  const os = osInfoOf(device.platform)
  return {
    DeviceID: device.deviceId,
    MachineID: device.machineId,
    PlatformCode: 'IDE_PC',
    DeviceType: 'PC',
    ...(device.deviceName === undefined ? {} : { DeviceName: device.deviceName }),
    ...(device.deviceModel === undefined ? {} : { DeviceModel: device.deviceModel }),
    ...(device.appVersion === undefined ? {} : { ClientVersion: device.appVersion }),
    ...(device.deviceKeyPair === undefined ? {} : { DevicePublicKey: device.deviceKeyPair.publicKeyPEM }),
    ...(device.deviceBrand === undefined ? {} : { DeviceBrand: device.deviceBrand }),
    ...(device.deviceCpu === undefined ? {} : { DeviceCPU: device.deviceCpu }),
    OSInfo: os,
    OSVersion: device.osVersion || `${os} ${hostname()}`,
  }
}

function outcomeOf(payload: { Result?: Record<string, unknown> }, label: string): TraeRefreshOutcome {
  const result = payload.Result
  const accessToken = typeof result?.['Token'] === 'string' ? (result['Token'] as string) : ''
  if (accessToken === '') throw new Error(`${label} returned no token`)
  const expiry = result?.['TokenExpireAt']
  const expiresAtMs = typeof expiry === 'number' ? expiry : typeof expiry === 'string' ? Date.parse(expiry) : Number.NaN
  if (!Number.isFinite(expiresAtMs)) throw new Error(`${label} returned an invalid expiry`)
  const refreshToken = typeof result?.['RefreshToken'] === 'string' && result['RefreshToken'] !== '' ? (result['RefreshToken'] as string) : undefined
  const refreshExpiry = result?.['RefreshExpireAt']
  const parsedRefreshExpiry = typeof refreshExpiry === 'string' ? Date.parse(refreshExpiry) : Number.NaN
  const refreshExpiresAtMs = typeof refreshExpiry === 'number' && Number.isFinite(refreshExpiry) && refreshExpiry > 0
    ? refreshExpiry
    : Number.isFinite(parsedRefreshExpiry) ? parsedRefreshExpiry : undefined
  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    expiresAtMs,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
  }
}

async function postExchangeToken(host: string, requestPath: string, body: Record<string, unknown>, label: string): Promise<TraeRefreshOutcome> {
  const response = await fetch(`${normalizeHost(host)}${requestPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`${label} failed (http ${response.status})`)
  return outcomeOf(await response.json() as { Result?: Record<string, unknown> }, label)
}

export async function refreshTraeCredential(credential: TraeCredential, device: TraeDeviceIdentity): Promise<TraeRefreshOutcome> {
  if (credential.refreshToken === undefined) throw new Error('Trae refresh token is missing')
  const attempts: string[] = []
  const host = refreshHostOf(credential)
  // 当前协议：/trae/api/v3/oauth/ExchangeToken + DeviceProof（需要 storage.json 里的设备密钥对）
  if (device.deviceKeyPair === undefined) {
    attempts.push(`${TRAE_EXCHANGE_TOKEN_PATH}: no device keypair in this install's storage`)
  } else {
    try {
      const body: Record<string, unknown> = {
        ClientID: TRAE_EXCHANGE_CLIENT_ID,
        ClientSecret: '',
        RefreshToken: credential.refreshToken,
        DeviceInfo: traeDeviceInfoBody(device),
        DeviceProof: signTraeDeviceProof({
          path: TRAE_EXCHANGE_TOKEN_PATH,
          clientId: TRAE_EXCHANGE_CLIENT_ID,
          refreshToken: credential.refreshToken ?? '',
          privateKeyPEM: device.deviceKeyPair.privateKeyPEM,
        }),
        ...(device.appVersion === undefined ? {} : { IDEVersion: device.appVersion }),
      }
      return await postExchangeToken(host, TRAE_EXCHANGE_TOKEN_PATH, body, 'Trae token refresh')
    } catch (error: unknown) {
      attempts.push(`${TRAE_EXCHANGE_TOKEN_PATH}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // 旧协议兜底：无设备块，ClientID 不变
  try {
    return await postExchangeToken(host, TRAE_LEGACY_EXCHANGE_TOKEN_PATH, {
      ClientID: TRAE_EXCHANGE_CLIENT_ID,
      ClientSecret: '-',
      RefreshToken: credential.refreshToken,
      UserID: credential.userId,
    }, 'Trae token refresh (legacy)')
  } catch (error: unknown) {
    attempts.push(`${TRAE_LEGACY_EXCHANGE_TOKEN_PATH}: ${error instanceof Error ? error.message : String(error)}`)
  }
  throw new Error(`Trae token refresh failed — ${attempts.join('; ')}`)
}

/** 过期时按上游 auth.ts 刷新并回写 userData/trae.json；同时优先采用本机桌面端的更新登录 */
async function ensureFreshCredential(credential: TraeCredential): Promise<TraeCredential> {
  let current: TraeCredential = { ...credential, edition: 'cn' }
  try {
    const locals = await readLocalCredentials()
    const live = locals.find((item) => item.source === 'desktop' && item.userId !== '' && item.userId === credential.userId)
    if (live !== undefined && live.expiresAtMs > current.expiresAtMs) {
      current = { ...current, ...live, uidFusionInfo: current.uidFusionInfo ?? live.uidFusionInfo }
    }
  } catch {
    /* 本机读取失败不影响后续刷新 */
  }
  if (current.expiresAtMs > Date.now() + TRAE_TOKEN_REFRESH_MARGIN_MS) return current
  if (current.refreshToken === undefined || (current.refreshExpiresAtMs !== undefined && current.refreshExpiresAtMs <= Date.now())) {
    if (current.expiresAtMs > Date.now() + 30_000) return current
    throw new Error('Trae 中国版登录已过期，请在 Trae 中国版客户端重新登录')
  }
  try {
    const identity = await identityForRequests()
    const outcome = await refreshTraeCredential(current, identity)
    const refreshed: TraeCredential = {
      ...current,
      accessToken: outcome.accessToken,
      ...(outcome.refreshToken === undefined ? {} : { refreshToken: outcome.refreshToken }),
      expiresAtMs: outcome.expiresAtMs,
      ...(outcome.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: outcome.refreshExpiresAtMs }),
      ...(outcome.host === undefined ? {} : { host: outcome.host }),
    }
    // 回写本应用保存的 trae.json（加密）；Trae 客户端自己的 storage.json 由官方应用维护，不代写
    await saveCredential(refreshed).catch(() => {})
    return refreshed
  } catch (error: unknown) {
    if (current.expiresAtMs > Date.now() + 30_000) return current
    throw new Error(`Trae 中国版令牌刷新失败，请在 Trae 中国版客户端重新登录（${error instanceof Error ? error.message : String(error)}）`)
  }
}

// ===== protocol.ts：请求头与版本号 =====

function normalizeTraeVersionCode(buildVersion: string | undefined): string {
  if (buildVersion === undefined || buildVersion.trim() === '') return TRAE_VERSION_CODE_FALLBACK
  const trimmed = buildVersion.trim()
  return /^\d+$/.test(trimmed) ? trimmed : TRAE_VERSION_CODE_FALLBACK
}

function identityHeaders(identity: TraeDeviceIdentity): Record<string, string> {
  return {
    'x-machine-id': identity.machineId,
    'x-device-id': identity.deviceId,
    'x-device-type': identity.platform === 'darwin' ? 'mac' : identity.platform === 'win32' ? 'windows' : identity.platform,
    ...(identity.deviceBrand === undefined ? {} : { 'x-device-brand': identity.deviceBrand }),
    ...(identity.deviceCpu === undefined ? {} : { 'x-device-cpu': identity.deviceCpu }),
    ...(identity.osVersion === undefined ? {} : { 'x-os-version': identity.osVersion }),
    ...(identity.appVersion === undefined ? {} : { 'x-app-version': identity.appVersion, 'x-ide-version': identity.appVersion }),
    ...(identity.buildVersion === undefined ? {} : { 'x-app-version-code': identity.buildVersion, 'x-ide-version-code': identity.buildVersion }),
    'x-ide-version-type': 'stable',
  }
}

/** 上游 protocol.ts buildTraeHeaders（profile: agent-task / model-detail） */
export function buildTraeHeaders(credential: TraeCredential, identity: TraeDeviceIdentity, options: { requestId?: string; profile?: 'agent-task' | 'model-detail' } = {}): Record<string, string> {
  const requestId = options.requestId ?? randomUUID()
  const traceId = requestId.replaceAll('-', '').slice(0, 32)
  const profile = options.profile ?? 'agent-task'
  const common: Record<string, string> = {
    'Authorization': `Cloud-IDE-JWT ${credential.accessToken}`,
    'X-Ide-Token': credential.accessToken,
    'x-plugin-channel': 'icube-ai',
    'User-Agent': `Trae/${identity.appVersion ?? identity.buildVersion ?? 'unknown'}`,
    'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    ...identityHeaders(identity),
    'x-app-version-code': normalizeTraeVersionCode(identity.buildVersion),
    'x-ide-version-code': normalizeTraeVersionCode(identity.buildVersion),
    'x-custom-trace-id': traceId,
    'x-flow-traceparent': `04-${traceId}-${traceId.slice(0, 16)}-01`,
    'request-traffic-type': 'prod',
    'Content-Type': 'application/json',
  }
  if (profile === 'model-detail') return { ...common, 'Accept': 'application/json' }
  return {
    ...common,
    'X-Cloudide-Token': credential.accessToken,
    'x-uid': credential.userId,
    'x-request-id': requestId,
    'x-trae-request-id': requestId,
    'Accept': 'text/event-stream',
  }
}

function traeEndpoint(baseUrl: string, requestPath: string): string {
  return `${baseUrl.replace(/\/$/, '')}/${requestPath.replace(/^\//, '')}`
}

// ===== 模型目录（solo.ts / model-metadata.ts）=====

/** 上游 catalog.ts 的 CN 静态兜底名册 */
export const FALLBACK_TRAE_MODELS: readonly { id: string; name: string }[] = [
  { id: 'DeepSeek-V4-Flash-Official', name: 'DeepSeek-V4-Flash' },
  { id: 'DeepSeek-V4-Pro-Official', name: 'DeepSeek-V4-Pro' },
  { id: 'glm-5.2', name: 'GLM-5.2' },
  { id: 'kimi-k2.6', name: 'Kimi-K2.6' },
]

/** 解析 get_detail_param 的 config_info_list（与上游 solo.ts collectModels 同口径） */
export function parseTraeModelRows(list: unknown): { id: string; name: string }[] {
  const byId = new Map<string, { id: string; name: string }>()
  for (const raw of Array.isArray(list) ? list : []) {
    const config = asRecord(raw)
    if (config === undefined) continue
    const id = typeof config['config_name'] === 'string' ? config['config_name'].trim() : ''
    if (id === '') continue
    // usage: chat_completion 是真实对话模型；custom_model 是账号自定义模型；其余是 IDE 内置工具（summary/title_generation/...）
    const usage = typeof config['usage'] === 'string' && config['usage'] !== '' ? config['usage'] : undefined
    if (usage !== undefined && usage !== 'chat_completion' && usage !== 'custom_model') continue
    const display = asRecord(config['display_config']) ?? {}
    const details = Array.isArray(config['model_detail_list']) ? config['model_detail_list'] : []
    const detail = asRecord(details[0]) ?? {}
    const rawName = asString(display['display_name']) || asString(config['display_name']) || asString(detail['display_name'])
    const name = rawName !== '' && rawName !== '-' ? rawName : id
    const existing = byId.get(id)
    if (existing !== undefined) {
      if (existing.name === id && name !== id) existing.name = name
      continue
    }
    byId.set(id, { id, name })
  }
  return [...byId.values()]
}

async function resolveTokenCredential(token: string): Promise<TraeCredential> {
  const trimmed = token.trim()
  if (trimmed === '') throw new Error('缺少 Trae 访问令牌')
  const [locals, saved] = await Promise.all([readLocalCredentials(), loadSavedCredential()])
  const matched = [...locals, ...(saved === null ? [] : [saved])].find((item) => item.accessToken === trimmed)
  if (matched !== undefined) return ensureFreshCredential(matched)
  return { accessToken: trimmed, userId: '', host: '', edition: 'cn', source: 'desktop', expiresAtMs: Date.now() + 3600_000 }
}

/** 拉取 Trae 中国版模型目录；失败回落上游静态名册 */
export async function listModels(region: string, token: string): Promise<{ id: string; name: string }[]> {
  if (region !== 'cn') throw new Error('仅支持 Trae 中国版（cn）')
  try {
    const credential = await resolveTokenCredential(token)
    const identity = await identityForRequests()
    const headers = buildTraeHeaders(credential, identity, { profile: 'model-detail' })
    const response = await fetch(traeEndpoint(TRAE_CHAT_GATEWAY, TRAE_SOLO_MODELS_PATH), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        function: 'solo_agent',
        config_names: null,
        need_prompt: false,
        current_config_info: null,
        poly_prompt: true,
        mode_type: null,
        agent_type: null,
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (response.ok) {
      const document = await response.json() as Record<string, unknown>
      const models = parseTraeModelRows(document['config_info_list'])
      if (models.length > 0) return models
    }
  } catch {
    /* 回落静态名册 */
  }
  return [...FALLBACK_TRAE_MODELS]
}

// ===== agent-v3.ts：create_agent_task 加密请求体、消息扁平化、SSE 解析 =====

function agentV3BaseKey(): Buffer {
  const raw = process.env['TRAE_AGENT_V3_BASE_KEY'] ?? process.env['TRAE_BASE_KEY'] ?? TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX
  if (!/^[a-f0-9]{64}$/i.test(raw.trim())) throw new Error('TRAE_AGENT_V3_BASE_KEY must be a 32-byte hex key')
  return Buffer.from(raw.trim(), 'hex')
}

const SYSTEM_ROLES = new Set(['system', 'developer'])
const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text'])
const IMAGE_PART_TYPES = new Set(['image_url', 'image', 'input_image'])

function contentPartsOf(content: unknown): unknown[] {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (Array.isArray(content)) return content
  if (typeof content === 'object') return [content]
  return [{ type: 'text', text: String(content) }]
}

function textOfPart(part: unknown): string {
  if (typeof part === 'string') return part
  const record = asRecord(part)
  if (record === undefined) return ''
  const type = asString(record['type']).toLowerCase()
  if (TEXT_PART_TYPES.has(type)) {
    const value = record['text'] ?? record['content']
    return value === null || value === undefined ? '' : String(value)
  }
  if (type === '' && 'text' in record) return asString(record['text'])
  return ''
}

function imageUrlOfPart(part: unknown): string | undefined {
  const record = asRecord(part)
  if (record === undefined) return undefined
  const image = record['image_url']
  if (typeof image === 'string') return image
  const imageRecord = asRecord(image)
  if (imageRecord !== undefined && typeof imageRecord['url'] === 'string') return imageRecord['url']
  const type = asString(record['type']).toLowerCase()
  if (IMAGE_PART_TYPES.has(type) || 'image_url' in record) {
    for (const key of ['url', 'image', 'data']) {
      const value = record[key]
      if (typeof value === 'string' && value !== '') return value
      const nested = asRecord(value)
      if (nested !== undefined && typeof nested['url'] === 'string') return nested['url']
    }
  }
  return undefined
}

/** 文本与图片占位（与上游 renderContent 同形，用于 transcript 文本） */
function renderAgentV3Content(content: unknown, context: { currentImageIndex: number }): string {
  const pieces: string[] = []
  for (const part of contentPartsOf(content)) {
    if (imageUrlOfPart(part) !== undefined) {
      context.currentImageIndex += 1
      pieces.push(`[Image #${context.currentImageIndex}]`)
      continue
    }
    const text = textOfPart(part)
    if (text !== '') pieces.push(text)
  }
  return pieces.join('\n').trim()
}

function callNameMapOf(messages: readonly unknown[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined) continue
    const calls = message['tool_calls']
    if (!Array.isArray(calls)) continue
    for (const rawCall of calls) {
      const call = asRecord(rawCall)
      const fn = call === undefined ? undefined : asRecord(call['function'])
      if (call === undefined || fn === undefined) continue
      const id = asString(call['id'])
      const name = asString(fn['name'])
      if (id !== '' && name !== '') names.set(id, name)
    }
  }
  return names
}

function flattenAgentV3Messages(messages: readonly unknown[]): { prompt: string; systemPrompt: string } {
  const context = { currentImageIndex: 0 }
  let turnStart = messages.length
  const last = asRecord(messages[messages.length - 1])
  if (last !== undefined && asString(last['role']).trim().toLowerCase() === 'user') {
    turnStart = messages.length - 1
    while (turnStart > 0) {
      const previous = asRecord(messages[turnStart - 1])
      if (previous !== undefined && asString(previous['role']).trim().toLowerCase() === 'user') turnStart -= 1
      else break
    }
  }
  const callNames = callNameMapOf(messages)
  const blocks: string[] = []
  const systemTexts: string[] = []
  let sawNonSystem = false
  for (let index = 0; index < messages.length; index += 1) {
    const message = asRecord(messages[index])
    if (message === undefined) continue
    const role = asString(message['role']).trim().toLowerCase()
    if (SYSTEM_ROLES.has(role)) {
      const text = renderAgentV3Content(message['content'], context)
      if (text !== '') systemTexts.push(text)
      continue
    }
    sawNonSystem = true
    if (role === 'user') {
      blocks.push('User: ' + renderAgentV3Content(message['content'], context))
    } else if (role === 'assistant') {
      const text = renderAgentV3Content(message['content'], context)
      let block = 'Assistant: ' + text
      if (text === '' && message['tool_calls'] === undefined && message['function_call'] === undefined) block = 'Assistant:'
      const calls: unknown[] = []
      if (Array.isArray(message['tool_calls'])) calls.push(...message['tool_calls'])
      if (message['function_call'] !== undefined) calls.push({ id: message['tool_call_id'], function: message['function_call'] })
      for (const rawCall of calls) {
        const call = asRecord(rawCall)
        if (call === undefined) continue
        const fn = asRecord(call['function']) ?? {}
        const name = asString(fn['name'] ?? call['name']).trim()
        const rawArgs = fn['arguments'] ?? call['arguments']
        const args = rawArgs === null || rawArgs === undefined ? '' : typeof rawArgs === 'object' ? JSON.stringify(rawArgs) : String(rawArgs)
        const id = asString(call['id'] ?? call['call_id'])
        block += `\n[Assistant called tool ${name} (call_id=${id}) with arguments: ${args}]`
      }
      blocks.push(block)
    } else if (role === 'tool' || role === 'function') {
      const text = renderAgentV3Content(message['content'], context)
      const id = asString(message['tool_call_id'] ?? message['call_id'])
      const name = asString(message['name'] ?? callNames.get(id)).trim()
      blocks.push(`Tool result (call_id=${id}${name === '' ? '' : `, name=${name}`}):\n${text}`)
    } else {
      blocks.push(`${role || 'user'}: ${renderAgentV3Content(message['content'], context)}`)
    }
  }
  if (!sawNonSystem || blocks.length === 0) throw new Error('消息中缺少用户/助手内容')
  // 末尾非 user 的对话（例如 assistant 续写）按上游附加续写指令；BiliMusic 常规最后一条是 user，仍保留分支
  const lastRole = last === undefined ? '' : asString(last['role']).trim().toLowerCase()
  if (lastRole !== '' && !SYSTEM_ROLES.has(lastRole) && lastRole !== 'user') {
    const transcript = blocks.filter((part) => part.length > 0).join('\n\n')
    return {
      prompt: '## Conversation Transcript\n\n' + transcript + '\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.',
      systemPrompt: systemTexts.join('\n\n'),
    }
  }
  return { prompt: blocks.join('\n\n'), systemPrompt: systemTexts.join('\n\n') }
}

function availableToolListForUpstream(available: readonly string[]): string[] {
  const names = [...new Set(available.map((name) => name.trim()).filter((name) => name !== ''))]
  const length = Math.max(TRAE_AGENT_V3_AVAILABLE_TOOL_SLOTS, names.length)
  return Array.from({ length }, (_, index) => names[index] ?? `__trae_client_tool_slot_${index}`)
}

function firstUserBasis(messages: readonly unknown[], scope: string): string {
  let first = ''
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined) continue
    if (asString(message['role']).trim().toLowerCase() !== 'user') continue
    const content = message['content']
    if (typeof content === 'string' && content.trim() !== '') {
      first = content.trim()
      break
    }
    if (Array.isArray(content)) {
      const parts: string[] = []
      for (const part of content) {
        if (typeof part === 'string') {
          parts.push(part)
          continue
        }
        const text = textOfPart(part)
        if (text !== '') {
          parts.push(text)
          continue
        }
        const url = imageUrlOfPart(part)
        if (url !== undefined) parts.push(`[image:${createHash('sha256').update(url).digest('hex').slice(0, 16)}]`)
      }
      first = parts.join('\n').trim()
      if (first !== '') break
    } else if (content !== null && typeof content === 'object') {
      const text = textOfPart(content) || asString(asRecord(content)?.['content'])
      first = text.trim()
      if (first !== '') break
    }
  }
  if (first === '') {
    const head = messages.length > 0 ? messages.slice(0, 1) : messages
    first = JSON.stringify(head)
  }
  return `agent-v3-first|${scope}|${first}`
}

function deriveConversationId(messages: readonly unknown[], scope: string): string {
  const basis = firstUserBasis(messages, scope)
  const raw = Buffer.from(createHash('sha256').update(basis, 'utf8').digest().subarray(0, 16))
  raw[6] = ((raw[6] ?? 0) & 0x0f) | 0x40
  raw[8] = ((raw[8] ?? 0) & 0x3f) | 0x80
  const hex = raw.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

// —— 设备信息辅助（与上游 agent-v3.ts 同口径）——

function readWindowsRegistryValue(key: string, name: string): string | undefined {
  try {
    const output = execFileSync('reg', ['query', key, '/v', name], { encoding: 'utf8', windowsHide: true, timeout: 4000 })
    const line = output.split(/\r?\n/).find((entry) => entry.includes('REG_SZ'))
    return line?.split('REG_SZ')[1]?.trim() || undefined
  } catch {
    return undefined
  }
}

let cachedDeviceBrand: string | undefined
function deviceBrandOf(identity: TraeDeviceIdentity): string {
  if (identity.deviceBrand !== undefined) return identity.deviceBrand
  if (cachedDeviceBrand !== undefined) return cachedDeviceBrand
  if (process.platform !== 'win32') return (cachedDeviceBrand = 'All Series')
  const maker = readWindowsRegistryValue('HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', 'SystemManufacturer')
  const model = readWindowsRegistryValue('HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', 'SystemProductName')
  cachedDeviceBrand = [maker, model].filter(Boolean).join(' ') || 'All Series'
  return cachedDeviceBrand
}

function deviceCpuOf(identity: TraeDeviceIdentity): string {
  const model = cpus()[0]?.model ?? ''
  if (/intel/i.test(model)) return 'Intel'
  if (/amd/i.test(model)) return 'AMD'
  return identity.deviceCpu || 'Intel'
}

let cachedOsVersion: string | undefined
function osVersionOf(identity: TraeDeviceIdentity): string {
  if (identity.platform !== 'win32') return identity.osVersion || (identity.platform === 'darwin' ? 'macOS' : 'Linux')
  if (cachedOsVersion !== undefined) return cachedOsVersion
  const product = readWindowsRegistryValue('HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', 'ProductName')
  cachedOsVersion = product ?? identity.osVersion ?? 'Windows 11 Pro'
  return cachedOsVersion
}

function renderAgentV3Variables(uid: string, deviceId: string, modelKey: string, prompt: string, systemPrompt: string, identity: TraeDeviceIdentity): Record<string, unknown> {
  const now = new Date()
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'long' }).format(now)
  const platform = identity.platform
  const systemType = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux'
  const osVersion = osVersionOf(identity)
  const shell = platform === 'win32' ? 'powershell7+' : platform === 'darwin' ? 'zsh' : 'bash'
  return {
    agent_name: 'Agent',
    agent_type: 'solo_agent',
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: 'finish',
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: modelKey,
    date,
    current_time: date.replace(/-/g, '') + ' 00:00:00, ' + weekday,
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_rule: '',
    global_rule: '',
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: systemPrompt || null,
    system_type: systemType,
    locale: 'zh-cn',
    language_settings: 'zh-cn',
    environment_context: '',
    os_version: osVersion,
    available_commands: null,
    actived_environments: '',
    supported_environments: '',
    init_env_enabled: 'true',
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: AVAILABLE_TERMINAL_TEXT,
    terminal_shell_type: shell,
    memory_info: null,
    project_chat_memory_folder: '',
    chat_memory_folder: '',
    project_id_for_chat_memory: '',
    enable_chat_memory_with_history: false,
    enable_todo_list: true,
    empty_todo_list: true,
    current_filename: '',
    brand: 'Trae',
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: '',
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: '',
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: '',
    unique_user_id: deviceId || uid,
    workspace_id: '',
    user_data_dir: '',
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: '',
    raw_input: prompt,
    input: prompt,
    user_input: prompt,
    doc_type: '',
    sandbox_mode_enabled: 'true',
    sandbox_filesystem_config: '',
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  }
}

/** 上游 buildAgentV3TaskBody：无工具聊天（available_tool_list 补足 16 槽） */
export function buildAgentV3TaskBody(messages: readonly unknown[], modelKey: string, credential: TraeCredential, identity: TraeDeviceIdentity): Record<string, unknown> {
  if (!Array.isArray(messages) || messages.length === 0) throw new Error('messages must be a non-empty array')
  const { prompt, systemPrompt } = flattenAgentV3Messages(messages)
  const uid = String(credential.userId ?? '')
  const deviceId = String(identity.deviceId ?? '')
  if (uid === '') throw new Error('Trae 凭证缺少 userId，请重新在 Trae 中国版客户端登录后选择账号')
  if (deviceId === '') throw new Error('Trae 设备身份缺少 deviceId')
  const query = JSON.stringify([{ type: 'text', data: { content: prompt } }])
  const variables = renderAgentV3Variables(uid, deviceId, modelKey, prompt, systemPrompt, identity)
  const rawRules = systemPrompt === '' ? [] : [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: systemPrompt, rule_type: 'always_apply' }]
  return {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: deriveConversationId(messages, uid),
    session_id: randomBytes(12).toString('hex'),
    user_id: uid,
    device_id: deviceId,
    ide_version: identity.appVersion ?? TRAE_AGENT_V3_FALLBACK_VERSION,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: modelKey,
    model_name: modelKey,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: credential.accessToken, user_scope: 'marscode' },
    query,
    user_input: {
      id: randomBytes(12).toString('hex'),
      messages: [{ type: 'text', text_content: prompt }],
      query,
    },
    history_id_list: [],
    missing_history: null,
    available_tool_list: availableToolListForUpstream([]),
    mcp_tool_list: [],
    mcp_tool_name: {},
    render_context: {
      variables: JSON.stringify(variables),
      references: {},
    },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: rawRules,
  }
}

/** 上游 encryptAgentV3Body：AES-256-GCM，前 8 字节 base key 与 salt 异或，AAD=requestedAt */
export function encryptAgentV3Body(plaintext: string): { body: string; pin: string; requestedAt: string } {
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const requestedAt = String(Math.floor(Date.now() / 1000))
  const key = agentV3BaseKey()
  for (let index = 0; index < 8; index += 1) key[index] = (key[index] ?? 0) ^ (salt[index] ?? 0)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(requestedAt, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const blob = Buffer.concat([nonce, ciphertext, cipher.getAuthTag()])
  return { body: blob.toString('base64'), pin: salt.toString('hex'), requestedAt }
}

/** 上游 buildAgentV3Headers：agent-v3 专用头 */
export function buildAgentV3Headers(credential: TraeCredential, identity: TraeDeviceIdentity, pin: string, requestedAt: string, nowMs = Date.now()): Record<string, string> {
  const requestId = randomUUID()
  const traceId = requestId.replaceAll('-', '').slice(0, 32)
  const version = identity.appVersion ?? TRAE_AGENT_V3_FALLBACK_VERSION
  const headers = buildTraeHeaders(credential, identity, { requestId })
  return {
    ...headers,
    'Accept': 'text/event-stream',
    'User-Agent': 'TraeClient/TTNet',
    'x-plugin-channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'x-device-cpu': deviceCpuOf(identity),
    'x-device-brand': encodeURIComponent(deviceBrandOf(identity)),
    'x-os-version': encodeURIComponent(osVersionOf(identity)),
    'x-app-version': version,
    'x-ide-version': version,
    'App-Version': version,
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'Traceparent': `00-${traceId}-${traceId.slice(0, 16)}-01`,
    'X-Request-Pin': pin,
    'X-Requested-At': requestedAt,
    'X-Requested-At-Ms': String(nowMs),
  }
}

function errorTextOf(value: unknown): string {
  const record = asRecord(value)
  if (record === undefined) return String(value ?? '').slice(0, 240)
  const nested = asRecord(record['error'])
  const message = asString(record['message']) || asString(record['msg']) || asString(nested?.['message']) || JSON.stringify(record)
  const code = record['code']
  return `${code === undefined || code === null || code === '' ? '' : `[${String(code)}] `}${message}`.slice(0, 240)
}

export interface TraeAgentV3SseResult {
  text: string
  reasoning: string
  credits: number
  finishReason: string
  taskCompletion?: boolean
}

/** 完整解析 agent-v3 SSE（thought / output / message / token_usage / turn_completion / done / error） */
export function parseTraeAgentV3Sse(raw: string): TraeAgentV3SseResult {
  let text = ''
  let reasoning = ''
  let credits = 0
  let finishReason = 'stop'
  let taskCompletion: boolean | undefined
  let errorMessage: string | undefined
  for (const block of raw.split(/\r?\n\r?\n/)) {
    let eventName = ''
    const dataLines: string[] = []
    let sawSseField = false
    for (let line of block.split(/\r?\n/)) {
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line === '' || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') {
        eventName = value
        sawSseField = true
      } else if (field === 'data') {
        dataLines.push(value)
        sawSseField = true
      } else if (!sawSseField && line.trim().startsWith('{')) {
        // 部分网关以 HTTP 200 返回裸 JSON 错误体
        dataLines.push(line.trim())
      }
    }
    if (dataLines.length === 0) continue
    const dataText = dataLines.join('\n')
    if (dataText === '[DONE]') continue
    let data: unknown
    try {
      data = JSON.parse(dataText) as unknown
    } catch {
      data = dataText
    }
    const record = asRecord(data)
    if (eventName === '') {
      if (record !== undefined && (record['code'] !== undefined || record['error'] !== undefined)) errorMessage = errorTextOf(record)
      continue
    }
    if (eventName === 'thought') {
      if (record !== undefined) {
        // 上游 sse.ts 口径：thought 事件只贡献思考内容，不计入正文
        // （优先 reasoning_content；只有 thought 字段时回落到它）
        reasoning += textValue(record['reasoning_content'] ?? record['thought'])
      }
      continue
    }
    if (eventName === 'output' || eventName === 'message') {
      if (record !== undefined) {
        text += textValue(record['response'] ?? record['content'] ?? record['message'])
        reasoning += textValue(record['reasoning_content'] ?? record['reasoning'])
      }
      continue
    }
    if (eventName === 'token_usage') {
      if (record !== undefined) {
        const usage = asRecord(record['usage']) ?? record
        for (const key of ['credits', 'credit', 'original_credits']) {
          const value = usage[key]
          if (typeof value === 'number' && Number.isFinite(value) && value > 0) credits += value
        }
        const nested = asRecord(usage['extra_info'])
        if (nested !== undefined) {
          for (const key of ['credits', 'credit']) {
            const value = nested[key]
            if (typeof value === 'number' && Number.isFinite(value) && value > 0) credits += value
          }
        }
      }
      continue
    }
    if (eventName === 'turn_completion' || eventName === 'done' || eventName === 'chat_done') {
      if (record !== undefined) {
        if (eventName === 'turn_completion' && 'task_completion' in record) taskCompletion = Boolean(record['task_completion'])
        const reason = record['finish_reason'] ?? record['stop_reason'] ?? ''
        if (typeof reason === 'string' && reason !== '') finishReason = reason
      }
      continue
    }
    if (eventName === 'error') {
      errorMessage = errorTextOf(record ?? dataText)
      break
    }
    // agent_identity / task_created / model_config / agent_status / context_usage / history ... 忽略
  }
  if (errorMessage !== undefined) throw new Error('Trae 返回错误：' + errorMessage)
  return { text, reasoning, credits, finishReason, ...(taskCompletion === undefined ? {} : { taskCompletion }) }
}

function describeTraeHttpFailure(status: number, body: string): string {
  let code: unknown
  let message = ''
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    code = parsed['code']
    message = asString(parsed['message']) || asString(parsed['msg']) || asString(asRecord(parsed['error'])?.['message'])
  } catch {
    if (body.trim() !== '') message = body.trim().slice(0, 160)
  }
  const codeText = code === undefined || code === null || code === '' ? '' : `[${String(code)}] `
  if (String(code) === '1001' || status === 401) return `Trae 中国版登录已失效（HTTP ${status} ${codeText}），请在 Trae 中国版客户端重新登录`
  if (status === 403 && (String(code) === '4011' || /access_rejected/i.test(body))) return 'Trae 中国版请求被限制（4011/access_rejected），请稍后重试'
  if (status === 402) return 'Trae 中国版积分不足（HTTP 402）'
  if (status === 429) return 'Trae 中国版请求过于频繁（HTTP 429），请稍后重试'
  const detail = message !== '' ? `：${message}` : ''
  return `Trae 中国版请求失败（HTTP ${status}）${codeText}${detail}`
}

/** 最近一次对话消耗的积分（token_usage 回传的 credits/credit），供 trae:last-credits 取走 */
let lastCredits = 0

/** 发一次 chat（国内版 agent-v3 create_agent_task），返回累计文本 */
export async function chat(cred: TraeCredential, model: string, messages: unknown[], temperature?: number): Promise<string> {
  void temperature
  if (!cred || typeof cred.accessToken !== 'string' || cred.accessToken.trim() === '') throw new Error('缺少 Trae 中国版凭据')
  const modelKey = (model || '').trim()
  if (modelKey === '') throw new Error('未选择 Trae 中国版模型')
  const fresh = await ensureFreshCredential(cred)
  const identity = await identityForRequests()
  const body = buildAgentV3TaskBody(Array.isArray(messages) ? messages : [], modelKey, fresh, identity)
  const encrypted = encryptAgentV3Body(JSON.stringify(body))
  const headers = buildAgentV3Headers(fresh, identity, encrypted.pin, encrypted.requestedAt)
  let response: Response
  try {
    response = await fetch(traeEndpoint(TRAE_AGENT_V3_ORIGIN, TRAE_CN_AGENT_TASK_PATH), {
      method: 'POST',
      headers,
      body: encrypted.body,
      signal: AbortSignal.timeout(180_000),
    })
  } catch (error: unknown) {
    throw new Error(`Trae 中国版请求失败：网络错误（${error instanceof Error ? error.message : String(error)}）`)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(describeTraeHttpFailure(response.status, text))
  }
  const raw = await response.text()
  lastCredits = 0
  const result = parseTraeAgentV3Sse(raw)
  lastCredits = result.credits
  if (result.text.trim() === '') {
    if (result.taskCompletion === false) throw new Error('Trae 中国版任务未完成（task_completion=false），未返回内容')
    throw new Error('Trae 中国版返回内容为空')
  }
  return result.text
}

// ===== 积分（usage.ts CN：api.trae.cn web_user_ent_usage）=====

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export async function fetchCredits(cred: TraeCredential): Promise<{ remaining: number; used: number } | null> {
  try {
    const fresh = await ensureFreshCredential(cred)
    const response = await fetch(`${TRAE_PAY_BASE}${TRAE_PAY_USAGE_PATH}`, {
      method: 'POST',
      headers: {
        'Authorization': `Cloud-IDE-JWT ${fresh.accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
        'Origin': 'https://www.trae.cn',
        'Referer': 'https://www.trae.cn/',
      },
      body: JSON.stringify({ require_usage: true }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) return null
    const payload = await response.json() as Record<string, unknown>
    const summary = asRecord(payload['usage_summary'])
    if (summary === undefined) return null
    const total = asNumber(summary['total_amount'])
    const consumed = asNumber(summary['consumed_amount'])
    if (total === undefined && consumed === undefined) return null
    const used = consumed ?? 0
    const remaining = Math.max(0, (total ?? used) - used)
    return { remaining, used }
  } catch {
    return null
  }
}

// ===== 账号列表 =====

export async function listAccounts(): Promise<TraeAccount[]> {
  const [local, saved] = await Promise.all([readLocalCredentials(), loadSavedCredential()])
  const byId = new Map<string, TraeAccount>()
  const consider = (cred: TraeCredential, fromSaved: boolean): void => {
    if (!isCnPersonalCredential(cred)) return
    const id = traeAccountId(cred)
    const entry: TraeAccount = {
      id,
      accountName: cred.accountName || cred.userId || 'Trae 中国版账号',
      userId: cred.userId,
      edition: 'cn',
      source: cred.source,
      expiresAtMs: cred.expiresAtMs,
      ...(cred.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: cred.refreshExpiresAtMs }),
      active: false,
    }
    const existing = byId.get(id)
    if (existing === undefined) {
      byId.set(id, entry)
      return
    }
    if (fromSaved && existing.source !== 'saved') return
    if (!fromSaved && existing.source === 'saved') {
      byId.set(id, { ...entry, active: existing.active })
      return
    }
    if (cred.expiresAtMs > existing.expiresAtMs) byId.set(id, { ...entry, active: existing.active })
  }
  for (const credential of local) consider(credential, false)
  if (saved !== null) consider(saved, true)
  const list = [...byId.values()]
  const savedId = saved !== null && isCnPersonalCredential(saved) ? traeAccountId(saved) : ''
  const activeId = list.find((item) => item.id === savedId)?.id ?? list[0]?.id
  return list.map((item) => ({ ...item, active: item.id === activeId }))
}

// ===== IPC =====

export function registerTraeHandlers(): void {
  ipcMain.handle('trae:local-credentials', async () => readLocalCredentials())
  ipcMain.handle('trae:saved-credential', async () => loadSavedCredential())
  ipcMain.handle('trae:save-credential', async (_e, cred: TraeCredential) => {
    try {
      if (!cred || cred.edition !== 'cn' || !isCnPersonalCredential(cred)) return { ok: false, message: '仅支持保存 Trae 中国版个人账号凭据' }
      await saveCredential(cred)
      return { ok: true }
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle('trae:models', async (_e, region: string, token: string) => listModels(region, token))
  ipcMain.handle('trae:chat', async (_e, cred: TraeCredential, model: string, messages: unknown[], temperature?: number) =>
    chat(cred, model, messages, temperature),
  )
  ipcMain.handle('trae:accounts', async () => listAccounts())
  ipcMain.handle('trae:credits', async (_e, cred: TraeCredential) => fetchCredits(cred))
  ipcMain.handle('trae:last-credits', async () => lastCredits)
}
