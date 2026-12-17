/**
 * v1.4.20 外部 Agent 接入：MCP 服务端（仅本机回环）。
 *
 * 结构：
 * - 主进程起一个 127.0.0.1 的 HTTP 服务，POST /mcp 接收 JSON-RPC（MCP 协议）。
 * - 每次启动生成一次性 token，写入 userData/mcp-endpoint.json；
 *   随包的 stdio 代理脚本（mcp/bilimusic-mcp.cjs）读取该文件，把 stdio 行转发到这里。
 * - 工具清单与执行都在渲染层：渲染层通过 mcp:publish-tools 发布工具，通过
 *   mcp:invoke 接收调用、执行 assistantExecutor 后 mcp:respond 返回。
 * - 设置开关由渲染层调 mcp:configure 控制；关闭时立即关掉服务并删除发现文件。
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import http from 'http'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

export interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpResult {
  ok: boolean
  message: string
  needsConfirm?: boolean
  error?: string
}

interface PendingCall {
  resolve: (value: McpResult) => void
  timer: NodeJS.Timeout
}

const DEFAULT_PORT = 39871
const CALL_TIMEOUT_MS = 120000

let server: http.Server | null = null
let boundPort = 0
let token = ''
let tools: McpToolDef[] = []
const pending = new Map<string, PendingCall>()
let getWindow: () => BrowserWindow | null = () => null
let lastError = ''
let starting: Promise<McpStatus> | null = null
/** 启动代际：stop 时自增，让正在 await listen 的旧启动作废并关闭自己的 server */
let startGen = 0

export interface McpStatus {
  running: boolean
  port: number
  toolCount: number
  endpointFile: string
  error?: string
}

function endpointFile(): string {
  return path.join(app.getPath('userData'), 'mcp-endpoint.json')
}

function status(): McpStatus {
  return {
    running: !!server,
    port: server ? boundPort : 0,
    toolCount: tools.length,
    endpointFile: endpointFile(),
    error: lastError || undefined,
  }
}

function writeEndpoint() {
  try {
    const file = endpointFile()
    fs.writeFileSync(file, JSON.stringify({
      port: boundPort,
      token,
      app: 'BiliMusic',
      version: app.getVersion(),
      updatedAt: Date.now(),
    }, null, 2), { encoding: 'utf8', mode: 0o600 })
    // 已存在的文件 mode 参数不生效，再显式收紧（Unix）
    try { fs.chmodSync(file, 0o600) } catch { /* Windows 上忽略 */ }
  } catch (err) {
    lastError = '写入发现文件失败：' + (err instanceof Error ? err.message : String(err))
  }
}

/** 删除发现文件。带 expectToken 时先确认文件仍属于本次实例，避免误删另一实例写入的端点。 */
function removeEndpoint(expectToken?: string) {
  const file = endpointFile()
  try {
    if (expectToken) {
      const cur = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: string }
      if (cur && typeof cur.token === 'string' && cur.token !== expectToken) return
    }
  } catch {
    // 读不到（不存在或损坏）就直接尝试删
  }
  try { fs.unlinkSync(file) } catch { /* already gone */ }
}

function sendJson(res: http.ServerResponse, code: number, body: unknown) {
  const text = JSON.stringify(body)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

async function callRendererTool(name: string, args: Record<string, unknown>): Promise<McpResult> {
  const win = getWindow()
  if (!win || win.isDestroyed()) {
    return { ok: false, message: 'BiliMusic 窗口未就绪', error: 'window-not-ready' }
  }
  const id = crypto.randomUUID()
  return new Promise<McpResult>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ ok: false, message: '执行超时', error: 'timeout' })
    }, CALL_TIMEOUT_MS)
    pending.set(id, { resolve, timer })
    try {
      win.webContents.send('mcp:invoke', { id, tool: name, args: args ?? {} })
    } catch (err) {
      clearTimeout(timer)
      pending.delete(id)
      resolve({ ok: false, message: '发送到窗口失败：' + (err instanceof Error ? err.message : String(err)), error: 'send-failed' })
    }
  })
}

type RpcMessage = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

async function handleRpc(msg: RpcMessage): Promise<unknown | null> {
  const id = msg.id
  const method = msg.method || ''
  const params = msg.params || {}
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  const err = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

  if (method.startsWith('notifications/')) return null

  if (method === 'initialize') {
    return ok({
      protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'bilimusic', title: 'BiliMusic', version: app.getVersion() },
    })
  }
  if (method === 'ping') return ok({})
  if (method === 'tools/list') return ok({ tools })
  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : ''
    const args = (params.arguments && typeof params.arguments === 'object') ? params.arguments as Record<string, unknown> : {}
    if (!tools.some((t) => t.name === name)) return err(-32602, `未知工具: ${name}`)
    const result = await callRendererTool(name, args)
    return ok({
      content: [{ type: 'text', text: JSON.stringify(result) }],
      isError: !result.ok,
    })
  }
  return err(-32601, `未知方法: ${method}`)
}

function httpHandler(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = (req.url || '').split('?')[0]
  if (req.method === 'GET' && url === '/health') {
    return sendJson(res, 200, { ok: true, name: 'BiliMusic', version: app.getVersion() })
  }
  if (req.method !== 'POST' || url !== '/mcp') {
    return sendJson(res, 404, { error: 'not found' })
  }
  const auth = String(req.headers['authorization'] || '')
  if (!token || auth !== `Bearer ${token}`) {
    return sendJson(res, 401, { error: 'unauthorized' })
  }
  const MAX_BODY = 2 * 1024 * 1024
  let body = ''
  let tooBig = false
  req.setEncoding('utf8')
  req.on('data', (chunk: string) => {
    if (tooBig) return
    if (body.length + chunk.length > MAX_BODY) { tooBig = true; return }
    body += chunk
  })
  req.on('end', async () => {
    if (tooBig) return sendJson(res, 413, { error: 'payload too large' })
    try {
      const parsed = JSON.parse(body)
      if (Array.isArray(parsed)) {
        const out: unknown[] = []
        for (const item of parsed) {
          const r = await handleRpc(item as RpcMessage)
          if (r !== null) out.push(r)
        }
        // 全是通知的批次没有任何可回的内容
        if (out.length === 0) { res.writeHead(202); res.end(); return }
        return sendJson(res, 200, out)
      }
      const r = await handleRpc(parsed as RpcMessage)
      if (r === null) { res.writeHead(202); res.end(); return }
      return sendJson(res, 200, r)
    } catch (err) {
      return sendJson(res, 400, { error: 'bad request: ' + (err instanceof Error ? err.message : String(err)) })
    }
  })
}

function listen(srv: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => { srv.removeListener('listening', onListening); reject(err) }
    const onListening = () => {
      srv.removeListener('error', onError)
      const addr = srv.address()
      resolve(typeof addr === 'object' && addr ? addr.port : port)
    }
    srv.once('error', onError)
    srv.once('listening', onListening)
    srv.listen(port, '127.0.0.1')
  })
}

async function startServer(): Promise<McpStatus> {
  if (server) return status()
  // 渲染层「设置页直接 configure」与「useMcpBridge 的 effect」会几乎同时调用，去重防止起两个监听器
  if (starting) return starting
  const gen = ++startGen
  const myToken = crypto.randomBytes(24).toString('hex')
  const srv = http.createServer(httpHandler)
  const p = (async (): Promise<McpStatus> => {
    lastError = ''
    try {
      let myPort: number
      try {
        myPort = await listen(srv, DEFAULT_PORT)
      } catch {
        myPort = await listen(srv, 0)
      }
      // await 期间若已被 stop（或又来了新的 start），本次启动作废：关掉自己的 server，不碰共享状态
      if (gen !== startGen) {
        try { srv.close() } catch { /* ignore */ }
        return status()
      }
      boundPort = myPort
      token = myToken
      server = srv
      writeEndpoint()
    } catch (err) {
      lastError = '启动 MCP 服务失败：' + (err instanceof Error ? err.message : String(err))
      try { srv.close() } catch { /* ignore */ }
    }
    return status()
  })()
  starting = p
  try {
    return await p
  } finally {
    if (starting === p) starting = null
  }
}

function stopServer() {
  // 作废任何仍在 await listen 的启动，并允许紧接着的再次开启立即生效
  startGen++
  starting = null
  // 先让所有在途调用拿到明确的失败结果，避免 HTTP 响应永久挂起、server.close 卡住
  for (const [, p] of pending) {
    clearTimeout(p.timer)
    p.resolve({ ok: false, message: 'MCP 服务已关闭', error: 'stopped' })
  }
  pending.clear()
  const oldToken = token
  if (server) {
    try { (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.() } catch { /* ignore */ }
    try { server.close() } catch { /* ignore */ }
    server = null
  }
  boundPort = 0
  token = ''
  // 只有确实持有过 token 时才按 token 匹配删除，避免"本实例没开 MCP"时误删另一实例写入的发现文件
  if (oldToken) removeEndpoint(oldToken)
  return status()
}

/** 与 UI 的「复制接入提示词 / 复制手动配置」共用同一份生成逻辑 */
export function buildMcpClientConfig(): { configJson: string; config: Record<string, unknown>; prompt: string; command: string; args: string[]; endpoint: string } {
  const script = app.isPackaged
    ? path.join(process.resourcesPath, 'mcp', 'bilimusic-mcp.cjs')
    : path.join(app.getAppPath(), 'mcp', 'bilimusic-mcp.cjs')
  const endpoint = endpointFile()
  const command = process.execPath
  const args = [script]
  const config = {
    mcpServers: {
      bilimusic: {
        command,
        args,
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          BILIMUSIC_MCP_ENDPOINT: endpoint,
        },
      },
    },
  }
  const configJson = JSON.stringify(config, null, 2)
  const prompt = [
    '请把下面这个 MCP 服务器（名称 bilimusic）接入当前工具，接入后你可以调用 BiliMusic 音乐播放器的工具。',
    '',
    'MCP 配置（stdio）：',
    configJson,
    '',
    '接入后请先调用 tools/list 查看可用工具；需要软件使用说明时再按需调用 wiki.list / wiki.read。',
    '注意：BiliMusic 必须正在运行，且在「设置 → MCP 接入」中已打开开关。',
  ].join('\n')
  return { configJson, config, prompt, command, args, endpoint }
}

export function registerMcpHandlers(opts: { getWindow: () => BrowserWindow | null }): void {
  getWindow = opts.getWindow

  ipcMain.handle('mcp:status', () => status())
  ipcMain.handle('mcp:configure', async (_e, enabled: boolean) => (enabled ? startServer() : stopServer()))
  ipcMain.handle('mcp:publish-tools', (_e, list: McpToolDef[]) => {
    tools = Array.isArray(list) ? list : []
    return { ok: true, count: tools.length }
  })
  ipcMain.handle('mcp:get-config', () => buildMcpClientConfig())
  ipcMain.on('mcp:respond', (_e, payload: McpResult & { id?: string }) => {
    if (!payload || typeof payload.id !== 'string') return
    const p = pending.get(payload.id)
    if (!p) return
    clearTimeout(p.timer)
    pending.delete(payload.id)
    p.resolve({ ok: !!payload.ok, message: String(payload.message || ''), needsConfirm: payload.needsConfirm, error: payload.error })
  })
}

export function stopMcpServer(): void {
  stopServer()
}
