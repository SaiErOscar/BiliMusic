import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { createDecipheriv, createVerify, generateKeyPairSync } from 'node:crypto'
import { renderToStaticMarkup } from 'react-dom/server'

/*
 * Trae 中国版接入：Electron 主进程 + preload + 平台层 + 设置面板 + AI 分发。
 *
 * 用 vi.hoisted 共享可变的 platform 桩，让 TraePane 与 ai.ts 在测试里看到同一份能力对象；
 * electron 模块用桩替换，以便在 node 环境直接 import electron/trae.ts 的纯函数。
 */
const mockPlatform = vi.hoisted(() => ({} as Record<string, unknown>))
const mockHandle = vi.hoisted(() => vi.fn())

vi.mock('@/platform', () => ({ platform: mockPlatform, isNativeApp: () => false }))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  ipcMain: { handle: mockHandle },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.from(''),
    decryptString: () => '',
  },
}))

import { AI_PRESETS, aiChat } from '../src/services/ai'
import { checkVisionCapability } from '../src/services/aiVision'
import { isAiConfigured } from '../src/services/aiTrackInsight'
import { AI_TABS } from '../src/components/AiConfigSheet'
import TraePane, { traePickPatch } from '../src/components/TraePane'
import { electronPlatform } from '../src/platform/electron'
import {
  FALLBACK_TRAE_MODELS,
  TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX,
  buildAgentV3Headers,
  buildTraeHeaders,
  decryptTraeStorageValue,
  encryptAgentV3Body,
  isCnPersonalCredential,
  normalizeTraeCredential,
  parseTraeAgentV3Sse,
  parseTraeCliToken,
  parseTraeModelRows,
  registerTraeHandlers,
  signTraeDeviceProof,
  traeAccountId,
  type TraeCredential,
} from '../electron/trae'
import type { AiSettings } from '../src/types'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

const cred: TraeCredential = {
  accessToken: 'trae-token-abc',
  refreshToken: 'trae-refresh-xyz',
  userId: 'user-1',
  accountName: '测试账号',
  host: 'https://api.trae.cn',
  expiresAtMs: Date.now() + 3600_000,
  edition: 'cn',
  source: 'saved',
}

const baseSettings: AiSettings = {
  baseUrl: '',
  model: '',
  apiKey: '',
  proxyMode: 'system',
  proxyUrl: '',
  recommendMode: 'click',
  userProfile: { text: '', updatedAt: '' },
  persona: '',
}

afterEach(() => {
  delete mockPlatform.trae
  mockHandle.mockClear()
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
})

describe('Trae 中国版：设置页分页与预设', () => {
  it('AI_TABS 含 trae-cn（Trae 中国版），既有三页不丢', () => {
    expect(AI_TABS).toContainEqual({ id: 'trae-cn', label: 'Trae 中国版' })
    expect(AI_TABS.map((t) => t.id)).toEqual(['direct', 'wb-cn', 'wb-global', 'trae-cn'])
    expect(AI_TABS.length).toBe(4)
  })

  it('AI_PRESETS 含 Trae 中国版（baseUrl/model 为空，走面板选账号与模型）', () => {
    const trae = AI_PRESETS.find((p) => p.id === 'trae')
    expect(trae).toEqual({ id: 'trae', label: 'Trae 中国版', baseUrl: '', model: '' })
    expect(AI_PRESETS.find((p) => p.id === 'workbuddy')).toBeTruthy()
  })
})

describe('AI 分发：source=trae 走 platform.trae.chat', () => {
  it('使用 traeModel 与 savedCredential，并透传温度', async () => {
    const calls: unknown[][] = []
    mockPlatform.trae = {
      savedCredential: async () => cred,
      chat: async (...args: unknown[]) => {
        calls.push(args)
        return '来自 Trae 的回复'
      },
    }
    const out = await aiChat(
      { ...baseSettings, source: 'trae', traeModel: 'DeepSeek-V4-Flash-Official' },
      { messages: [{ role: 'user', content: '你好' }], temperature: 0.2 },
    )
    expect(out).toBe('来自 Trae 的回复')
    expect(calls.length).toBe(1)
    expect(calls[0][0]).toEqual(cred)
    expect(calls[0][1]).toBe('DeepSeek-V4-Flash-Official')
    expect(calls[0][2]).toEqual([{ role: 'user', content: '你好' }])
    expect(calls[0][3]).toBe(0.2)
  })

  it('能力缺失 / 未登录 / 未选模型分别给出可读错误', async () => {
    const cfg = { ...baseSettings, source: 'trae' as const, traeModel: 'glm-5.2' }
    await expect(aiChat(cfg, { messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow('当前环境不支持 Trae')
    mockPlatform.trae = { savedCredential: async () => null, chat: async () => 'x' }
    await expect(aiChat(cfg, { messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow('尚未登录 Trae 中国版')
    mockPlatform.trae = { savedCredential: async () => cred, chat: async () => 'x' }
    await expect(aiChat({ ...baseSettings, source: 'trae' }, { messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow('尚未选择 Trae 模型')
  })

  it('源码口径：trae 分支排在 API 三项检查之前，不要求 baseUrl/apiKey', () => {
    const src = read('src/services/ai.ts')
    const body = src.slice(src.indexOf('export async function aiChat'), src.indexOf('export async function testAiConnection'))
    const traeAt = body.indexOf("config.source === 'trae'")
    const urlAt = body.indexOf('未配置 API 地址')
    expect(traeAt).toBeGreaterThan(-1)
    expect(urlAt).toBeGreaterThan(-1)
    expect(traeAt).toBeLessThan(urlAt)
    expect(body).toContain('trae.savedCredential()')
    expect(body).toContain('config.traeModel')
    expect(body).toContain('trae.chat(cred, model')
  })

  it('首页/曲目解析的「已配置」判定把 trae 视作可用来源', () => {
    expect(isAiConfigured({ ...baseSettings, source: 'trae', traeModel: 'glm-5.2' })).toBe(true)
    expect(isAiConfigured({ ...baseSettings, source: 'trae' })).toBe(false)
    const discover = read('src/components/DiscoverAiRecommend.tsx')
    expect(discover).toContain("settings?.source === 'trae'")
    expect(discover).toContain('settings.traeModel')
    expect(discover).toContain('Trae 中国版需要先选一个模型')
  })
})

describe('AI 视觉能力：Trae 保守禁用并说明原因', () => {
  it('source=trae 一律不放行，原因提到 Trae', () => {
    const r = checkVisionCapability('gpt-4o', 'trae')
    expect(r.supported).toBe(false)
    expect(r.reason).toContain('Trae 中国版')
    // 直连的视觉模型判定不受影响
    expect(checkVisionCapability('gpt-4o').supported).toBe(true)
  })
})

describe('平台能力探测：Platform.trae', () => {
  it('electronAPI 缺失或没有 trae 时返回 undefined', () => {
    expect(electronPlatform.trae).toBeUndefined()
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = { platform: 'win32' }
    expect(electronPlatform.trae).toBeUndefined()
  })

  it('注入 electronAPI.trae 后 getter 原样透出（老 preload 升级后可用）', () => {
    const trae = {
      localCredentials: async () => [cred],
      savedCredential: async () => cred,
      saveCredential: async () => ({ ok: true }),
      models: async () => [{ id: 'glm-5.2', name: 'GLM-5.2' }],
      chat: async () => 'ok',
      accounts: async () => [],
      credits: async () => null,
      lastCredits: async () => 0,
    }
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = { platform: 'win32', trae }
    expect(electronPlatform.trae).toBe(trae)
  })

  it('Platform 类型与 electron.d.ts 声明齐全（无 startLogin/pollLogin）', () => {
    const types = read('src/platform/types.ts')
    expect(types).toContain('export type PlatformTrae')
    expect(types).toContain('trae?: PlatformTrae')
    const dts = read('src/types/electron.d.ts')
    for (const name of ['TraeCredential', 'TraeAccount', 'TraeSaveResult', 'TraeCredits', 'trae?: {']) {
      expect(dts).toContain(name)
    }
    expect(dts).not.toContain('trae:start-login')
    const index = read('src/types/index.ts')
    expect(index).toContain("'provider' | 'workbuddy' | 'trae'")
    expect(index).toContain('traeModel?: string')
  })
})

describe('主进程 / preload 接线', () => {
  it('main.ts 注册 registerTraeHandlers，且 8 个 IPC 通道与 shim.js 的 traeApi 完全一致', () => {
    const main = read('electron/main.ts')
    expect(main).toContain("import { registerTraeHandlers } from './trae'")
    expect(main).toContain('registerTraeHandlers()')

    registerTraeHandlers()
    const registered = mockHandle.mock.calls.map((c) => c[0] as string)
    expect(registered).toEqual([
      'trae:local-credentials',
      'trae:saved-credential',
      'trae:save-credential',
      'trae:models',
      'trae:chat',
      'trae:accounts',
      'trae:credits',
      'trae:last-credits',
    ])

    const preload = read('electron/preload.cjs')
    const shim = read('src-tauri/src/shim.js')
    const preloadChannels = [...preload.matchAll(/ipcRenderer\.invoke\('(trae:[^']+)'/g)].map((m) => m[1])
    const shimChannels = [...shim.matchAll(/call\('(trae:[^']+)'/g)].map((m) => m[1])
    expect(preloadChannels).toEqual(registered)
    expect(shimChannels).toEqual(registered)
    expect(preload).toContain('trae: {')
    expect(preload).not.toContain('trae:start-login')
    expect(preload).not.toContain('trae:poll-login')
    // 每个 trae 方法都转发到对应的 trae: 通道
    for (const method of ['localCredentials', 'savedCredential', 'saveCredential', 'models', 'chat', 'accounts', 'credits', 'lastCredits']) {
      expect(preload).toMatch(new RegExp('\\b' + method + ': \\([^)]*\\) => ipcRenderer\\.invoke\\(\'trae:'))
    }
  })

  it('electron/ai.ts 持久化 source=trae 与 traeModel（三处：读 / 写 / set-config）', () => {
    const ai = read('electron/ai.ts')
    const hits = ai.match(/source === 'workbuddy' \|\| (raw|cfg|cfg\?)\.source === 'trae'/g) || []
    expect(hits.length).toBe(3)
    expect((ai.match(/traeModel:/g) || []).length).toBeGreaterThanOrEqual(3)
  })

  it('Settings.tsx 最小分发：trae-cn 渲染 TraePane，摘要显示 Trae 中国版', () => {
    const settings = read('src/pages/Settings.tsx')
    expect(settings).toContain('<TraePane')
    expect(settings).toContain("aiTab === 'trae-cn'")
    expect(settings).toContain('traePickPatch(aiConfig, model)')
    // source: 'trae' 由 traePickPatch 写入（Settings 只调用它，不再内联字段）
    expect(read('src/components/TraePane.tsx')).toMatch(/source: 'trae'/)
    expect(settings).toContain('当前：Trae 中国版 · ')
    expect(settings).toContain("aiConfig.source === 'trae'")
    expect(settings).toContain("p.id !== 'workbuddy' && p.id !== 'trae'")
  })
})

describe('electron/trae.ts 纯函数', () => {
  it('normalizeTraeCredential 展开账号字段；缺 token 返回 undefined', () => {
    const c = normalizeTraeCredential({
      token: 'tok-1',
      userId: 'u-9',
      expiredAt: 1900000000000,
      refreshToken: 'rt-1',
      host: 'https://api.trae.cn',
      account: { username: '小明', tenant_id: '' },
    }, 'cn', 'desktop')
    expect(c).toBeTruthy()
    expect(c!.accessToken).toBe('tok-1')
    expect(c!.refreshToken).toBe('rt-1')
    expect(c!.userId).toBe('u-9')
    expect(c!.accountName).toBe('小明')
    expect(c!.host).toBe('https://api.trae.cn')
    expect(c!.expiresAtMs).toBe(1900000000000)
    expect(c!.edition).toBe('cn')
    expect(c!.source).toBe('desktop')
    expect(normalizeTraeCredential({ userId: 'u-9' }, 'cn', 'desktop')).toBeUndefined()
    expect(normalizeTraeCredential(null, 'cn', 'desktop')).toBeUndefined()
  })

  it('只接受中国版个人账号：过滤企业账号（tenantId）与非 cn 区域', () => {
    expect(isCnPersonalCredential(cred)).toBe(true)
    expect(isCnPersonalCredential({ ...cred, tenantId: 'tenant-1' })).toBe(false)
    expect(isCnPersonalCredential({ ...cred, userRegion: 'sg' })).toBe(false)
    expect(isCnPersonalCredential({ ...cred, host: 'https://www.trae.ai' })).toBe(false)
    expect(isCnPersonalCredential({ ...cred, edition: 'ai' as unknown as 'cn' })).toBe(false)
  })

  it('traeAccountId 稳定且不泄露 userId 明文', () => {
    const id = traeAccountId(cred)
    expect(id).toBe(traeAccountId({ ...cred, accountName: '另一个显示名' }))
    expect(id).not.toBe(traeAccountId({ ...cred, userId: 'user-2' }))
    expect(id).toHaveLength(24)
    expect(id).not.toContain('user-1')
  })

  it('parseTraeCliToken 解析裸 JWT 与 JSON 包装；非法输入抛错', () => {
    const payload = Buffer.from(JSON.stringify({ data: { user_id: 'cli-user' }, exp: 1700000000 })).toString('base64url')
    const jwt = 'eyJhbGciOiJub25lIn0.' + payload + '.sig'
    const claims = parseTraeCliToken(jwt)
    expect(claims.accessToken).toBe(jwt)
    expect(claims.userId).toBe('cli-user')
    expect(claims.expiresAtMs).toBe(1700000000000)
    expect(parseTraeCliToken(JSON.stringify({ token: jwt })).userId).toBe('cli-user')
    expect(() => parseTraeCliToken('not-a-jwt')).toThrow()
    expect(() => parseTraeCliToken('')).toThrow()
  })

  it('decryptTraeStorageValue 拒绝过短密文与未知头', () => {
    expect(() => decryptTraeStorageValue(Buffer.from('short').toString('base64'))).toThrow(/too short/)
    const badHeader = Buffer.alloc(140)
    badHeader.write('xxxxxx', 0, 'ascii')
    expect(() => decryptTraeStorageValue(badHeader.toString('base64'))).toThrow(/unsupported/)
  })

  it('parseTraeModelRows 只保留对话/自定义模型，展示名回落 id 并去重', () => {
    const rows = parseTraeModelRows([
      { config_name: 'DeepSeek-V4-Flash-Official', usage: 'chat_completion', display_config: { display_name: 'DeepSeek-V4-Flash' } },
      { config_name: 'summary_tool', usage: 'summary' },
      { config_name: 'glm-5.2' },
      { config_name: 'glm-5.2', usage: 'custom_model', display_config: { display_name: 'GLM-5.2' } },
      { config_name: '', usage: 'chat_completion' },
      { config_name: 'kimi-k2.6', usage: 'chat_completion', display_config: { display_name: '-' } },
    ])
    expect(rows).toEqual([
      { id: 'DeepSeek-V4-Flash-Official', name: 'DeepSeek-V4-Flash' },
      { id: 'glm-5.2', name: 'GLM-5.2' },
      { id: 'kimi-k2.6', name: 'kimi-k2.6' },
    ])
    expect(parseTraeModelRows(null)).toEqual([])
    expect(FALLBACK_TRAE_MODELS.length).toBeGreaterThan(0)
    expect(FALLBACK_TRAE_MODELS.map((m) => m.id)).toContain('DeepSeek-V4-Flash-Official')
  })

  it('parseTraeAgentV3Sse 拼接 output/thought、汇总 credits、解析完成状态', () => {
    const raw = [
      'event: output',
      'data: {"response":"你"}',
      '',
      'event: thought',
      'data: {"thought":"好","reasoning_content":"先想一下"}',
      '',
      'event: output',
      'data: {"response":"好"}',
      '',
      'event: token_usage',
      'data: {"usage":{"credits":2.5}}',
      '',
      'event: token_usage',
      'data: {"usage":{"extra_info":{"credit":1}}}',
      '',
      'event: turn_completion',
      'data: {"finish_reason":"stop","task_completion":true}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const r = parseTraeAgentV3Sse(raw)
    expect(r.text).toBe('你好')
    expect(r.reasoning).toBe('先想一下')
    expect(r.credits).toBe(3.5)
    expect(r.finishReason).toBe('stop')
    expect(r.taskCompletion).toBe(true)
    expect(() => parseTraeAgentV3Sse('event: error\ndata: {"code":1001,"message":"token invalid"}')).toThrow(/Trae 返回错误/)
  })

  it('encryptAgentV3Body 用基准密钥 + salt 异或 + AES-256-GCM，可逆且 AAD=requestedAt', () => {
    const enc = encryptAgentV3Body('你好 trae')
    expect(enc.pin).toMatch(/^[0-9a-f]{16}$/)
    expect(enc.requestedAt).toMatch(/^\d+$/)
    const salt = Buffer.from(enc.pin, 'hex')
    const key = Buffer.from(TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX, 'hex')
    for (let i = 0; i < 8; i += 1) key[i] = (key[i] ?? 0) ^ (salt[i] ?? 0)
    const blob = Buffer.from(enc.body, 'base64')
    const nonce = blob.subarray(0, 12)
    const tag = blob.subarray(blob.length - 16)
    const ciphertext = blob.subarray(12, blob.length - 16)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(Buffer.from(enc.requestedAt, 'utf8'))
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    expect(plaintext).toBe('你好 trae')
  })

  it('signTraeDeviceProof 用设备私钥对「POST\\npath\\nclientId\\nrefreshToken\\ntimestamp\\nnonce」签名', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const privateKeyPEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const proof = signTraeDeviceProof({
      path: '/trae/api/v3/oauth/ExchangeToken',
      clientId: 'client-1',
      refreshToken: 'rt-1',
      privateKeyPEM,
      timestamp: 123,
      nonce: 'abc',
    })
    expect(proof.Timestamp).toBe(123)
    expect(proof.Nonce).toBe('abc')
    const verifier = createVerify('sha256')
    verifier.update('POST\n/trae/api/v3/oauth/ExchangeToken\nclient-1\nrt-1\n123\nabc')
    expect(verifier.verify(publicKey, proof.Signature, 'base64')).toBe(true)
  })

  it('buildTraeHeaders / buildAgentV3Headers 带齐鉴权与 agent-v3 专用头', () => {
    const identity = {
      edition: 'cn' as const,
      machineId: 'm-1',
      deviceId: 'd-1',
      osVersion: 'windows 11',
      platform: 'win32' as NodeJS.Platform,
      appVersion: '3.4.38',
    }
    const modelDetail = buildTraeHeaders(cred, identity as never, { requestId: 'req-1', profile: 'model-detail' })
    expect(modelDetail['Authorization']).toBe('Cloud-IDE-JWT trae-token-abc')
    expect(modelDetail['x-custom-trace-id']).toBe('req1')
    expect(modelDetail['Accept']).toBe('application/json')
    expect(modelDetail['x-machine-id']).toBe('m-1')

    const agent = buildAgentV3Headers(cred, identity as never, 'aabb', '1700000000', 1700000000123)
    expect(agent['X-Request-Pin']).toBe('aabb')
    expect(agent['X-Requested-At']).toBe('1700000000')
    expect(agent['X-Requested-At-Ms']).toBe('1700000000123')
    expect(agent['x-plugin-channel']).toBe('stable_cn')
    expect(agent['Accept']).toBe('text/event-stream')
    expect(agent['X-User-Region']).toBe('CN')
  })
})

describe('TraePane 面板', () => {
  it('能力缺失时给出不支持提示', () => {
    const html = renderToStaticMarkup(createElement(TraePane, { onPick: () => {} }))
    expect(html).toContain('当前环境不支持 Trae 中国版')
  })

  it('有 Trae 能力但无本地凭据时显示登录提示与各分区', () => {
    mockPlatform.trae = {
      localCredentials: async () => [],
      savedCredential: async () => null,
      saveCredential: async () => ({ ok: true }),
      models: async () => [],
      chat: async () => '',
      accounts: async () => [],
      credits: async () => null,
      lastCredits: async () => 0,
    }
    const html = renderToStaticMarkup(createElement(TraePane, { onPick: () => {} }))
    expect(html).toContain('未检测到本机 Trae 中国版登录，请先在 Trae 中国版客户端登录')
    expect(html).toContain('本机凭据')
    expect(html).toContain('账号池')
    expect(html).toContain('模型')
    expect(html).toContain('使用此模型')
    // 不提供网页登录入口
    expect(html).not.toContain('用浏览器登录')
    expect(html).toContain('不支持网页登录')
    expect(html).not.toMatch(/<button[^>]*>[^<]*登录/)
  })

  it('traePickPatch：切到 trae 时记住原直连配置并写入 traeModel', () => {
    const patch = traePickPatch(
      { ...baseSettings, baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'sk-x', source: 'provider' },
      'glm-5.2',
    )
    expect(patch.source).toBe('trae')
    expect(patch.traeModel).toBe('glm-5.2')
    expect(patch.savedApis?.length).toBe(1)
    expect(patch.savedApis?.[0]).toMatchObject({
      label: 'api.deepseek.com',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      apiKey: 'sk-x',
    })
  })

  it('traePickPatch：无直连地址或已是 trae 时不重复记入 savedApis', () => {
    const empty = traePickPatch({ ...baseSettings, source: 'provider' }, 'glm-5.2')
    expect(empty).toEqual({ source: 'trae', traeModel: 'glm-5.2' })
    const already = traePickPatch(
      { ...baseSettings, baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'sk-x', source: 'trae' },
      'glm-5.2',
    )
    expect(already.savedApis).toBeUndefined()
  })

  it('TraePane 源码包含凭据读取、保存与模型/积分调用契约', () => {
    const pane = read('src/components/TraePane.tsx')
    expect(pane).toContain('cap.localCredentials()')
    expect(pane).toContain('cap.savedCredential()')
    expect(pane).toContain('cap.accounts()')
    expect(pane).toContain("cap.models('cn', cred.accessToken)")
    expect(pane).toContain('cap.saveCredential(')
    expect(pane).toContain('cap.credits(cred)')
    expect(pane).toContain('onPick(current, model)')
    // 失败静默：credits 的 catch 不写错误文案
    const creditsFn = pane.slice(pane.indexOf('const refreshCredits'), pane.indexOf('/* 打开分页时'))
    expect(creditsFn).toContain('catch')
    expect(creditsFn).not.toContain('setMsg')
  })
})

describe('备份：Trae 凭据随备份往返（可选、默认不分享）', () => {
  it('备份选择项含 traeCredential；可分享选择不含它；源码接入收集与写回', async () => {
    const { DEFAULT_BACKUP_SELECTION, SHAREABLE_BACKUP_SELECTION, selectionHasSecrets } = await import('../src/utils/backup')
    expect(DEFAULT_BACKUP_SELECTION.traeCredential).toBe(true)
    expect(SHAREABLE_BACKUP_SELECTION.traeCredential).toBe(false)
    expect(selectionHasSecrets({ ...SHAREABLE_BACKUP_SELECTION, traeCredential: true })).toBe(true)
    const src = read('src/utils/backup.ts')
    expect(src).toContain('loadTraeCredentialForBackup')
    expect(src).toContain("cfg.source !== 'trae'")
    expect(src).toContain('platform.trae.saveCredential(payload.traeCredential)')
    expect(src).toContain('Trae 中国版凭证')
    const modal = read('src/components/BackupModal.tsx')
    expect(modal).toContain('traeCredential')
    expect(modal).toContain('Trae 中国版凭证')
  })
})
