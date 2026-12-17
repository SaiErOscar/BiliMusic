#!/usr/bin/env node
/**
 * BiliMusic MCP stdio 代理（v1.4.20）。
 *
 * 用法（由各 Agent 的 MCP 配置拉起）：
 *   ELECTRON_RUN_AS_NODE=1 BiliMusic.exe <此脚本路径>
 *
 * 作用：把 stdin 的 JSON-RPC 行转发给正在运行的 BiliMusic 应用内 MCP 服务
 * （127.0.0.1 上的 http://127.0.0.1:<port>/mcp）。端口与一次性 token 由应用写入
 * 发现文件（BILIMUSIC_MCP_ENDPOINT 指定；缺省按平台推断 userData 路径）。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const http = require('http')

function candidatePaths() {
  if (process.env.BILIMUSIC_MCP_ENDPOINT) return [process.env.BILIMUSIC_MCP_ENDPOINT]
  const home = process.env.HOME || process.env.USERPROFILE || ''
  let base
  if (process.platform === 'win32') base = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
  else if (process.platform === 'darwin') base = path.join(home, 'Library', 'Application Support')
  else base = process.env.XDG_CONFIG_HOME || path.join(home, '.config')
  // 打包环境 productName=BiliMusic，开发环境 app name=bilimusic，两个都试
  return [path.join(base, 'BiliMusic', 'mcp-endpoint.json'), path.join(base, 'bilimusic', 'mcp-endpoint.json')]
}

function readEndpoint() {
  for (const p of candidatePaths()) {
    try {
      const raw = fs.readFileSync(p, 'utf8')
      const data = JSON.parse(raw)
      if (data && typeof data.port === 'number' && typeof data.token === 'string') return data
    } catch { /* try next */ }
  }
  return null
}

function writeError(id, message) {
  const msg = { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code: -32000, message } }
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function forward(payload, endpoint) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(payload, 'utf8')
    const req = http.request({
      host: '127.0.0.1',
      port: endpoint.port,
      path: '/mcp',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        Authorization: 'Bearer ' + endpoint.token,
      },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode || 0, text }))
    })
    req.setTimeout(125000, () => { req.destroy(new Error('BiliMusic 响应超时')) })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) handleLine(line)
  }
})

async function handleLine(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    writeError(null, 'invalid JSON-RPC line')
    return
  }
  // JSON-RPC 批次（数组）也可能全是通知，但数组本身没有 id——不能当成单条通知丢掉响应
  const isNotification = !Array.isArray(msg) && msg && msg.id === undefined
  const endpoint = readEndpoint()
  if (!endpoint) {
    if (!isNotification) writeError(msg && msg.id, 'BiliMusic 未运行，或尚未在「设置 → MCP 接入」打开开关')
    return
  }
  try {
    const res = await forward(line, endpoint)
    if (isNotification) return
    // 202 = 纯通知（或全通知批次），没有任何响应可回
    if (res.status === 202) return
    if (res.status !== 200) {
      // 服务端返回错误体（如 401 token 过期）
      let detail = res.text
      try { detail = JSON.parse(res.text).error || res.text } catch { /* keep raw */ }
      if (Array.isArray(msg)) {
        for (const m of msg) if (m && m.id !== undefined) writeError(m.id, 'BiliMusic MCP 返回 ' + res.status + ': ' + detail)
      } else if (!isNotification) {
        writeError(msg && msg.id, 'BiliMusic MCP 返回 ' + res.status + ': ' + detail)
      }
      return
    }
    if (res.text) process.stdout.write(res.text.replace(/\r?\n/g, '') + '\n')
  } catch (err) {
    if (!isNotification) writeError(msg && msg.id, '连接 BiliMusic 失败：' + (err && err.message ? err.message : String(err)))
  }
}
