// v1.5.3：Rust 版左下角「未登录」根因修复
// 1) biliFetch 优先走 platform.biliRequest.fetchBiliJson（桌面端带 Cookie 的代理通道）
// 2) AuthContext.checkLogin 在 nav 失败时不再把已登录误判为未登录
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const mockPlatform = vi.hoisted(() => ({} as Record<string, unknown>))
const mockHttpRequest = vi.hoisted(() => vi.fn())
vi.mock('@/platform', () => ({ platform: mockPlatform, isNativeApp: () => false }))
vi.mock('@/services/http', () => ({
  httpRequest: mockHttpRequest,
  setBilibiliAuthCookies: vi.fn(),
  getNativeCookie: vi.fn(),
}))
const mockGetLoginStatus = vi.hoisted(() => vi.fn())
const mockGetUserInfo = vi.hoisted(() => vi.fn())
const mockApiLogout = vi.hoisted(() => vi.fn())
vi.mock('@/services/api', () => ({
  getLoginStatus: mockGetLoginStatus,
  getUserInfo: mockGetUserInfo,
  logout: mockApiLogout,
}))

import { getNavInfo, getVideoDetail } from '../src/services/bilibiliApi'
import { AuthProvider, useAuth } from '../src/contexts/AuthContext'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

function resetPlatform() {
  for (const k of Object.keys(mockPlatform)) delete (mockPlatform as Record<string, unknown>)[k]
}

describe('biliFetch 优先走平台代理通道（v1.5.3）', () => {
  beforeEach(() => {
    resetPlatform()
    mockHttpRequest.mockReset()
  })

  it('有 platform.biliRequest.fetchBiliJson 时走代理通道并直接返回 data（不调渲染层 httpRequest）', async () => {
    const fetchBiliJson = vi.fn().mockResolvedValue({ isLogin: true, mid: 123, uname: '阿明', face: 'f' })
    ;(mockPlatform as Record<string, unknown>).biliRequest = { fetchBiliJson }
    const nav = await getNavInfo()
    expect(nav).toMatchObject({ isLogin: true, mid: 123, uname: '阿明' })
    expect(fetchBiliJson).toHaveBeenCalledWith('/x/web-interface/nav', undefined)
    expect(mockHttpRequest).not.toHaveBeenCalled()
  })

  it('params 透传给平台代理通道', async () => {
    const fetchBiliJson = vi.fn().mockResolvedValue({ bvid: 'BV1xx411c7mD', title: 't' })
    ;(mockPlatform as Record<string, unknown>).biliRequest = { fetchBiliJson }
    await getVideoDetail('BV1xx411c7mD')
    expect(fetchBiliJson).toHaveBeenCalledWith('/x/web-interface/view', { bvid: 'BV1xx411c7mD' })
    expect(mockHttpRequest).not.toHaveBeenCalled()
  })

  it('平台代理通道 code!=0 抛错时重新包成 BiliApiError，保留 code 与消息', async () => {
    ;(mockPlatform as Record<string, unknown>).biliRequest = {
      fetchBiliJson: vi.fn().mockRejectedValue(new Error('B站接口错误（-101）：账号未登录')),
    }
    await expect(getNavInfo()).rejects.toMatchObject({ code: -101 })
    await expect(getNavInfo()).rejects.toThrow(/账号未登录/)
  })

  it('非业务错误（HTTP/网络）也包成 BiliApiError 并保留原始信息', async () => {
    ;(mockPlatform as Record<string, unknown>).biliRequest = {
      fetchBiliJson: vi.fn().mockRejectedValue(new Error('B站接口返回异常（HTTP 412），可能触发风控或登录失效')),
    }
    await expect(getNavInfo()).rejects.toMatchObject({ code: -1 })
    await expect(getNavInfo()).rejects.toThrow(/HTTP 412/)
  })

  it('无 platform.biliRequest 时回退渲染层 httpRequest 路径（移动端/Web 兜底）', async () => {
    mockHttpRequest.mockResolvedValue({ code: 0, message: '0', data: { isLogin: true, mid: 5, uname: 'u', face: 'f' } })
    const nav = await getNavInfo()
    expect(nav).toMatchObject({ isLogin: true, mid: 5 })
    expect(mockHttpRequest).toHaveBeenCalledTimes(1)
    const [url, opts] = mockHttpRequest.mock.calls[0]
    expect(url).toBe('https://api.bilibili.com/x/web-interface/nav')
    expect(opts.credentials).toBe('include')
  })

  it('回退路径 code!=0 仍抛 BiliApiError', async () => {
    mockHttpRequest.mockResolvedValue({ code: -101, message: '账号未登录', data: null })
    await expect(getNavInfo()).rejects.toMatchObject({ code: -101 })
  })

  it('源码顺序：biliFetch 先探测 platform.biliRequest 再走 httpRequest', () => {
    const src = read('src/services/bilibiliApi.ts')
    const body = src.slice(src.indexOf('async function biliFetch'), src.indexOf('class BiliApiError'))
    const proxyIdx = body.indexOf('platform.biliRequest?.fetchBiliJson')
    const httpIdx = body.indexOf('await httpRequest<')
    expect(proxyIdx).toBeGreaterThan(-1)
    expect(httpIdx).toBeGreaterThan(proxyIdx)
  })
})

describe('AuthContext.checkLogin：nav 失败不误判未登录（v1.5.3）', () => {
  let container: HTMLDivElement
  let root: Root
  let ctxRef: { current: ReturnType<typeof useAuth> | null }

  function Consumer() {
    ctxRef.current = useAuth()
    const ctx = ctxRef.current
    return createElement('div', null, `${ctx.loading ? 'loading' : 'ready'}:${ctx.isLoggedIn ? 'in' : 'out'}:${ctx.username}`)
  }

  const flush = async () => {
    await act(async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve()
    })
  }

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    localStorage.clear()
    mockGetLoginStatus.mockReset()
    mockGetUserInfo.mockReset()
    mockApiLogout.mockReset()
    ctxRef = { current: null }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('getLoginStatus=true 且 getUserInfo 抛错：保持已登录，沿用缓存昵称且不清缓存', async () => {
    localStorage.setItem('bilimusic_user', JSON.stringify({ username: '缓存阿明', avatar: 'av' }))
    mockGetLoginStatus.mockResolvedValue({ isLoggedIn: true })
    mockGetUserInfo.mockRejectedValue(new Error('B站接口错误（-101）：账号未登录'))
    await act(async () => root.render(createElement(AuthProvider, null, createElement(Consumer))))
    await flush()
    expect(ctxRef.current?.isLoggedIn).toBe(true)
    expect(ctxRef.current?.username).toBe('缓存阿明')
    expect(ctxRef.current?.avatar).toBe('av')
    expect(ctxRef.current?.loading).toBe(false)
    expect(localStorage.getItem('bilimusic_user')).toContain('缓存阿明')
  })

  it('getLoginStatus=true 且 getUserInfo 抛错、无缓存：显示「已登录（未能获取昵称）」', async () => {
    mockGetLoginStatus.mockResolvedValue({ isLoggedIn: true })
    mockGetUserInfo.mockRejectedValue(new Error('net'))
    await act(async () => root.render(createElement(AuthProvider, null, createElement(Consumer))))
    await flush()
    expect(ctxRef.current?.isLoggedIn).toBe(true)
    expect(ctxRef.current?.username).toBe('已登录（未能获取昵称）')
  })

  it('getLoginStatus=true 且 getUserInfo 返回 isLogin=false：同样保持已登录', async () => {
    mockGetLoginStatus.mockResolvedValue({ isLoggedIn: true })
    mockGetUserInfo.mockResolvedValue({ isLogin: false, mid: 0, uname: '', face: '' })
    await act(async () => root.render(createElement(AuthProvider, null, createElement(Consumer))))
    await flush()
    expect(ctxRef.current?.isLoggedIn).toBe(true)
    expect(ctxRef.current?.username).toBe('已登录（未能获取昵称）')
  })

  it('getLoginStatus=true 且 getUserInfo 成功：写入昵称并缓存', async () => {
    mockGetLoginStatus.mockResolvedValue({ isLoggedIn: true })
    mockGetUserInfo.mockResolvedValue({ isLogin: true, mid: 1, uname: '真名', face: 'f' })
    await act(async () => root.render(createElement(AuthProvider, null, createElement(Consumer))))
    await flush()
    expect(ctxRef.current?.isLoggedIn).toBe(true)
    expect(ctxRef.current?.username).toBe('真名')
    expect(JSON.parse(localStorage.getItem('bilimusic_user') || '{}')).toMatchObject({ username: '真名', avatar: 'f' })
  })

  it('getLoginStatus 明确 false：才清缓存并显示未登录', async () => {
    localStorage.setItem('bilimusic_user', JSON.stringify({ username: '旧用户', avatar: 'av' }))
    mockGetLoginStatus.mockResolvedValue({ isLoggedIn: false })
    await act(async () => root.render(createElement(AuthProvider, null, createElement(Consumer))))
    await flush()
    expect(ctxRef.current?.isLoggedIn).toBe(false)
    expect(ctxRef.current?.username).toBe('未登录')
    expect(localStorage.getItem('bilimusic_user')).toBeNull()
  })

  it('getLoginStatus 本身抛错：不清缓存、保留缓存昵称', async () => {
    localStorage.setItem('bilimusic_user', JSON.stringify({ username: '缓存用户', avatar: '' }))
    mockGetLoginStatus.mockRejectedValue(new Error('net'))
    await act(async () => root.render(createElement(AuthProvider, null, createElement(Consumer))))
    await flush()
    expect(localStorage.getItem('bilimusic_user')).toContain('缓存用户')
    expect(ctxRef.current?.loading).toBe(false)
    expect(ctxRef.current?.username).toBe('缓存用户')
  })

  it('源码断言：checkLogin 不再因 getUserInfo 失败直接 setIsLoggedIn(false)', () => {
    const src = read('src/contexts/AuthContext.tsx')
    const body = src.slice(src.indexOf('const checkLogin = useCallback'), src.indexOf('const logout = useCallback'))
    expect(body).toContain('已登录（未能获取昵称）')
    expect(body).toContain('status.isLoggedIn')
    expect(body.slice(body.indexOf('setIsLoggedIn(true)'))).not.toContain('setIsLoggedIn(false)')
  })
})
