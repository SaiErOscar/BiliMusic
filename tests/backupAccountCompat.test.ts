// v1.5.3 备份账号兼容：字段规范化、三态判定、缺 UID 时用 nav 补全
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const mockPlatform = vi.hoisted(() => ({} as Record<string, unknown>))
const mockGetNavInfo = vi.hoisted(() => vi.fn())
vi.mock('@/platform', () => ({ platform: mockPlatform, isNativeApp: () => false }))
vi.mock('@/services/bilibiliApi', () => ({ getNavInfo: mockGetNavInfo }))

import {
  normalizeBackupAccount,
  extractBackupAccount,
  hasBackupCredentials,
  collectBackup,
  buildBackupFile,
  readBackupMeta,
  describeBackupContents,
  restoreBackupAccount,
  type BackupPayload,
} from '../src/utils/backup'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

function samplePayload(): BackupPayload {
  return {
    app: 'biliMusic', type: 'backup', formatVersion: 1, exportedAt: '2026-09-28T10:00:00.000Z',
    account: { dedeUserId: '12345', sessdata: 'sd', biliJct: 'jct', username: '小明', avatar: '' },
    playlists: [], playlistTombstones: [], favorites: [], favoriteTombstones: [],
    recent: [], downloads: [], lyricOffsets: {},
    settings: {} as BackupPayload['settings'], theme: 'system' as const,
  }
}

describe('normalizeBackupAccount：兼容旧/异形字段', () => {
  it('camelCase 标准字段原样识别', () => {
    expect(normalizeBackupAccount({ dedeUserId: '1', sessdata: 's', biliJct: 'j', ckMd5: 'm', username: 'u', avatar: 'a' }))
      .toEqual({ dedeUserId: '1', sessdata: 's', biliJct: 'j', ckMd5: 'm', username: 'u', avatar: 'a' })
  })

  it('异形字段名：uid / mid / sessData / SESSDATA / bili_jct / dedeCkMd5 / uname / face', () => {
    const a = normalizeBackupAccount({ uid: 42, sessData: 'S1', bili_jct: 'J1', dedeCkMd5: 'C1', uname: '阿明', face: 'https://f' })
    expect(a).toMatchObject({ dedeUserId: '42', sessdata: 'S1', biliJct: 'J1', ckMd5: 'C1', username: '阿明', avatar: 'https://f' })
    const b = normalizeBackupAccount({ mid: '7788', SESSDATA: 'S2', biliJct: 'J2', ckMd5: 'C2', name: 'N', avatar: 'A' })
    expect(b).toMatchObject({ dedeUserId: '7788', sessdata: 'S2', biliJct: 'J2', ckMd5: 'C2', username: 'N', avatar: 'A' })
    const c = normalizeBackupAccount({ dede_user_id: '99', sessdata: 'S3', DedeUserID__ckMd5: 'C3', username: 'U' })
    expect(c).toMatchObject({ dedeUserId: '99', sessdata: 'S3', ckMd5: 'C3' })
  })

  it('旧格式纯字符串 uid 与整串 Cookie 文本', () => {
    expect(normalizeBackupAccount('98765')).toEqual({ dedeUserId: '98765', sessdata: '', biliJct: '', ckMd5: '', username: '', avatar: '' })
    const fromCookie = normalizeBackupAccount('SESSDATA=abc%2C123; bili_jct=jct9; DedeUserID=321; DedeUserID__ckMd5=ck')
    expect(fromCookie).toMatchObject({ sessdata: 'abc%2C123', biliJct: 'jct9', dedeUserId: '321', ckMd5: 'ck' })
  })

  it('空值 / 无可识别字段返回 null', () => {
    expect(normalizeBackupAccount(null)).toBeNull()
    expect(normalizeBackupAccount(undefined)).toBeNull()
    expect(normalizeBackupAccount('')).toBeNull()
    expect(normalizeBackupAccount({})).toBeNull()
    expect(normalizeBackupAccount({ dedeUserId: '', sessdata: '   ', username: '' })).toBeNull()
    expect(normalizeBackupAccount({ foo: 'bar' })).toBeNull()
  })
})

describe('extractBackupAccount：账号字段落在 payload 别处也能取到', () => {
  it('payload.account 是旧格式字符串 uid，凭证在 payload.cookies', () => {
    const acc = extractBackupAccount({
      account: '12345',
      cookies: { SESSDATA: 'sess', bili_jct: 'jct', DedeUserID__ckMd5: 'ck', uname: '用户' },
    })
    expect(acc).toMatchObject({ dedeUserId: '12345', sessdata: 'sess', biliJct: 'jct', ckMd5: 'ck', username: '用户' })
  })

  it('账号在 payload.user / payload.cookie 字符串里', () => {
    expect(extractBackupAccount({ user: { mid: 55, uname: 'U', face: 'F' } })).toMatchObject({ dedeUserId: '55', username: 'U', avatar: 'F' })
    expect(extractBackupAccount({ cookie: 'SESSDATA=s; DedeUserID=66; bili_jct=j' })).toMatchObject({ sessdata: 's', dedeUserId: '66', biliJct: 'j' })
  })

  it('payload.account 为标准对象时正常提取；无账号返回 null', () => {
    expect(extractBackupAccount({ account: { dedeUserId: '1', sessdata: 's', biliJct: 'j', username: 'u', avatar: 'a' } }))
      .toMatchObject({ dedeUserId: '1', sessdata: 's' })
    expect(extractBackupAccount({ account: null })).toBeNull()
    expect(extractBackupAccount(null)).toBeNull()
  })

  it('hasBackupCredentials 只以 SESSDATA 为准', () => {
    expect(hasBackupCredentials({ dedeUserId: '', sessdata: 'sd', biliJct: '', username: '', avatar: '' })).toBe(true)
    expect(hasBackupCredentials({ dedeUserId: '1', sessdata: '', biliJct: '', username: '', avatar: '' })).toBe(false)
    expect(hasBackupCredentials(null)).toBe(false)
  })
})

describe('collectBackup / buildBackupFile / describeBackupContents 口径一致', () => {
  beforeEach(() => {
    localStorage.clear()
    for (const k of Object.keys(mockPlatform)) delete (mockPlatform as Record<string, unknown>)[k]
    mockGetNavInfo.mockReset()
  })
  afterEach(() => {
    for (const k of Object.keys(mockPlatform)) delete (mockPlatform as Record<string, unknown>)[k]
  })

  it('collectBackup：只要 getCookies 返回 SESSDATA 就写入账号（dedeUserId 可为空）', async () => {
    ;(mockPlatform as Record<string, unknown>).auth = {
      getCookies: vi.fn().mockResolvedValue({ isLoggedIn: false, sessdata: 'SESS', biliJct: 'JCT', dedeUserId: '', dedeCkMd5: 'CK' }),
    }
    const p = await collectBackup()
    expect(p.account).toMatchObject({ sessdata: 'SESS', biliJct: 'JCT', dedeUserId: '', ckMd5: 'CK' })
    const file = await buildBackupFile(p, 'pw')
    expect(readBackupMeta(file).hasAccount).toBe(true)
  })

  it('collectBackup：没有 SESSDATA 时账号为 null', async () => {
    ;(mockPlatform as Record<string, unknown>).auth = {
      getCookies: vi.fn().mockResolvedValue({ isLoggedIn: true, sessdata: '', biliJct: '', dedeUserId: '1' }),
    }
    const p = await collectBackup()
    expect(p.account).toBeNull()
  })

  it('buildBackupFile：meta.hasAccount 以 SESSDATA 为准', async () => {
    const withCred = samplePayload()
    withCred.account = { dedeUserId: '', sessdata: 'sd', biliJct: '', username: '', avatar: '' }
    expect(readBackupMeta(await buildBackupFile(withCred, 'pw')).hasAccount).toBe(true)
    const uidOnly = samplePayload()
    uidOnly.account = { dedeUserId: '12345', sessdata: '', biliJct: '', username: '', avatar: '' }
    expect(readBackupMeta(await buildBackupFile(uidOnly, 'pw')).hasAccount).toBe(false)
    const none = samplePayload()
    none.account = null
    expect(readBackupMeta(await buildBackupFile(none, 'pw')).hasAccount).toBe(false)
  })

  it('describeBackupContents：旧格式账号（字符串 uid + cookies）也列出 B 站账号', () => {
    const legacy = { ...samplePayload(), account: '12345', cookies: { SESSDATA: 's', DedeUserID: '12345' } } as unknown as BackupPayload
    expect(describeBackupContents(legacy)).toContain('B 站账号')
  })
})

describe('restoreBackupAccount：缺 UID 时用 SESSDATA 调 nav 补全', () => {
  beforeEach(() => {
    localStorage.clear()
    for (const k of Object.keys(mockPlatform)) delete (mockPlatform as Record<string, unknown>)[k]
    mockGetNavInfo.mockReset()
  })
  afterEach(() => {
    for (const k of Object.keys(mockPlatform)) delete (mockPlatform as Record<string, unknown>)[k]
  })

  it('无 sessdata 时给出缺少 SESSDATA 的明确提示', async () => {
    ;(mockPlatform as Record<string, unknown>).auth = { setCookies: vi.fn() }
    const r = await restoreBackupAccount({ dedeUserId: '1', sessdata: '', biliJct: '', username: 'u', avatar: '' })
    expect(r.ok).toBe(false)
    expect(r.message).toContain('SESSDATA')
  })

  it('有 sessdata 无 dedeUserId：先写 SESSDATA → nav 取 mid → 补写完整 Cookie 并验证', async () => {
    const setCookies = vi.fn()
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: true })
    const fetchBiliJson = vi.fn().mockResolvedValue({ isLogin: true, mid: 7788, uname: '备份用户', face: 'https://face' })
    ;(mockPlatform as Record<string, unknown>).auth = { setCookies }
    ;(mockPlatform as Record<string, unknown>).biliRequest = { fetchBiliJson }
    const r = await restoreBackupAccount({ dedeUserId: '', sessdata: 'SESS', biliJct: 'JCT', username: '备份用户', avatar: '' })
    expect(r.ok).toBe(true)
    expect(r.loginVerified).toBe(true)
    expect(r.uidResolved).toBe(true)
    expect(r.dedeUserId).toBe('7788')
    expect(setCookies).toHaveBeenCalledTimes(2)
    expect(setCookies.mock.calls[0][0]).toMatchObject({ sessdata: 'SESS', biliJct: 'JCT', dedeUserId: '' })
    expect(setCookies.mock.calls[1][0]).toMatchObject({ sessdata: 'SESS', dedeUserId: '7788' })
    expect(fetchBiliJson).toHaveBeenCalledWith('/x/web-interface/nav')
    expect(JSON.parse(localStorage.getItem('bilimusic_user') || '{}')).toEqual({ username: '备份用户', avatar: 'https://face' })
  })

  it('后端不支持仅凭 SESSDATA 写入时给出明确提示（不是「备份不含账号」）', async () => {
    ;(mockPlatform as Record<string, unknown>).auth = {
      setCookies: vi.fn().mockResolvedValue({ success: false, message: '备份中的登录凭证不完整' }),
    }
    const r = await restoreBackupAccount({ dedeUserId: '', sessdata: 'SESS', biliJct: 'JCT', username: '', avatar: '' })
    expect(r.ok).toBe(false)
    expect(r.message).toContain('未记录账号 UID')
    expect(r.message).toContain('备份包含账号')
    expect(r.message).not.toContain('不含账号')
  })

  it('uid 已知：写入后经 nav 验证登录成功', async () => {
    const setCookies = vi.fn().mockResolvedValue({ success: true })
    const fetchBiliJson = vi.fn().mockResolvedValue({ isLogin: true, mid: 12345, uname: '小明', face: 'F' })
    ;(mockPlatform as Record<string, unknown>).auth = { setCookies }
    ;(mockPlatform as Record<string, unknown>).biliRequest = { fetchBiliJson }
    const r = await restoreBackupAccount({ dedeUserId: '12345', sessdata: 'sd', biliJct: 'jct', username: '小明', avatar: '' })
    expect(r).toMatchObject({ ok: true, loginVerified: true, uname: '小明', face: 'F', dedeUserId: '12345' })
    expect(r.uidResolved).toBeUndefined()
    expect(setCookies).toHaveBeenCalledTimes(1)
  })

  it('平台代理通道不可用时回退 getNavInfo 渲染层通道', async () => {
    ;(mockPlatform as Record<string, unknown>).auth = { setCookies: vi.fn().mockResolvedValue({ success: true }) }
    mockGetNavInfo.mockResolvedValue({ isLogin: true, mid: 9, uname: '回退用户', face: 'F2' })
    const r = await restoreBackupAccount({ dedeUserId: '9', sessdata: 'sd', biliJct: 'jct', username: '', avatar: '' })
    expect(r).toMatchObject({ ok: true, loginVerified: true, uname: '回退用户' })
    expect(mockGetNavInfo).toHaveBeenCalledTimes(1)
  })

  it('nav 请求全部失败时仍返回已写入凭证但未验证的提示', async () => {
    ;(mockPlatform as Record<string, unknown>).auth = { setCookies: vi.fn().mockResolvedValue({ success: true }) }
    ;(mockPlatform as Record<string, unknown>).biliRequest = { fetchBiliJson: vi.fn().mockRejectedValue(new Error('net')) }
    mockGetNavInfo.mockRejectedValue(new Error('net'))
    const r = await restoreBackupAccount({ dedeUserId: '9', sessdata: 'sd', biliJct: 'jct', username: '', avatar: '' })
    expect(r.ok).toBe(true)
    expect(r.loginVerified).toBe(false)
    expect(r.message).toContain('验证登录态')
  })
})

describe('BackupModal：三态账号界面不再误报', () => {
  const modal = read('src/components/BackupModal.tsx')

  it('移除旧文案「账号一致或备份不含账号」', () => {
    expect(modal).not.toContain('账号一致或备份不含账号')
  })

  it('三态齐全：不含账号 / 账号一致 / 不同或 UID 未知（允许切换到备份账号）', () => {
    expect(modal).toContain("state === 'none'")
    expect(modal).toContain("state === 'same'")
    expect(modal).toContain("state === 'uid-unknown'")
    expect(modal).toContain('备份包含 B 站账号')
    expect(modal).toContain('切换到备份账号')
    expect(modal).toContain('extractBackupAccount(payload)')
  })
})
