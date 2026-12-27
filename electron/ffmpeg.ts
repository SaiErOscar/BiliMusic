/**
 * Electron 主进程 ffmpeg 管理器（按需下载版 / 内置版统一入口）
 *
 * 背景：Electron 安装包此前把 ffmpeg-static（约 77MB）整个打进包内。自 v1.4.22 起
 * 每个平台产出两个变体：
 *   - bundled：内置 ffmpeg-static（与历史版本一致，默认）
 *   - ondemand：不打包 ffmpeg-static，用户在「设置 → 关于 → ffmpeg 管理」按需下载，
 *     或检测系统 PATH 中已安装的 ffmpeg
 *
 * 变体判定：环境变量 BILIMUSIC_FFMPEG_MODE（'ondemand' | 'bundled'）优先；
 * 未设置时以「内置 ffmpeg 是否存在」为准（内置缺失即视为按需版）。
 *
 * 解析顺序（managed 模式）：已下载文件 → 已保存的 PATH 路径 → 无（未就绪）。
 * 本模块绝不自动下载：未就绪时 ensureFfmpeg() 抛出带操作指引的错误。
 *
 * 注意：模块顶层不做任何需要 app ready 的副作用（路径与状态全部懒计算），
 * 这样测试与主进程启动早期 import 都不会因为 app 未就绪而失败。
 */
import { app, BrowserWindow, ipcMain, net } from 'electron'
import path from 'path'
import fs from 'fs'
import fsp from 'fs/promises'
import zlib from 'zlib'
import crypto from 'crypto'
import { execFile } from 'child_process'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import { Readable, Transform } from 'stream'
import type { TransformCallback } from 'stream'
import { pipeline } from 'stream/promises'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

export type FfmpegSource = 'bundled' | 'downloaded' | 'path' | null
export type FfmpegPhase = 'downloading' | 'verifying' | 'done' | 'error'

export interface FfmpegProgress {
  received: number
  total: number
  percent: number
  phase: FfmpegPhase
  message?: string
}

export interface FfmpegStatus {
  managed: boolean
  ready: boolean
  source: FfmpegSource
  path: string | null
  version: string | null
  downloading: boolean
  received: number
  total: number
  percent: number
  error: string | null
}

export interface FfmpegDetectResult {
  path: string
  version: string
}

export interface FfmpegActionResult {
  ok: boolean
  message?: string
  path?: string
  version?: string
  status?: FfmpegStatus
}

/** 上游 release tag（eugeneware/ffmpeg-static 的静态构建） */
export const FFMPEG_RELEASE_TAG = 'b6.1.1'
export const FFMPEG_DOWNLOAD_BASE = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE_TAG}`
export const FFMPEG_DOWNLOAD_UA = 'BiliMusic-ffmpeg-manager'

/** 未就绪时的统一指引文案（渲染层 toast / 弹窗直接展示） */
export const FFMPEG_NOT_READY_MESSAGE =
  '未安装 ffmpeg，请前往「设置 → 关于 → ffmpeg 管理」下载，或检测系统 PATH 中的 ffmpeg'

/**
 * 各平台解压后二进制的 SHA-256 白名单（来自 release asset digest）。
 * 下载流程先写临时文件、校验通过后才原子 rename 为正式文件；不匹配一律拒绝启用。
 */
export const FFMPEG_SHA256: Record<string, string> = {
  'win32-x64': '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00',
  'linux-x64': 'e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99',
  'linux-arm64': '6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce',
  'linux-arm': '0afba4a11110e6e402053e0fc14c33a7eb207d7a588688ae87dba471a0f06c71',
  'linux-ia32': 'c6472eb993612db72ca50893a34137ba11173e60a1a4c028d4660a3f755d2490',
  'darwin-x64': 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894',
  'darwin-arm64': 'a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584',
}

// ===== 路径 =====

/** 下载目录：userData/ffmpeg（懒计算，不在模块顶层访问 app） */
function ffmpegDir(): string {
  return path.join(app.getPath('userData'), 'ffmpeg')
}

/** 下载后的正式二进制名（Windows 带 .exe） */
export function ffmpegBinaryName(platform: string = process.platform): string {
  return platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
}

function downloadedFfmpegPath(): string {
  return path.join(ffmpegDir(), ffmpegBinaryName())
}

function downloadingTempPath(): string {
  return path.join(ffmpegDir(), 'ffmpeg.downloading')
}

function statePath(): string {
  return path.join(ffmpegDir(), 'state.json')
}

// ===== 内置解析（原 biliApi / mvExport 的 resolveFfmpegPath 逻辑） =====

/**
 * 解析内置 ffmpeg-static 二进制路径；不存在返回 null。
 * 打包后二进制位于 app.asar.unpacked（asarUnpack 配置），require 返回的路径还在 asar 内
 * （虚拟路径，spawn ENOENT），必须改写为 .unpacked 实体路径。
 */
export function resolveBundledFfmpegPath(): string | null {
  // 策略 1：通过 createRequire 解析 ffmpeg-static
  try {
    const rawPath = require('ffmpeg-static') as string | null
    if (rawPath) {
      const fixedPath = rawPath.includes('app.asar')
        ? rawPath.replace('app.asar', 'app.asar.unpacked')
        : rawPath
      if (fs.existsSync(fixedPath)) return fixedPath
      console.warn('[ffmpeg] ffmpeg-static path not exists:', fixedPath)
    }
  } catch (e) {
    // 按需版未打包 ffmpeg-static：require 失败是预期分支
    console.warn('[ffmpeg] ffmpeg-static require failed:', e instanceof Error ? e.message : String(e))
  }
  // 策略 2：直接检查常见路径（asar.unpacked 优先；二进制名按平台区分）
  const exeName = ffmpegBinaryName()
  const candidates = [
    path.join(process.resourcesPath || '', `app.asar.unpacked/node_modules/ffmpeg-static/${exeName}`),
    path.join(__dirname, `../node_modules/ffmpeg-static/${exeName}`),
    path.join(__dirname, `../../node_modules/ffmpeg-static/${exeName}`),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

/** 环境变量指定的变体；非法/未设置返回 null */
function modeFromEnv(): 'ondemand' | 'bundled' | null {
  const raw = (process.env.BILIMUSIC_FFMPEG_MODE || '').trim().toLowerCase()
  if (raw === 'ondemand') return 'ondemand'
  if (raw === 'bundled') return 'bundled'
  return null
}

/**
 * 当前是否处于「按需管理」模式：
 * BILIMUSIC_FFMPEG_MODE 优先；未设置时 = 内置 ffmpeg 不存在。
 */
export function isFfmpegManaged(): boolean {
  const mode = modeFromEnv()
  if (mode === 'ondemand') return true
  if (mode === 'bundled') return false
  return resolveBundledFfmpegPath() === null
}

// ===== 运行期状态 =====

interface PersistedState {
  source: 'path'
  path: string
}

let lastError: string | null = null
let downloading = false
let received = 0
let total = 0
let percent = 0
let downloadPromise: Promise<FfmpegStatus> | null = null
let activeAbort: AbortController | null = null

/** 版本探测缓存：同一路径且 mtime 未变时不重复 spawn */
const versionCache = new Map<string, { mtimeMs: number; version: string | null }>()

function readPersistedState(): PersistedState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(), 'utf8')) as Partial<PersistedState>
    if (raw && raw.source === 'path' && typeof raw.path === 'string' && raw.path) {
      return { source: 'path', path: raw.path }
    }
  } catch {
    // 文件不存在 / 损坏：视为没有保存过 PATH 结果
  }
  return null
}

function writePersistedState(state: PersistedState): void {
  fs.mkdirSync(ffmpegDir(), { recursive: true })
  fs.writeFileSync(statePath(), JSON.stringify(state, null, 2), 'utf8')
}

function safeMtimeMs(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs
  } catch {
    return 0
  }
}

/** 执行 `ffmpeg -version`，解析版本号；不可运行返回 null */
function execFfmpegVersion(binPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      binPath,
      ['-version'],
      { timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (_err, stdout, stderr) => {
        const text = `${stdout ?? ''}\n${stderr ?? ''}`
        const m = /ffmpeg version\s+(\S+)/i.exec(text)
        if (!m) {
          resolve(null)
          return
        }
        resolve(m[1].replace(/[,;]$/, ''))
      },
    )
  })
}

async function probeVersion(binPath: string): Promise<string | null> {
  const mtimeMs = safeMtimeMs(binPath)
  if (!mtimeMs) return null
  const cached = versionCache.get(binPath)
  if (cached && cached.mtimeMs === mtimeMs) return cached.version
  const version = await execFfmpegVersion(binPath)
  versionCache.set(binPath, { mtimeMs, version })
  return version
}

/** managed 模式下的就绪路径（下载优先，其次已保存的 PATH 路径） */
function resolveReadyPath(): { path: string; source: 'downloaded' | 'path' } | null {
  const downloaded = downloadedFfmpegPath()
  if (fs.existsSync(downloaded)) return { path: downloaded, source: 'downloaded' }
  const saved = readPersistedState()
  if (saved && fs.existsSync(saved.path)) return { path: saved.path, source: 'path' }
  return null
}

/**
 * 解析可用的 ffmpeg 路径：
 * - 非 managed（内置版）：返回内置路径；内置不存在时退回 'ffmpeg'（保持旧行为，交给系统 PATH）
 * - managed（按需版）：就绪返回路径；未就绪抛出带操作指引的错误（绝不自动下载）
 */
export async function ensureFfmpeg(): Promise<string> {
  if (!isFfmpegManaged()) {
    return resolveBundledFfmpegPath() || 'ffmpeg'
  }
  const ready = resolveReadyPath()
  if (ready) {
    if (ready.source === 'downloaded') return ready.path
    // 已保存的 PATH 路径需验证可运行（结果按 mtime 缓存，不会每次都 spawn）
    if (await probeVersion(ready.path)) return ready.path
  }
  throw new Error(FFMPEG_NOT_READY_MESSAGE)
}

/** 查询当前 ffmpeg 状态（供设置页弹窗与诊断用） */
export async function getFfmpegStatus(): Promise<FfmpegStatus> {
  const managed = isFfmpegManaged()
  if (!managed) {
    const bundled = resolveBundledFfmpegPath()
    const version = bundled ? await probeVersion(bundled) : null
    return {
      managed: false,
      ready: Boolean(bundled),
      source: 'bundled',
      path: bundled || 'ffmpeg',
      version,
      downloading: false,
      received: 0,
      total: 0,
      percent: 0,
      error: null,
    }
  }
  const ready = resolveReadyPath()
  if (ready) {
    const version = await probeVersion(ready.path)
    // 已保存的 PATH 路径必须可运行才算就绪；下载文件以存在为准
    if (ready.source === 'downloaded' || version) {
      return {
        managed: true,
        ready: true,
        source: ready.source,
        path: ready.path,
        version,
        downloading,
        received,
        total,
        percent,
        error: lastError,
      }
    }
  }
  return {
    managed: true,
    ready: false,
    source: null,
    path: null,
    version: null,
    downloading,
    received,
    total,
    percent,
    error: lastError,
  }
}

// ===== 下载 =====

/**
 * 构造下载地址。仅支持 FFMPEG_SHA256 白名单里的 platform/arch 组合；
 * 其他平台给出明确错误（而不是下载一个无法校验的文件）。
 */
export function buildFfmpegDownloadUrl(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  const key = `${platform}-${arch}`
  if (!FFMPEG_SHA256[key]) {
    throw new Error(
      `当前平台（${platform}-${arch}）暂不支持自动下载 ffmpeg，请前往「设置 → 关于 → ffmpeg 管理」检测系统 PATH 中的 ffmpeg`,
    )
  }
  return `${FFMPEG_DOWNLOAD_BASE}/ffmpeg-${platform}-${arch}.gz`
}

function emitProgress(phase: FfmpegPhase, message?: string): void {
  const payload: FfmpegProgress = { received, total, percent, phase }
  if (message) payload.message = message
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('ffmpeg:progress', payload)
    }
  } catch {
    // 无窗口（退出过程 / 测试桩）时静默跳过
  }
}

/**
 * 下载 ffmpeg 并解压到 userData/ffmpeg。
 * 并发调用复用同一个 in-flight Promise；失败会清理临时文件并抛出（状态里保留 error）。
 */
export async function downloadFfmpeg(): Promise<FfmpegStatus> {
  if (!isFfmpegManaged()) {
    throw new Error('当前版本已内置 ffmpeg，无需下载')
  }
  if (downloadPromise) return downloadPromise
  downloadPromise = runDownload().finally(() => {
    downloadPromise = null
  })
  return downloadPromise
}

async function runDownload(): Promise<FfmpegStatus> {
  const platform = process.platform
  const arch = process.arch
  const url = buildFfmpegDownloadUrl(platform, arch)
  const expected = FFMPEG_SHA256[`${platform}-${arch}`]
  const dir = ffmpegDir()
  const tmpPath = downloadingTempPath()
  const finalPath = downloadedFfmpegPath()
  await fsp.mkdir(dir, { recursive: true })
  await fsp.rm(tmpPath, { force: true }).catch(() => {})

  lastError = null
  downloading = true
  received = 0
  total = 0
  percent = 0
  const controller = new AbortController()
  activeAbort = controller
  emitProgress('downloading')

  try {
    const response = await net.fetch(url, {
      headers: { 'User-Agent': FFMPEG_DOWNLOAD_UA },
      redirect: 'follow',
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`下载 ffmpeg 失败：HTTP ${response.status} ${response.statusText}`)
    }
    total = Number(response.headers.get('content-length') || 0)
    const body = response.body
    if (!body) throw new Error('下载 ffmpeg 失败：响应没有数据流')

    const reader = body.getReader()
    let lastEmit = 0
    async function* compressedChunks(): AsyncGenerator<Buffer> {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          received += value.length
          if (total > 0) percent = Math.min(99, Math.round((received / total) * 100))
          const now = Date.now()
          if (now - lastEmit >= 100) {
            lastEmit = now
            emitProgress('downloading')
          }
          yield Buffer.from(value)
        }
      } finally {
        try {
          await reader.cancel()
        } catch {
          // 已结束
        }
      }
    }

    // .gz 流 → gunzip → 同时写临时文件并累计解压后字节的 sha256
    const hash = crypto.createHash('sha256')
    const hasher = new Transform({
      transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
        hash.update(chunk)
        cb(null, chunk)
      },
    })
    const out = fs.createWriteStream(tmpPath)
    await pipeline(Readable.from(compressedChunks()), zlib.createGunzip(), hasher, out)

    percent = 100
    emitProgress('verifying')
    const actual = hash.digest('hex')
    if (actual !== expected) {
      throw new Error(`ffmpeg 校验失败（SHA-256 不匹配）：期望 ${expected}，实际 ${actual}`)
    }
    if (process.platform !== 'win32') await fsp.chmod(tmpPath, 0o755)
    await fsp.rename(tmpPath, finalPath)
    versionCache.delete(finalPath)

    downloading = false
    percent = 100
    lastError = null
    emitProgress('done')
    return await getFfmpegStatus()
  } catch (e) {
    const message = controller.signal.aborted
      ? '下载已取消'
      : e instanceof Error
        ? e.message
        : String(e)
    lastError = message
    downloading = false
    await fsp.rm(tmpPath, { force: true }).catch(() => {})
    emitProgress('error', message)
    throw e instanceof Error && !controller.signal.aborted ? e : new Error(message)
  } finally {
    if (activeAbort === controller) activeAbort = null
  }
}

/** 中止进行中的下载（退出清理用）；临时文件由下载流程的失败分支删除 */
export function killFfmpegDownloads(): void {
  try {
    activeAbort?.abort()
  } catch {
    // 忽略
  }
}

// ===== 系统 PATH 检测 =====

/** 列出 PATH 中的 ffmpeg 候选（where/which + 直接扫描 PATH 目录兜底） */
function findFfmpegOnPath(): Promise<string[]> {
  const exeName = ffmpegBinaryName()
  const found: string[] = []
  const add = (candidate: string) => {
    const cleaned = candidate.trim().replace(/^"+|"+$/g, '')
    if (!cleaned || found.includes(cleaned)) return
    try {
      if (fs.statSync(cleaned).isFile()) found.push(cleaned)
    } catch {
      // 不存在 / 无权限：跳过
    }
  }
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    execFile(cmd, ['ffmpeg'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (!err && stdout) {
        for (const line of String(stdout).split(/\r?\n/)) add(line)
      }
      // where/which 不可用或未命中时，直接扫描 PATH 目录兜底
      const pathEnv = process.env.PATH || ''
      for (const rawDir of pathEnv.split(path.delimiter)) {
        const dir = rawDir.trim().replace(/^"+|"+$/g, '')
        if (!dir) continue
        add(path.join(dir, exeName))
        if (process.platform === 'win32' && exeName !== 'ffmpeg') add(path.join(dir, 'ffmpeg'))
      }
      resolve(found)
    })
  })
}

/**
 * 检测系统 PATH 中的 ffmpeg：找到后执行 `ffmpeg -version` 验证可运行，
 * 并把结果持久化到 userData/ffmpeg/state.json（{ source: 'path', path }）。
 */
export async function detectSystemFfmpeg(): Promise<FfmpegDetectResult> {
  const candidates = await findFfmpegOnPath()
  for (const candidate of candidates) {
    const version = await probeVersion(candidate)
    if (version) {
      try {
        writePersistedState({ source: 'path', path: candidate })
      } catch (e) {
        console.warn('[ffmpeg] 保存 PATH 检测结果失败:', e instanceof Error ? e.message : String(e))
      }
      lastError = null
      return { path: candidate, version }
    }
  }
  throw new Error('未在系统 PATH 中找到可用的 ffmpeg，请确认已安装 ffmpeg 并加入 PATH 后重试')
}

// ===== 重置 =====

/** 清除已下载的二进制、临时文件与 PATH 检测记录（不影响系统 PATH 本身） */
export async function resetFfmpeg(): Promise<FfmpegStatus> {
  if (!isFfmpegManaged()) return getFfmpegStatus()
  killFfmpegDownloads()
  if (downloadPromise) {
    try {
      await downloadPromise
    } catch {
      // 取消/失败都继续清理
    }
  }
  await fsp.rm(downloadedFfmpegPath(), { force: true }).catch(() => {})
  await fsp.rm(downloadingTempPath(), { force: true }).catch(() => {})
  await fsp.rm(statePath(), { force: true }).catch(() => {})
  versionCache.clear()
  lastError = null
  downloading = false
  received = 0
  total = 0
  percent = 0
  return getFfmpegStatus()
}

// ===== IPC =====

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function safeStatus(): Promise<FfmpegStatus | undefined> {
  try {
    return await getFfmpegStatus()
  } catch {
    return undefined
  }
}

/** 注册 ffmpeg 管理 IPC（由 main.ts 在 app ready 后调用） */
export function registerFfmpegHandlers(): void {
  ipcMain.handle('ffmpeg:status', async () => getFfmpegStatus())

  ipcMain.handle('ffmpeg:download', async (): Promise<FfmpegActionResult> => {
    try {
      const status = await downloadFfmpeg()
      return {
        ok: true,
        message: 'ffmpeg 下载完成',
        path: status.path ?? undefined,
        version: status.version ?? undefined,
        status,
      }
    } catch (e) {
      return { ok: false, message: errorMessage(e), status: await safeStatus() }
    }
  })

  ipcMain.handle('ffmpeg:detect-path', async (): Promise<FfmpegActionResult> => {
    try {
      const found = await detectSystemFfmpeg()
      return { ok: true, path: found.path, version: found.version, status: await safeStatus() }
    } catch (e) {
      return { ok: false, message: errorMessage(e), status: await safeStatus() }
    }
  })

  ipcMain.handle('ffmpeg:reset', async (): Promise<FfmpegActionResult> => {
    try {
      const status = await resetFfmpeg()
      return { ok: true, message: '已清除已下载的 ffmpeg 与 PATH 记录', status }
    } catch (e) {
      return { ok: false, message: errorMessage(e), status: await safeStatus() }
    }
  })
}
