import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCipheriv, randomBytes } from 'node:crypto'

/*
 * WorkBuddy 接入对齐上游 dsh-connect-workbuddy v5.43.4 的回归测试。
 *
 * electron 模块用桩替换：app.getPath 指向每个用例独立的临时目录，
 * safeStorage 用可逆的 enc: 前缀桩模拟系统加密，ipcMain.handle 只记录注册。
 */
const mockHandle = vi.hoisted(() => vi.fn())
const mockUserData = vi.hoisted(() => ({ dir: '' }))
const mockShell = vi.hoisted(() => ({ openExternal: vi.fn(async () => true) }))
const mockSafeStorage = vi.hoisted(() => {
  const state = {
    available: true,
    encryptString: (value: string) => Buffer.from('enc:' + value, 'utf8'),
    decryptString: (buffer: Buffer) => {
      const text = buffer.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
      return text.slice(4)
    },
    isEncryptionAvailable: () => state.available,
  }
  return state
})

vi.mock('electron', () => ({
  app: { getPath: () => mockUserData.dir || '/tmp' },
  ipcMain: { handle: mockHandle },
  shell: mockShell,
  safeStorage: mockSafeStorage,
}))

import {
  FALLBACK_MODELS,
  chat,
  defaultDesktopAuthDirs,
  deriveAtRestKey,
  deriveAtRestKeyId,
  deriveStableConversationId,
  fetchCredits,
  fieldAad,
  hasEncryptedCredentialFields,
  isEncryptedFieldWrapper,
  isLiveDesktopAuthFileName,
  jwtIdentityOf,
  listAccounts,
  listModels,
  loadSavedCredential,
  mergeCredentialDisplayNames,
  mergeModelRosters,
  openEncryptedField,
  parseWorkBuddyAuth,
  pollWebLogin,
  preferredAccountName,
  readLocalCredentials,
  registerWorkBuddyHandlers,
  saveCredential,
  selectCliModels,
  startWebLogin,
  workbuddyAccountId,
  type WorkBuddyCredential,
  type WorkBuddyEncryptedField,
} from '../electron/workbuddy'

const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

type FetchCall = { url: string; init?: RequestInit }

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

function textResponse(text: string, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  } as unknown as Response
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url)
    calls.push({ url: target, init })
    return handler(target, init)
  })
  return calls
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>
}

function cred(overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  return {
    accessToken: 'at-1',
    region: 'cn',
    domain: 'www.codebuddy.cn',
    uid: 'u-1',
    expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
    lastRefreshAt: Date.now(),
    owner: 'desktop',
    ...overrides,
  }
}

function jwtOf(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.signature`
}

function encryptField(plaintext: string, key: Buffer): WorkBuddyEncryptedField {
  const keyId = deriveAtRestKeyId(key)
  const suite = 1
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(fieldAad(keyId, suite))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  return {
    $wbEncrypted: 1,
    envelope: Buffer.from(JSON.stringify({
      suite,
      keyId,
      nonce: nonce.toString('base64'),
      authTag: authTag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    })).toString('base64'),
  }
}

beforeEach(() => {
  mockUserData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-wb-5434-'))
  mockHandle.mockClear()
  mockShell.openExternal.mockClear()
  mockSafeStorage.available = true
  delete process.env['WORKBUDDY_AUTH_FILE']
  delete process.env['DSH_WORKBUDDY_PRIVATE_DATA']
  delete process.env['WORKBUDDY_SETTINGS_FILE']
})

afterEach(() => {
  vi.unstubAllGlobals()
  mockSafeStorage.available = true
  delete process.env['WORKBUDDY_AUTH_FILE']
  delete process.env['DSH_WORKBUDDY_PRIVATE_DATA']
  delete process.env['WORKBUDDY_SETTINGS_FILE']
  if (mockUserData.dir) fs.rmSync(mockUserData.dir, { recursive: true, force: true })
  mockUserData.dir = ''
})

describe('v5.43.4 桌面端凭据发现与解析', () => {
  it('auth 目录：macOS/Windows 以 ~/.workbuddy/auth 优先，Linux 同时看 XDG config 与 data', () => {
    expect(defaultDesktopAuthDirs('darwin', '/Users/a', {})).toEqual([
      '/Users/a/.workbuddy/auth',
      '/Users/a/Library/Application Support/CodeBuddyExtension/Data/Public/auth',
    ])
    const win = defaultDesktopAuthDirs('win32', 'C:\\Users\\a', {
      LOCALAPPDATA: 'C:\\Local',
      APPDATA: 'C:\\Roam',
    })
    expect(win[0]).toBe('C:\\Users\\a\\.workbuddy\\auth')
    expect(win[1]).toBe('C:\\Local\\CodeBuddyExtension\\Data\\Public\\auth')
    expect(win[2]).toBe('C:\\Roam\\CodeBuddyExtension\\Data\\Public\\auth')
    expect(defaultDesktopAuthDirs('linux', '/home/a', { XDG_CONFIG_HOME: '/cfg', XDG_DATA_HOME: '/data' })).toEqual([
      '/cfg/CodeBuddyExtension/Data/Public/auth',
      '/data/CodeBuddyExtension/Data/Public/auth',
    ])
    expect(defaultDesktopAuthDirs('linux', '/home/a', {})).toEqual([
      '/home/a/.config/CodeBuddyExtension/Data/Public/auth',
      '/home/a/.local/share/CodeBuddyExtension/Data/Public/auth',
    ])
    expect(isLiveDesktopAuthFileName('workbuddy-desktop.info')).toBe(true)
    expect(isLiveDesktopAuthFileName('workbuddy-desktop-ai.info')).toBe(true)
    expect(isLiveDesktopAuthFileName('workbuddy-desktop.20260101.info')).toBe(false)
  })

  it('解析嵌套/扁平 auth 文档，并保留 refreshToken、uid、displayName 等字段', () => {
    const nested = JSON.stringify({
      auth: {
        accessToken: 'at-nested',
        refreshToken: 'rt-nested',
        expiresAt: 2_000_000_000,
        refreshExpiresAt: 2_100_000_000,
        lastRefreshTime: 1_900_000_000,
        domain: 'www.codebuddy.cn',
      },
      account: {
        uid: 'uid-1',
        uin: '1001',
        nickname: 'alias',
        displayName: '张三',
        enterpriseUserName: 'zhangsan',
        enterpriseId: 'ent-1',
      },
    })
    const parsed = parseWorkBuddyAuth(nested, '/tmp/workbuddy-desktop.info')
    expect(parsed).toMatchObject({
      accessToken: 'at-nested',
      refreshToken: 'rt-nested',
      expiresAt: 2_000_000_000_000,
      refreshExpiresAt: 2_100_000_000_000,
      lastRefreshAt: 1_900_000_000_000,
      domain: 'www.codebuddy.cn',
      uid: 'uid-1',
      uin: '1001',
      nickname: 'alias',
      displayName: '张三',
      enterpriseUserName: 'zhangsan',
      enterpriseId: 'ent-1',
    })
    const flat = JSON.stringify({
      accessToken: 'at-flat',
      expiresAt: 2_000_000_000,
      domain: 'www.workbuddy.ai',
      uid: 'uid-flat',
      nickname: 'flat',
    })
    const parsedFlat = parseWorkBuddyAuth(flat, '/tmp/workbuddy-desktop-ai.info')
    expect(parsedFlat).toMatchObject({
      accessToken: 'at-flat',
      expiresAt: 2_000_000_000_000,
      domain: 'www.workbuddy.ai',
      uid: 'uid-flat',
      nickname: 'flat',
    })
  })

  it('解密 $wbEncrypted 字段，并校验 keyId / AAD / 严格包装形状', () => {
    const key = deriveAtRestKey(JSON.stringify({ atRestSecretKey: 'test-secret' }))
    expect(deriveAtRestKeyId(key)).toMatch(/^[0-9a-f]{16}$/)
    const field = encryptField('secret-token', key)
    expect(isEncryptedFieldWrapper(field)).toBe(true)
    expect(isEncryptedFieldWrapper({ ...field, extra: 1 })).toBe(false)
    expect(openEncryptedField(field, key)).toBe('secret-token')
    expect(() => openEncryptedField(field, Buffer.alloc(32, 1))).toThrow(/belongs to key/)
    const doc = JSON.stringify({
      auth: { accessToken: field, refreshToken: field, domain: 'www.codebuddy.cn' },
      account: { uid: 'uid-enc', nickname: '加密账号' },
    })
    expect(hasEncryptedCredentialFields(doc)).toBe(true)
    expect(parseWorkBuddyAuth(doc, '/tmp/a.info')).toBeUndefined()
    expect(parseWorkBuddyAuth(doc, '/tmp/a.info', key)).toMatchObject({
      accessToken: 'secret-token',
      refreshToken: 'secret-token',
      uid: 'uid-enc',
      nickname: '加密账号',
    })
  })

  it('账号展示名优先 displayName > enterpriseUserName > nickname，并生成稳定 24 hex 账号 id', () => {
    expect(preferredAccountName({ displayName: '张三', enterpriseUserName: 'zhangsan', nickname: 'alias' })).toBe('张三')
    expect(preferredAccountName({ enterpriseUserName: 'zhangsan', nickname: 'alias' })).toBe('zhangsan')
    expect(preferredAccountName({ nickname: 'alias' })).toBe('alias')
    expect(preferredAccountName({ displayName: '   ', nickname: 'alias' })).toBe('alias')
    expect(preferredAccountName({})).toBe('')
    expect(mergeCredentialDisplayNames(
      { nickname: 'alias', displayName: '张三' },
      { nickname: 'alias' },
    ).displayName).toBe('张三')
    expect(workbuddyAccountId({ uin: '1001', uid: 'uid-1', nickname: 'a' })).toBe(
      workbuddyAccountId({ uin: '1001', uid: 'other', nickname: 'b' }),
    )
    expect(workbuddyAccountId({ uin: '1001' })).toMatch(/^[0-9a-f]{24}$/)
    expect(workbuddyAccountId({ uin: '1001' })).not.toBe(workbuddyAccountId({ uin: '1002' }))
  })

  it('扫描本机凭据：live 文件优先于 expiresAt 更晚的备份，并带 owner=desktop', async () => {
    const dir = path.join(mockUserData.dir, 'auth')
    fs.mkdirSync(dir, { recursive: true })
    const live = path.join(dir, 'workbuddy-desktop.info')
    const backup = path.join(dir, 'workbuddy-desktop.20260101.info')
    fs.writeFileSync(live, JSON.stringify({
      auth: {
        accessToken: 'live-token',
        refreshToken: 'live-refresh',
        expiresAt: Math.floor(Date.now() / 1000) + 100,
        domain: 'www.codebuddy.cn',
      },
      account: { uid: 'uid-live', nickname: '昵称', displayName: '真名', uin: '1001' },
    }))
    fs.writeFileSync(backup, JSON.stringify({
      auth: {
        accessToken: 'backup-token',
        expiresAt: Math.floor(Date.now() / 1000) + 999_999,
        domain: 'www.codebuddy.cn',
      },
      // 同一账号（与 live 共用 uin）——账号 id 优先按 uin 派生，缺 uin 会被当成另一个账号
      account: { uid: 'uid-live', uin: '1001', nickname: '昵称' },
    }))
    process.env['WORKBUDDY_AUTH_FILE'] = live
    const list = await readLocalCredentials()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      accessToken: 'live-token',
      refreshToken: 'live-refresh',
      region: 'cn',
      account: '真名',
      uid: 'uid-live',
      uin: '1001',
      owner: 'desktop',
    })
  })
})

describe('v5.43.4 网页登录协议', () => {
  it('start 走 /v2/plugin/auth/state?platform=workbuddy（POST {}），poll 先读 /account 并解析双拼写', async () => {
    const calls = stubFetch((url) => {
      if (url.includes('/auth/state')) {
        return jsonResponse({ code: 0, data: { state: 'st-1', authUrl: 'https://www.codebuddy.cn/login?state=st-1' } })
      }
      if (url.includes('/auth/token')) {
        return jsonResponse({
          code: 0,
          data: {
            accessToken: 'at-login',
            refresh_token: 'rt-login',
            expires_in: 3600,
            refreshExpiresAt: Date.now() + 7 * 86400000,
            domain: 'www.codebuddy.cn',
          },
        })
      }
      if (url.endsWith('/v2/plugin/account')) {
        return jsonResponse({ code: 0, data: { uid: 'uid-9', nickname: 'Zeta', uin: '1009' } })
      }
      return jsonResponse({ code: -1 }, 404)
    })
    const started = await startWebLogin('cn')
    expect(calls[0]?.url).toBe('https://www.codebuddy.cn/v2/plugin/auth/state?platform=workbuddy')
    expect(calls[0]?.init?.method).toBe('POST')
    expect(calls[0]?.init?.body).toBe('{}')
    expect(headersOf(calls[0]?.init)['Content-Type']).toBe('application/json')
    expect(started.key).toMatch(/^wbo_/)
    expect(started.url).toBe('https://www.codebuddy.cn/login?state=st-1')
    const polled = await pollWebLogin(started.key)
    expect(polled.status).toBe('ok')
    if (polled.status !== 'ok') throw new Error('expected ok')
    expect(polled.credential).toMatchObject({
      accessToken: 'at-login',
      refreshToken: 'rt-login',
      region: 'cn',
      account: 'Zeta',
      uid: 'uid-9',
      uin: '1009',
      domain: 'www.codebuddy.cn',
      owner: 'plugin',
    })
    expect(polled.credential.expiresAt).toBeGreaterThan(Date.now())
    expect(polled.credential.expiresAt).toBeLessThanOrEqual(Date.now() + 3600 * 1000)
    const profileCall = calls.find(call => call.url.endsWith('/v2/plugin/account'))
    expect(profileCall).toBeDefined()
    expect(headersOf(profileCall?.init)['Authorization']).toBe('Bearer at-login')
    expect(headersOf(profileCall?.init)['X-Domain']).toBe('www.codebuddy.cn')
  })

  it('poll 遇到业务错误码返回 pending；/account 空资料时回退 /login/account', async () => {
    let phase: 'pending' | 'success' = 'pending'
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      const target = String(url)
      urls.push(target)
      if (target.includes('/auth/state')) {
        return jsonResponse({ code: 0, data: { state: 'st-2' } })
      }
      if (target.includes('/auth/token')) {
        if (phase === 'pending') return jsonResponse({ code: 401, msg: 'pending' })
        return jsonResponse({ code: 0, data: { accessToken: 'at-2', domain: 'www.codebuddy.cn' } })
      }
      if (target.endsWith('/v2/plugin/account')) return jsonResponse({ code: 12151, data: {} })
      if (target.endsWith('/v2/plugin/login/account')) {
        return jsonResponse({ code: 0, data: { uid: 'legacy-uid', nickname: 'Legacy' } })
      }
      return jsonResponse({ code: -1 }, 404)
    })
    const started = await startWebLogin('cn')
    expect(started.url).toBe('https://www.codebuddy.cn/login?state=st-2')
    expect(await pollWebLogin(started.key)).toEqual({ status: 'pending' })
    phase = 'success'
    const polled = await pollWebLogin(started.key)
    expect(polled.status).toBe('ok')
    if (polled.status !== 'ok') throw new Error('expected ok')
    expect(polled.credential.uid).toBe('legacy-uid')
    expect(polled.credential.account).toBe('Legacy')
    expect(urls.some(u => u.endsWith('/v2/plugin/account'))).toBe(true)
    expect(urls.some(u => u.endsWith('/v2/plugin/login/account'))).toBe(true)
  })

  it('两个资料端点都为空时从 JWT 声明兜底身份', async () => {
    const token = jwtOf({ sub: 'jwt-sub', nickname: 'jwt-nick', uin: '1001', preferred_username: 'alias' })
    stubFetch((url) => {
      if (url.includes('/auth/state')) return jsonResponse({ code: 0, data: { state: 'st-3' } })
      if (url.includes('/auth/token')) {
        return jsonResponse({ code: 0, data: { accessToken: token, domain: 'www.workbuddy.ai' } })
      }
      return jsonResponse({ code: 12151, data: {} })
    })
    const started = await startWebLogin('global')
    const polled = await pollWebLogin(started.key)
    expect(polled.status).toBe('ok')
    if (polled.status !== 'ok') throw new Error('expected ok')
    expect(polled.credential).toMatchObject({
      region: 'global',
      uid: 'jwt-sub',
      nickname: 'jwt-nick',
      uin: '1001',
      account: 'jwt-nick',
    })
    expect(jwtIdentityOf(token).preferredUsername).toBe('alias')
  })

  it('global 登录默认走 workbuddy.ai，且 authUrl 缺失时按 state 拼授权地址', async () => {
    const calls = stubFetch((url) => {
      if (url.includes('/auth/state')) return jsonResponse({ code: 0, data: { state: 'st-g' } })
      return jsonResponse({ code: -1 }, 404)
    })
    const started = await startWebLogin('global')
    expect(calls[0]?.url).toBe('https://www.workbuddy.ai/v2/plugin/auth/state?platform=workbuddy')
    expect(started.url).toBe('https://www.workbuddy.ai/login?state=st-g')
  })
})

describe('v5.43.4 模型目录', () => {
  it('selectCliModels 过滤 router/disabled/缺 token 上限的条目，mergeModelRosters 以主名册为准', () => {
    const models = selectCliModels(
      [
        { id: 'auto', name: 'Auto', maxInputTokens: 1, maxOutputTokens: 1 },
        { id: 'glm-5.4', name: 'GLM-5.4', maxInputTokens: 1_000_000, maxOutputTokens: 32_000 },
        { id: 'disabled-model', name: 'Disabled', maxInputTokens: 1, maxOutputTokens: 1, disabled: true },
        { id: 'no-tokens', name: 'NoTokens' },
        { id: 'glm-5.3', name: '', maxInputTokens: 1_000_000, maxOutputTokens: 64_000 },
      ],
      [{ name: 'cli', models: ['glm-5.4', 'auto', 'disabled-model', 'glm-5.3'] }],
    )
    expect(models).toEqual([
      { id: 'glm-5.4', name: 'GLM-5.4' },
      { id: 'glm-5.3', name: 'glm-5.3' },
    ])
    expect(mergeModelRosters(
      [{ id: 'fast-model', name: 'Fast' }, { id: 'shared', name: 'CLI name' }],
      [{ id: 'shared', name: 'App name' }, { id: 'max-model', name: 'Max' }],
    )).toEqual([
      { id: 'fast-model', name: 'Fast' },
      { id: 'shared', name: 'CLI name' },
      { id: 'max-model', name: 'Max' },
    ])
  })

  it('国内版读 copilot.tencent.com/v3/config，带 App UA、Origin/Referer 与账号身份头', async () => {
    const token = 'at-models-cn'
    await saveCredential(cred({
      accessToken: token,
      uid: 'uid-m',
      enterpriseId: 'ent-m',
      domain: 'www.codebuddy.cn',
      region: 'cn',
      owner: 'desktop',
    }))
    const calls = stubFetch(() => jsonResponse({
      code: 0,
      data: {
        models: [
          { id: 'glm-5.4', name: 'GLM-5.4', maxInputTokens: 1_000_000, maxOutputTokens: 32_000 },
          { id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1_000_000, maxOutputTokens: 64_000 },
          { id: 'auto', name: 'Auto', maxInputTokens: 1, maxOutputTokens: 1 },
        ],
        agents: [{ name: 'cli', models: ['glm-5.4', 'auto', 'glm-5.3'] }],
      },
    }))
    const models = await listModels('cn', token)
    expect(models).toEqual([
      { id: 'glm-5.4', name: 'GLM-5.4' },
      { id: 'glm-5.3', name: 'GLM-5.3' },
    ])
    expect(calls[0]?.url).toBe('https://copilot.tencent.com/v3/config')
    const headers = headersOf(calls[0]?.init)
    expect(headers['Authorization']).toBe(`Bearer ${token}`)
    expect(headers['User-Agent']).toBe(PRODUCT_UA)
    expect(headers['Origin']).toBe('https://www.codebuddy.cn')
    expect(headers['Referer']).toBe('https://www.codebuddy.cn/')
    expect(headers['X-User-Id']).toBe('uid-m')
    expect(headers['X-Enterprise-Id']).toBe('ent-m')
    expect(headers['X-Tenant-Id']).toBe('ent-m')
    expect(headers['X-Domain']).toBe('www.codebuddy.cn')
    expect(headers['X-Product']).toBeUndefined()
  })

  it('国内版 /v3/config 失败回退 /v2/enterprises/personal/models，都失败回落静态表', async () => {
    const token = 'at-models-fallback'
    const calls = stubFetch((url) => {
      if (url.endsWith('/v3/config')) throw new Error('socket hang up')
      return jsonResponse({
        code: 0,
        data: {
          models: [{ id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1_000_000, maxOutputTokens: 64_000 }],
          agents: [{ name: 'cli', models: ['glm-5.3'] }],
        },
      })
    })
    const models = await listModels('cn', token)
    expect(models).toEqual([{ id: 'glm-5.3', name: 'GLM-5.3' }])
    expect(calls.map(call => call.url)).toEqual([
      'https://copilot.tencent.com/v3/config',
      'https://copilot.tencent.com/v2/enterprises/personal/models',
    ])
    vi.stubGlobal('fetch', async () => { throw new Error('offline') })
    const fallback = await listModels('cn', token)
    expect(fallback).toBe(FALLBACK_MODELS.cn)
    expect(fallback.some(m => m.id === 'hy4std')).toBe(true)
    expect(fallback.some(m => m.id === 'auto')).toBe(false)
  })

  it('国际版以 CLI UA 与 App UA 各读一次 /v3/config 并合并，且跟随 codebuddy.ai 域', async () => {
    const token = 'at-models-global'
    await saveCredential(cred({
      accessToken: token,
      region: 'global',
      domain: 'www.workbuddy.ai',
      uid: 'uid-g',
      enterpriseId: 'ent-g',
      owner: 'desktop',
    }))
    const calls = stubFetch((_url, init) => {
      const ua = headersOf(init)['User-Agent']
      if (ua === 'CLI/2.63.2 CodeBuddy/2.63.2') {
        return jsonResponse({
          code: 0,
          data: {
            models: [
              { id: 'fast-model', name: 'Fast', maxInputTokens: 200_000, maxOutputTokens: 32_000 },
              { id: 'shared', name: 'CLI shared', maxInputTokens: 200_000, maxOutputTokens: 32_000 },
            ],
            agents: [{ name: 'cli', models: ['fast-model', 'shared'] }],
          },
        })
      }
      return jsonResponse({
        code: 0,
        data: {
          models: [
            { id: 'shared', name: 'App shared', maxInputTokens: 200_000, maxOutputTokens: 32_000 },
            { id: 'max-model', name: 'Max', maxInputTokens: 200_000, maxOutputTokens: 32_000 },
          ],
          agents: [],
        },
      })
    })
    const models = await listModels('global', token)
    expect(models).toEqual([
      { id: 'fast-model', name: 'Fast' },
      { id: 'shared', name: 'CLI shared' },
      { id: 'max-model', name: 'Max' },
    ])
    expect(calls.map(call => call.url)).toEqual([
      'https://www.workbuddy.ai/v3/config',
      'https://www.workbuddy.ai/v3/config',
    ])
    expect(calls.map(call => headersOf(call.init)['User-Agent'])).toEqual([
      'CLI/2.63.2 CodeBuddy/2.63.2',
      'WorkBuddy/5.8.3',
    ])
    for (const call of calls) {
      const headers = headersOf(call.init)
      expect(headers['X-Product']).toBe('SaaS')
      expect(headers['X-Requested-With']).toBe('XMLHttpRequest')
      expect(headers['Connection']).toBe('close')
      expect(headers['X-User-Id']).toBe('uid-g')
      expect(headers['X-Enterprise-Id']).toBe('ent-g')
      expect(headers['X-Tenant-Id']).toBe('ent-g')
    }

    const aiToken = 'at-models-codebuddy-ai'
    await saveCredential(cred({
      accessToken: aiToken,
      region: 'global',
      domain: 'www.codebuddy.ai',
      owner: 'desktop',
    }))
    const aiCalls = stubFetch(() => jsonResponse({
      code: 0,
      data: {
        models: [{ id: 'primary-model', name: 'Primary', maxInputTokens: 272_000, maxOutputTokens: 72_000 }],
        agents: [{ name: 'cli', models: ['primary-model'] }],
      },
    }))
    const aiModels = await listModels('global', aiToken)
    expect(aiModels).toEqual([{ id: 'primary-model', name: 'Primary' }])
    expect(aiCalls[0]?.url).toBe('https://www.codebuddy.ai/v3/config')
  })
})

describe('v5.43.4 chat', () => {
  it('SSE 解析 content/思考字段/usage.credit，带 balanced 头与稳定 X-Conversation-ID', async () => {
    process.env['DSH_WORKBUDDY_PRIVATE_DATA'] = 'on'
    const calls = stubFetch(() => textResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"先想"}}]}',
      'data: {"choices":[{"delta":{"content":"你"}}]}',
      'data: {"choices":[{"delta":{"reasoning":"再想"}}]}',
      'data: {"choices":[{"delta":{"content":"好"}}]}',
      'data: {"usage":{"credit":1.5}}',
      'data: [DONE]',
    ].join('\n')))
    const c = cred({ accessToken: 'at-chat', uid: 'u-1', enterpriseId: 'ent-1' })
    const messages = [
      { role: 'developer', content: '你是助手' },
      { role: 'assistant', content: '历史', reasoning_content: '历史思考' },
      { role: 'user', content: '你好' },
    ]
    const text = await chat(c, 'glm-5.4', messages, 0.3)
    expect(text).toBe('你好')
    const call = calls[0]
    expect(call?.url).toBe('https://copilot.tencent.com/v2/chat/completions')
    expect(call?.init?.method).toBe('POST')
    const headers = headersOf(call?.init)
    expect(headers['Accept']).toBe('text/event-stream')
    expect(headers['Authorization']).toBe('Bearer at-chat')
    expect(headers['User-Agent']).toBe(CLIENT_UA)
    expect(headers['X-Requested-With']).toBe('XMLHttpRequest')
    expect(headers['X-CodeBuddy-Request']).toBe('1')
    expect(headers['Accept-Language']).toBe('zh-CN')
    expect(headers['X-Private-Data']).toBe('true')
    expect(headers['X-Product']).toBe('WorkBuddy')
    expect(headers['X-IDE-Name']).toBe('WorkBuddy')
    expect(headers['X-IDE-Type']).toBe('WorkBuddy')
    expect(headers['X-IDE-Version']).toBe('5.8.3')
    expect(headers['X-Agent-Purpose']).toBe('conversation')
    expect(headers['X-User-Id']).toBe('u-1')
    expect(headers['X-Enterprise-Id']).toBe('ent-1')
    expect(headers['X-Domain']).toBe('www.codebuddy.cn')
    expect(headers['Origin']).toBe('https://www.codebuddy.cn')
    expect(headers['Referer']).toBe('https://www.codebuddy.cn/')
    expect(headers['X-Conversation-ID']).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers['X-Conversation-Request-ID']).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers['X-Conversation-Message-ID']).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers['X-Root-Request-ID']).toBe(headers['X-Conversation-Request-ID'])
    const body = JSON.parse(String(call?.init?.body)) as {
      model: string
      stream: boolean
      temperature: number
      messages: Record<string, unknown>[]
    }
    expect(body.model).toBe('glm-5.4')
    expect(body.stream).toBe(true)
    expect(body.temperature).toBe(0.3)
    expect(body.messages[0]).toEqual({ role: 'system', content: '你是助手' })
    expect(body.messages[1]).toMatchObject({ role: 'assistant', reasoning_content: '历史思考', reasoning: '历史思考' })
    expect(body.messages[2]).toMatchObject({ role: 'user', content: '你好' })

    // usage.credit 通过 wb:last-credits 暴露（只反映最近一次调用：下一次无 usage 的调用会归零）
    registerWorkBuddyHandlers()
    const lastCreditsCall = mockHandle.mock.calls.find(call => call[0] === 'wb:last-credits')
    expect(lastCreditsCall).toBeDefined()
    const lastCredits = await (lastCreditsCall?.[1] as () => Promise<number>)()
    expect(lastCredits).toBe(1.5)

    // 相同前缀第二次请求：X-Conversation-ID 稳定，其余 id 每次重新生成
    const calls2 = stubFetch(() => textResponse('data: {"choices":[{"delta":{"content":"好"}}]}\n'))
    await chat(c, 'glm-5.4', messages, 0.3)
    const headers2 = headersOf(calls2[0]?.init)
    expect(headers2['X-Conversation-ID']).toBe(headers['X-Conversation-ID'])
    expect(headers2['X-Conversation-Request-ID']).not.toBe(headers['X-Conversation-Request-ID'])
    // 稳定会话 id 从实际发出去的 wire body（developer 已转 system、已补 system 头）派生
    expect(deriveStableConversationId(String(call?.init?.body))).toBe(headers['X-Conversation-ID'])
  })

  it('缺少 system 头时自动补占位；国际版按域切 chatBase 与 Accept-Language', async () => {
    const calls = stubFetch(() => textResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n'))
    const text = await chat(cred({
      region: 'global',
      domain: 'www.codebuddy.ai',
      uid: undefined,
      enterpriseId: undefined,
      expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
      lastRefreshAt: Date.now(),
      owner: 'desktop',
    }), 'primary-model', [{ role: 'user', content: 'hi' }])
    expect(text).toBe('ok')
    expect(calls[0]?.url).toBe('https://www.codebuddy.ai/v2/chat/completions')
    const headers = headersOf(calls[0]?.init)
    expect(headers['Accept-Language']).toBe('en-US')
    expect(headers['Origin']).toBe('https://www.codebuddy.ai')
    expect(headers['X-No-User-Id']).toBe('1')
    expect(headers['X-No-Enterprise-Id']).toBe('1')
    // 上游口径：domain 非空发 X-Domain，只有 domain 为空才发 X-No-Department-Info
    expect(headers['X-Domain']).toBe('www.codebuddy.ai')
    expect(headers['X-No-Department-Info']).toBeUndefined()
    const body = JSON.parse(String(calls[0]?.init?.body)) as { messages: Record<string, unknown>[] }
    expect(body.messages[0]).toEqual({ role: 'system', content: 'You are a helpful assistant.' })
  })

  it('SSE 业务错误块抛错；兼容裸 NDJSON 行；只有思考内容时报错', async () => {
    vi.stubGlobal('fetch', async () => textResponse('data: {"code":11128,"msg":"conversation id missing"}\n'))
    await expect(chat(cred(), 'glm-5.4', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/WorkBuddy 返回错误 11128/)

    vi.stubGlobal('fetch', async () => textResponse(
      '{"choices":[{"delta":{"content":"nd"}}]}\n{"choices":[{"delta":{"content":"json"}}]}\n',
    ))
    await expect(chat(cred(), 'glm-5.4', [{ role: 'user', content: 'hi' }])).resolves.toBe('ndjson')

    vi.stubGlobal('fetch', async () => textResponse('data: {"choices":[{"delta":{"reasoning_content":"只有思考"}}]}\n'))
    await expect(chat(cred(), 'glm-5.4', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/仅返回思考内容/)

    vi.stubGlobal('fetch', async () => textResponse('not sse at all', 500))
    await expect(chat(cred(), 'glm-5.4', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/WorkBuddy 请求失败（500）/)
  })
})

describe('v5.43.4 积分', () => {
  it('个人积分：按包统计 credits、过滤 point/resource_points、读 Precise 字段并带 billing 头', async () => {
    const calls = stubFetch(() => jsonResponse({
      code: 0,
      data: {
        Response: {
          Data: {
            Accounts: [
              {
                CapacityType: 4,
                PackageName: '体验版积分包',
                CapacityUnit: 'credits',
                CapacityRemain: 291,
                CapacitySize: 500,
                CycleCapacityRemainPrecise: '291.82',
                CycleCapacitySizePrecise: '500',
                CycleEndTime: '2126-12-31 23:59:59',
              },
              {
                CapacityType: 4,
                PackageName: '资源点包',
                CapacityUnit: 'point',
                SubProductCode: 'sp_tcaca_cb_bonus_resource_points',
                CycleCapacityRemain: 15000,
                CycleCapacitySize: 15000,
                CycleEndTime: '2126-12-31 23:59:59',
              },
              {
                CapacityType: 1,
                PackageName: '旧版赠包',
                CapacityRemain: 10,
                CapacitySize: 20,
                ExpiredTime: '2126-12-31 23:59:59',
              },
            ],
          },
        },
      },
    }))
    const result = await fetchCredits(cred({ accessToken: 'at-credits', uid: 'u-credits' }))
    expect(result).not.toBeNull()
    expect(result?.remaining).toBeCloseTo(301.82, 8)
    expect(result?.used).toBeCloseTo(218.18, 8)
    const call = calls[0]
    expect(call?.url).toBe('https://www.codebuddy.cn/v2/billing/meter/get-user-resource')
    expect(call?.init?.method).toBe('POST')
    const headers = headersOf(call?.init)
    expect(headers['Authorization']).toBe('Bearer at-credits')
    expect(headers['User-Agent']).toBe('WorkBuddy/5.8.3')
    expect(headers['X-CodeBuddy-Request']).toBe('1')
    expect(headers['X-Product']).toBe('WorkBuddy')
    expect(headers['Origin']).toBe('https://www.codebuddy.cn')
    expect(headers['Referer']).toBe('https://www.codebuddy.cn/')
    expect(headers['X-User-Id']).toBe('u-credits')
    const body = JSON.parse(String(call?.init?.body)) as Record<string, unknown>
    expect(body['PageNumber']).toBe(1)
    expect(body['PageSize']).toBe(100)
    expect(body['ProductCode']).toBe('p_tcaca')
    expect(body['Status']).toEqual([0, 3])
    expect(String(body['PackageEndTimeRangeBegin'])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  })

  it('企业账号走 get-enterprise-user-usage（无 /v2），remaining = limitNum - credit', async () => {
    const calls = stubFetch(() => jsonResponse({
      code: 0,
      msg: 'OK',
      data: { credit: 1234, limitNum: 5000, cycleResetTime: '2026-11-01 00:00:00' },
    }))
    const result = await fetchCredits(cred({ enterpriseId: 'ent-1', accessToken: 'at-ent' }))
    expect(result).toEqual({ remaining: 3766, used: 1234 })
    expect(calls[0]?.url).toBe('https://www.codebuddy.cn/billing/meter/get-enterprise-user-usage')
    expect(calls[0]?.init?.body).toBe('{}')
    const headers = headersOf(calls[0]?.init)
    expect(headers['X-Enterprise-Id']).toBe('ent-1')
    expect(headers['X-Tenant-Id']).toBe('ent-1')
    expect(headers['X-CodeBuddy-Request']).toBe('1')
  })

  it('上游不可读 / 空账号列表时返回 null', async () => {
    vi.stubGlobal('fetch', async () => jsonResponse({ code: 0, data: { Response: { Data: { Accounts: [] } } } }))
    expect(await fetchCredits(cred())).toBeNull()
    vi.stubGlobal('fetch', async () => jsonResponse({ code: 401, msg: 'token invalid' }, 401))
    expect(await fetchCredits(cred())).toBeNull()
    vi.stubGlobal('fetch', async () => { throw new Error('offline') })
    expect(await fetchCredits(cred())).toBeNull()
  })
})

describe('v5.43.4 凭据保存与刷新', () => {
  it('safeStorage 加密保存 access/refresh token（文件不含明文），并兼容旧格式', async () => {
    await saveCredential(cred({
      accessToken: 'at-saved',
      refreshToken: 'rt-saved',
      account: '测试账号',
      domain: 'www.codebuddy.cn',
      uid: 'uid-saved',
      owner: 'plugin',
    }))
    const file = path.join(mockUserData.dir, 'workbuddy.json')
    const rawText = fs.readFileSync(file, 'utf8')
    expect(rawText).not.toContain('at-saved')
    expect(rawText).not.toContain('rt-saved')
    const raw = JSON.parse(rawText) as Record<string, unknown>
    expect(typeof raw['enc']).toBe('string')
    expect(typeof raw['refreshEnc']).toBe('string')
    expect(raw['owner']).toBe('plugin')
    expect(raw['region']).toBe('cn')
    const loaded = await loadSavedCredential()
    expect(loaded).toMatchObject({
      accessToken: 'at-saved',
      refreshToken: 'rt-saved',
      region: 'cn',
      account: '测试账号',
      uid: 'uid-saved',
      domain: 'www.codebuddy.cn',
      owner: 'plugin',
    })

    // 旧版只有 enc 的文件仍可读
    fs.writeFileSync(file, JSON.stringify({
      enc: Buffer.from('enc:legacy-token', 'utf8').toString('base64'),
      region: 'global',
      account: 'Old',
      expiresAt: Date.now() + 3600_000,
    }))
    const legacy = await loadSavedCredential()
    expect(legacy).toMatchObject({
      accessToken: 'legacy-token',
      region: 'global',
      account: 'Old',
      owner: 'desktop',
    })
  })

  it('plugin 凭据过期时按需走 /v2/plugin/auth/token/refresh 并写回；desktop 只读不刷新', async () => {
    const calls = stubFetch((url) => {
      if (url.endsWith('/v2/plugin/auth/token/refresh')) {
        return jsonResponse({
          code: 0,
          data: { accessToken: 'at-new', refreshToken: 'rt-new', expiresIn: 3600, domain: 'www.codebuddy.cn' },
        })
      }
      return jsonResponse({ code: -1 }, 404)
    })
    await saveCredential(cred({
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      expiresAt: Date.now() - 1000,
      lastRefreshAt: Date.now() - 7200_000,
      domain: 'www.codebuddy.cn',
      owner: 'plugin',
    }))
    const refreshed = await loadSavedCredential()
    expect(refreshed).not.toBeNull()
    expect(refreshed?.accessToken).toBe('at-new')
    expect(refreshed?.refreshToken).toBe('rt-new')
    expect(refreshed?.expiresAt).toBeGreaterThan(Date.now())
    expect(refreshed?.lastRefreshAt).toBeGreaterThan(Date.now() - 5000)
    expect(calls[0]?.url).toBe('https://copilot.tencent.com/v2/plugin/auth/token/refresh')
    expect(calls[0]?.init?.method).toBe('POST')
    const headers = headersOf(calls[0]?.init)
    expect(headers['X-Refresh-Token']).toBe('rt-old')
    expect(headers['X-Auth-Refresh-Source']).toBe('workbuddy')
    expect(headers['User-Agent']).toBe(CLIENT_UA)
    expect(headers['X-Requested-With']).toBe('XMLHttpRequest')
    expect(headers['Authorization']).toBeUndefined()
    expect(headers['X-CodeBuddy-Request']).toBeUndefined()
    const rawAfter = JSON.parse(fs.readFileSync(path.join(mockUserData.dir, 'workbuddy.json'), 'utf8')) as Record<string, unknown>
    expect(mockSafeStorage.decryptString(Buffer.from(String(rawAfter['enc']), 'base64'))).toBe('at-new')
    expect(mockSafeStorage.decryptString(Buffer.from(String(rawAfter['refreshEnc']), 'base64'))).toBe('rt-new')

    // desktop owner 即使过期也不得轮换桌面端 refresh token
    const fetchSpy = vi.fn(async () => jsonResponse({ code: -1 }, 404))
    vi.stubGlobal('fetch', fetchSpy)
    await saveCredential(cred({
      accessToken: 'at-desktop',
      refreshToken: 'rt-desktop',
      expiresAt: Date.now() - 1000,
      domain: 'www.codebuddy.cn',
      owner: 'desktop',
    }))
    const desktop = await loadSavedCredential()
    expect(desktop?.accessToken).toBe('at-desktop')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('listAccounts 合并本机凭据与已保存凭据并去重', async () => {
    const dir = path.join(mockUserData.dir, 'auth')
    fs.mkdirSync(dir, { recursive: true })
    const live = path.join(dir, 'workbuddy-desktop.info')
    fs.writeFileSync(live, JSON.stringify({
      auth: {
        accessToken: 'local-token',
        expiresAt: Math.floor(Date.now() / 1000) + 86400,
        domain: 'www.codebuddy.cn',
      },
      account: { uid: 'uid-local', nickname: '本机号' },
    }))
    process.env['WORKBUDDY_AUTH_FILE'] = live
    await saveCredential(cred({
      accessToken: 'saved-token',
      refreshToken: 'saved-refresh',
      account: '网页号',
      uid: 'uid-saved',
      expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
      lastRefreshAt: Date.now(),
      owner: 'plugin',
    }))
    const fetchSpy = vi.fn(async () => jsonResponse({ code: -1 }, 404))
    vi.stubGlobal('fetch', fetchSpy)
    const accounts = await listAccounts()
    expect(accounts).toHaveLength(2)
    expect(accounts.find(a => a.origin === 'local')).toMatchObject({
      region: 'cn',
      account: '本机号',
      origin: 'local',
      active: false,
    })
    expect(accounts.find(a => a.origin === 'saved')).toMatchObject({
      region: 'cn',
      account: '网页号',
      origin: 'saved',
      active: false,
    })
    expect(accounts.every(a => /^[0-9a-f]{24}$/.test(a.id))).toBe(true)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
