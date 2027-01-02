// v1.5.3：Electron biliApi 与 Rust 语义对齐（setCookies 只要求 sessdata；parseBiliResponse / fetchBiliJson）
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const biliApi = readFileSync('electron/biliApi.ts', 'utf8').replace(/\r\n/g, '\n')
const preload = readFileSync('electron/preload.cjs', 'utf8').replace(/\r\n/g, '\n')

function sliceFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`)
  expect(start).toBeGreaterThanOrEqual(0)
  const rest = source.slice(start + 1)
  const end = rest.search(/\n(?:async )?function /)
  return end === -1 ? source.slice(start) : source.slice(start, start + 1 + end)
}

describe('v1.5.3：parseBiliResponse 与 Rust bili_fetch_json 语义对齐', () => {
  const body = sliceFunction(biliApi, 'parseBiliResponse')

  it('HTTP 状态 / content-type / 非 JSON 的报错文案与 Rust 一致', () => {
    expect(body).toContain('B站接口返回异常（HTTP ${resp.status}），可能触发风控或登录失效，请重新登录后重试')
    expect(body).toContain('B站接口返回非 JSON 数据，可能触发风控或登录失效，请重新登录后重试')
    expect(body).toContain("ct.includes('application/json')")
    expect(body).toContain("ct.includes('text/json')")
  })

  it('code 缺失/非整数按 -1 处理，code != 0 抛「B站接口错误（code）：message」', () => {
    expect(body).toContain('Number.isInteger(body.code) ? (body.code as number) : -1')
    expect(body).toContain("typeof body.message === 'string' ? body.message : '未知错误'")
    expect(body).toContain('B站接口错误（${code}）：${message}')
  })

  it('成功时返回 data；缺 data 返回 null（与 Rust Value::Null 一致）', () => {
    expect(body).toContain('body.data === undefined ? null : body.data')
  })
})

describe('v1.5.3：bili:setCookies 只要求 sessdata 非空（对齐 Rust merge_cookie_payload）', () => {
  const start = biliApi.indexOf("ipcMain.handle('bili:setCookies'")
  const end = biliApi.indexOf("ipcMain.handle('bili:dealFavorite'", start)
  const block = biliApi.slice(start, end)

  it('sessdata 为空时保留失败返回', () => {
    expect(block).toContain('const sessdata = field(payload?.sessdata)')
    expect(block).toContain('if (!sessdata)')
    expect(block).toContain("return { success: false, message: '备份中的登录凭证不完整' }")
  })

  it('不再要求 dedeUserId；空字段跳过不写', () => {
    expect(block).not.toContain('!payload?.dedeUserId')
    expect(block).not.toContain('!payload?.sessdata')
    expect(block).toContain('if (!value) continue')
    expect(block).toContain("const field = (v: unknown) => (typeof v === 'string' ? v.trim() : '')")
    expect(block).toContain("['SESSDATA', sessdata]")
    expect(block).toContain("['bili_jct', field(payload?.biliJct)]")
    expect(block).toContain("['DedeUserID', field(payload?.dedeUserId)]")
    expect(block).toContain("['DedeUserID__ckMd5', field(payload?.dedeCkMd5)]")
  })

  it('写入 defaultSession 并返回 success', () => {
    expect(block).toContain('session.defaultSession.cookies.set')
    expect(block).toContain('return { success: true }')
  })
})

describe('v1.5.3：bili:fetchBiliJson 带 defaultSession Cookie 且语义对齐 Rust', () => {
  const start = biliApi.indexOf("ipcMain.handle('bili:fetchBiliJson'")
  const end = biliApi.indexOf("ipcMain.handle('bili:openLoginWindow'", start)
  const block = biliApi.slice(start, end)

  it('net.fetch 显式 credentials: include（实测默认也带 defaultSession Cookie）', () => {
    expect(block).toContain("credentials: 'include'")
    expect(block).toContain('net.fetch(url.toString()')
  })

  it('参数 null/undefined 跳过；带 Referer / UA；走 parseBiliResponse 返回 data', () => {
    expect(block).toContain('if (v === null || v === undefined) return')
    expect(block).toContain("Referer: 'https://www.bilibili.com'")
    expect(block).toContain("'User-Agent': BILI_UA")
    expect(block).toContain('return await parseBiliResponse(resp)')
  })

  it('preload 暴露 fetchBiliJson / setCookies 通道', () => {
    expect(preload).toContain('fetchBiliJson: (path, params) =>')
    expect(preload).toContain("ipcRenderer.invoke('bili:fetchBiliJson', path, params)")
    expect(preload).toContain('setCookies: (payload) =>')
    expect(preload).toContain("ipcRenderer.invoke('bili:setCookies', payload)")
  })
})
