// v1.5.1 安全回归：Tauri 本地 HTTP 代理的鉴权 / CORS / Cookie 加固
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const proxy = readFileSync('src-tauri/src/proxy.rs', 'utf8').replace(/\r\n/g, '\n')
const state = readFileSync('src-tauri/src/state.rs', 'utf8').replace(/\r\n/g, '\n')
const commands = readFileSync('src-tauri/src/commands.rs', 'utf8').replace(/\r\n/g, '\n')
const mini = readFileSync('src-tauri/src/mini.rs', 'utf8').replace(/\r\n/g, '\n')
const tray = readFileSync('src-tauri/src/tray_popup.rs', 'utf8').replace(/\r\n/g, '\n')

describe('v1.5.1：本地代理 token 鉴权', () => {
  it('进程启动时生成随机 token 并存入 Core', () => {
    expect(state).toContain('pub proxy_token: Arc<String>')
    expect(state).toContain('Uuid::new_v4()')
  })

  it('proxy_url / proxy_page_url 统一拼接 token', () => {
    expect(state).toContain('pub fn proxy_url')
    expect(state).toContain('pub fn proxy_page_url')
    expect(state).toContain('&t={}')
    expect(state).toContain('?t={}')
  })

  it('/proxy 必须校验 token，不匹配返回 403', () => {
    expect(proxy).toContain('fn token_ok')
    expect(proxy).toContain('fn constant_time_eq')
    expect(proxy).toContain('if !token_ok(&core, &q, &headers)')
    expect(proxy).toContain('StatusCode::FORBIDDEN')
  })

  it('/mini 与 /tray 同样需要 token 与 Host 校验', () => {
    expect(proxy).toMatch(/async fn mini_page[\s\S]*?token_ok\(&core, &q, &headers\)/)
    expect(proxy).toMatch(/async fn tray_page[\s\S]*?token_ok\(&core, &q, &headers\)/)
    expect(mini).toContain('proxy_page_url("/mini")')
    expect(tray).toContain('proxy_page_url("/tray")')
  })
})

describe('v1.5.1：本地代理 CORS 收紧', () => {
  it('不再回 Access-Control-Allow-Origin: *，只回显应用自身 origin', () => {
    expect(proxy).not.toContain('Access-Control-Allow-Origin", "*"')
    expect(proxy).not.toContain('Access-Control-Allow-Origin: *')
    expect(proxy).not.toContain('Access-Control-Allow-Headers", "*"')
    expect(proxy).toContain('tauri://localhost')
    expect(proxy).toContain('http://tauri.localhost')
    expect(proxy).toContain('fn is_allowed_origin')
    expect(proxy).toContain('fn allowed_origin')
  })

  it('preflight 只对自身 origin 回 204，其它 origin 403', () => {
    expect(proxy).toMatch(/async fn preflight[\s\S]*?forbidden\("origin not allowed"\)/)
  })

  it('Host 必须为 127.0.0.1:<port> / localhost:<port>', () => {
    expect(proxy).toContain('fn host_ok')
    expect(proxy).toContain('127.0.0.1:{}')
  })
})

describe('v1.5.1：代理不再外泄登录 Cookie / 不再代理 B 站 API 域', () => {
  it('不注入 Cookie，白名单不含 .bilibili.com', () => {
    expect(proxy).not.toContain('cookie_header')
    expect(proxy).not.toContain('.header("Cookie"')
    expect(proxy).not.toMatch(/\.bilibili\.com/)
    expect(proxy).toContain('const SUFFIXES: [&str; 6]')
  })

  it('所有代理 URL 拼接都带 token', () => {
    expect(commands).toContain('core.proxy_url(&s)')
    expect(commands).not.toContain('/proxy?u={}')
    expect(commands).toContain('unwrap_proxy_url')
  })

  it('unwrap_proxy_url 按 URL 参数解析 u，兼容带 token 的新格式', () => {
    expect(commands).toMatch(/fn unwrap_proxy_url[\s\S]*?query_pairs\(\)/)
  })
})
