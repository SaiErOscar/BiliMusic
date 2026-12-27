// @vitest-environment jsdom
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'

// v1.4.22+：Electron 全平台 ffmpeg 按需下载 + 设置页「ffmpeg 管理」+ 打包双变体。
// electron/ffmpeg.ts 不在 tsc 的 src include 内，这里 mock electron / child_process 后
// 真的跑下载管线（gzip → gunzip → sha256 → 原子 rename）、PATH 检测与重置。

type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void
type ExecHandler = (cmd: string, args: string[], opts: unknown, cb: ExecCallback) => void
type FetchHandler = (url: string, init?: unknown) => Promise<unknown>

const h = vi.hoisted(() => ({
  userData: '',
  sent: [] as { channel: string; payload: Record<string, unknown> }[],
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  exec: null as ExecHandler | null,
  fetch: null as FetchHandler | null,
}))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return h.userData
      throw new Error('unexpected getPath: ' + name)
    },
  },
  net: {
    fetch: (url: string, init?: unknown) => {
      if (!h.fetch) throw new Error('fetch mock not set')
      return h.fetch(url, init)
    },
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: Record<string, unknown>) => h.sent.push({ channel, payload }),
        },
      },
    ],
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, fn)
    },
  },
}))

vi.mock('child_process', () => {
  const execFile = (cmd: string, args: string[], opts: unknown, cb: ExecCallback) => {
    if (!h.exec) {
      cb(new Error('execFile mock not set'))
      return
    }
    h.exec(cmd, args, opts, cb)
  }
  return { execFile, default: { execFile } }
})

import * as ffmpeg from '../electron/ffmpeg'
import { electronPlatform } from '../src/platform/electron'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8').replace(/\r\n/g, '\n')

const EXPECTED_SHA256: Record<string, string> = {
  'win32-x64': '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00',
  'linux-x64': 'e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99',
  'linux-arm64': '6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce',
  'linux-arm': '0afba4a11110e6e402053e0fc14c33a7eb207d7a588688ae87dba471a0f06c71',
  'linux-ia32': 'c6472eb993612db72ca50893a34137ba11173e60a1a4c028d4660a3f755d2490',
  'darwin-x64': 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894',
  'darwin-arm64': 'a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584',
}

const PLATFORM_KEY = `${process.platform}-${process.arch}`
const ORIGINAL_SHA = ffmpeg.FFMPEG_SHA256[PLATFORM_KEY]
const ORIGINAL_MODE = process.env.BILIMUSIC_FFMPEG_MODE
const ORIGINAL_PATH = process.env.PATH

const ffmpegDir = () => path.join(h.userData, 'ffmpeg')
const finalBinary = () => path.join(ffmpegDir(), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')

function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

/** 最小化的 Response 替身：只提供 net.fetch 下载管线用到的字段 */
function fakeResponse(chunks: Uint8Array[], contentLength: number) {
  let index = 0
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-length' ? String(contentLength) : null),
    },
    body: {
      getReader: () => ({
        read: async () =>
          index < chunks.length ? { done: false, value: chunks[index++] } : { done: true, value: undefined },
        cancel: async () => {},
      }),
    },
  }
}

beforeAll(() => {
  h.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'bilimusic-ffmpeg-'))
})

afterEach(async () => {
  // 清掉模块级 lastError / 进度 / 版本缓存与磁盘残留，保证用例互不影响
  process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
  try {
    await ffmpeg.resetFfmpeg()
  } catch {
    // 忽略
  }
  fs.rmSync(ffmpegDir(), { recursive: true, force: true })
  h.sent = []
  h.exec = null
  h.fetch = null
  if (ORIGINAL_SHA) ffmpeg.FFMPEG_SHA256[PLATFORM_KEY] = ORIGINAL_SHA
  if (ORIGINAL_MODE === undefined) delete process.env.BILIMUSIC_FFMPEG_MODE
  else process.env.BILIMUSIC_FFMPEG_MODE = ORIGINAL_MODE
  if (ORIGINAL_PATH === undefined) delete process.env.PATH
  else process.env.PATH = ORIGINAL_PATH
})

afterAll(() => {
  if (h.userData) fs.rmSync(h.userData, { recursive: true, force: true })
})

describe('ffmpeg 下载源与 SHA-256 白名单', () => {
  it('7 个平台组合的 sha256 与 release digest 完全一致', () => {
    expect(Object.keys(ffmpeg.FFMPEG_SHA256).sort()).toEqual(Object.keys(EXPECTED_SHA256).sort())
    for (const [key, value] of Object.entries(EXPECTED_SHA256)) {
      expect(ffmpeg.FFMPEG_SHA256[key], key).toBe(value)
    }
  })

  it('下载地址模板指向 eugeneware/ffmpeg-static 的 b6.1.1 release', () => {
    expect(ffmpeg.FFMPEG_RELEASE_TAG).toBe('b6.1.1')
    expect(ffmpeg.buildFfmpegDownloadUrl('win32', 'x64')).toBe(
      'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-win32-x64.gz',
    )
    for (const key of Object.keys(EXPECTED_SHA256)) {
      const [platform, arch] = key.split('-')
      expect(ffmpeg.buildFfmpegDownloadUrl(platform, arch)).toBe(
        `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-${platform}-${arch}.gz`,
      )
    }
  })

  it('不支持的 platform/arch 给出明确错误', () => {
    expect(() => ffmpeg.buildFfmpegDownloadUrl('freebsd', 'x64')).toThrow(/暂不支持自动下载 ffmpeg/)
    expect(() => ffmpeg.buildFfmpegDownloadUrl('freebsd', 'x64')).toThrow(/freebsd-x64/)
    expect(() => ffmpeg.buildFfmpegDownloadUrl('darwin', 'ia32')).toThrow(/darwin-ia32/)
  })
})

describe('变体判定 isFfmpegManaged', () => {
  it('BILIMUSIC_FFMPEG_MODE=ondemand 强制按需（即使内置存在）', () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    expect(ffmpeg.isFfmpegManaged()).toBe(true)
  })

  it('BILIMUSIC_FFMPEG_MODE=bundled 强制内置（即使内置缺失）', () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'bundled'
    expect(ffmpeg.isFfmpegManaged()).toBe(false)
  })

  it('未设置时以「内置 ffmpeg 是否存在」为准', () => {
    delete process.env.BILIMUSIC_FFMPEG_MODE
    expect(ffmpeg.isFfmpegManaged()).toBe(ffmpeg.resolveBundledFfmpegPath() === null)
  })
})

describe('ensureFfmpeg / getFfmpegStatus', () => {
  it('按需版未就绪：ensureFfmpeg 抛错并给出设置页指引（绝不自动下载）', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    expect(ffmpeg.FFMPEG_NOT_READY_MESSAGE).toBe(
      '未安装 ffmpeg，请前往「设置 → 关于 → ffmpeg 管理」下载，或检测系统 PATH 中的 ffmpeg',
    )
    await expect(ffmpeg.ensureFfmpeg()).rejects.toThrow(ffmpeg.FFMPEG_NOT_READY_MESSAGE)
    const status = await ffmpeg.getFfmpegStatus()
    expect(status).toMatchObject({
      managed: true,
      ready: false,
      source: null,
      path: null,
      version: null,
      downloading: false,
      error: null,
    })
  })

  it('内置版：ensureFfmpeg 返回内置路径；内置缺失退回 ffmpeg（保持旧行为）', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'bundled'
    const bundled = ffmpeg.resolveBundledFfmpegPath()
    await expect(ffmpeg.ensureFfmpeg()).resolves.toBe(bundled || 'ffmpeg')
    const status = await ffmpeg.getFfmpegStatus()
    expect(status.managed).toBe(false)
    expect(status.source).toBe('bundled')
    expect(status.ready).toBe(Boolean(bundled))
    expect(status.path).toBe(bundled || 'ffmpeg')
  })

  it('非按需版调用 downloadFfmpeg 被拒绝（内置版无需下载）', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'bundled'
    await expect(ffmpeg.downloadFfmpeg()).rejects.toThrow(/已内置 ffmpeg/)
  })
})

describe.skipIf(!(PLATFORM_KEY in EXPECTED_SHA256))('ffmpeg 下载管线（当前平台 ' + PLATFORM_KEY + '）', () => {
  it('下载 .gz → gunzip → 校验 SHA-256 → 原子落盘，并推送进度事件', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    const payload = Buffer.from('fake-ffmpeg-binary-for-test-'.repeat(400))
    const gz = zlib.gzipSync(payload)
    const half = Math.ceil(gz.length / 2)
    ffmpeg.FFMPEG_SHA256[PLATFORM_KEY] = sha256Hex(payload)
    const calls: { url: string; init: unknown }[] = []
    h.fetch = async (url, init) => {
      calls.push({ url, init })
      return fakeResponse([gz.subarray(0, half), gz.subarray(half)], gz.length)
    }

    const status = await ffmpeg.downloadFfmpeg()

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(ffmpeg.buildFfmpegDownloadUrl())
    const init = calls[0].init as { headers?: Record<string, string>; redirect?: string }
    expect(init.headers?.['User-Agent']).toBeTruthy()
    expect(init.redirect).toBe('follow')
    expect(status.ready).toBe(true)
    expect(status.source).toBe('downloaded')
    expect(status.path).toBe(finalBinary())
    expect(fs.readFileSync(finalBinary())).toEqual(payload)
    // 临时文件已 rename，不残留
    expect(fs.existsSync(path.join(ffmpegDir(), 'ffmpeg.downloading'))).toBe(false)

    const progress = h.sent.filter((e) => e.channel === 'ffmpeg:progress').map((e) => e.payload)
    const phases = progress.map((p) => p.phase)
    expect(phases[0]).toBe('downloading')
    expect(phases).toContain('verifying')
    expect(phases[phases.length - 1]).toBe('done')
    for (const p of progress) {
      expect(typeof p.received).toBe('number')
      expect(typeof p.total).toBe('number')
      expect(typeof p.percent).toBe('number')
    }

    await expect(ffmpeg.ensureFfmpeg()).resolves.toBe(finalBinary())
    const after = await ffmpeg.getFfmpegStatus()
    expect(after).toMatchObject({ managed: true, ready: true, source: 'downloaded', path: finalBinary() })
  })

  it('并发 downloadFfmpeg 复用同一个 in-flight 下载（只发一次请求）', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    const payload = Buffer.from('concurrent-download-test')
    const gz = zlib.gzipSync(payload)
    ffmpeg.FFMPEG_SHA256[PLATFORM_KEY] = sha256Hex(payload)
    let fetchCount = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.fetch = async () => {
      fetchCount += 1
      await gate
      return fakeResponse([gz], gz.length)
    }

    const p1 = ffmpeg.downloadFfmpeg()
    const p2 = ffmpeg.downloadFfmpeg()
    release()
    const [s1, s2] = await Promise.all([p1, p2])

    expect(fetchCount).toBe(1)
    expect(s1.ready).toBe(true)
    expect(s2.ready).toBe(true)
    expect(s1.path).toBe(finalBinary())
  })

  it('SHA-256 不匹配：删除临时文件、不产出正式文件、状态记录错误并推送 error', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    const payload = Buffer.from('tampered-binary')
    const gz = zlib.gzipSync(payload)
    ffmpeg.FFMPEG_SHA256[PLATFORM_KEY] = '0'.repeat(64)
    h.fetch = async () => fakeResponse([gz], gz.length)

    await expect(ffmpeg.downloadFfmpeg()).rejects.toThrow(/校验失败/)

    expect(fs.existsSync(finalBinary())).toBe(false)
    expect(fs.existsSync(path.join(ffmpegDir(), 'ffmpeg.downloading'))).toBe(false)
    const status = await ffmpeg.getFfmpegStatus()
    expect(status.ready).toBe(false)
    expect(status.downloading).toBe(false)
    expect(status.error).toMatch(/校验失败/)
    const phases = h.sent.filter((e) => e.channel === 'ffmpeg:progress').map((e) => e.payload.phase)
    expect(phases).toContain('error')
  })

  it('HTTP 错误：抛出明确错误、不落盘、状态可恢复', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    h.fetch = async () => ({ ok: false, status: 404, statusText: 'Not Found', headers: { get: () => null }, body: null })
    await expect(ffmpeg.downloadFfmpeg()).rejects.toThrow(/HTTP 404/)
    expect(fs.existsSync(finalBinary())).toBe(false)
    const status = await ffmpeg.getFfmpegStatus()
    expect(status.ready).toBe(false)
    expect(status.error).toMatch(/HTTP 404/)
  })

  it('下载成功后 resetFfmpeg 删除文件并回到未就绪', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    const payload = Buffer.from('reset-me')
    const gz = zlib.gzipSync(payload)
    ffmpeg.FFMPEG_SHA256[PLATFORM_KEY] = sha256Hex(payload)
    h.fetch = async () => fakeResponse([gz], gz.length)
    const downloaded = await ffmpeg.downloadFfmpeg()
    expect(downloaded.ready).toBe(true)

    const reset = await ffmpeg.resetFfmpeg()
    expect(reset.ready).toBe(false)
    expect(reset.source).toBeNull()
    expect(fs.existsSync(finalBinary())).toBe(false)
    expect(fs.existsSync(path.join(ffmpegDir(), 'state.json'))).toBe(false)
    await expect(ffmpeg.ensureFfmpeg()).rejects.toThrow(ffmpeg.FFMPEG_NOT_READY_MESSAGE)
  })
})

describe('detectSystemFfmpeg：检测系统 PATH 并持久化', () => {
  it('通过 where/which + ffmpeg -version 验证，写入 state.json 并被状态/ensure 采用', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    const binDir = path.join(h.userData, 'pathbin')
    fs.mkdirSync(binDir, { recursive: true })
    const fakeBin = path.join(binDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
    fs.writeFileSync(fakeBin, 'fake-binary')
    const seen: string[] = []
    h.exec = (cmd, args, _opts, cb) => {
      seen.push(`${cmd} ${args.join(' ')}`)
      if (args[0] === '-version') {
        cb(null, 'ffmpeg version 7.0.2-static Copyright (c) 2000-2024 the FFmpeg developers', '')
      } else if (args[0] === 'ffmpeg' && (cmd === 'where' || cmd === 'which')) {
        cb(null, `${fakeBin}\n`, '')
      } else {
        cb(new Error('unexpected command: ' + cmd))
      }
    }

    const found = await ffmpeg.detectSystemFfmpeg()
    expect(found).toEqual({ path: fakeBin, version: '7.0.2-static' })
    expect(seen.some((s) => s === 'where ffmpeg' || s === 'which ffmpeg')).toBe(true)

    const state = JSON.parse(fs.readFileSync(path.join(ffmpegDir(), 'state.json'), 'utf8')) as {
      source: string
      path: string
    }
    expect(state).toEqual({ source: 'path', path: fakeBin })

    const status = await ffmpeg.getFfmpegStatus()
    expect(status).toMatchObject({
      managed: true,
      ready: true,
      source: 'path',
      path: fakeBin,
      version: '7.0.2-static',
    })
    await expect(ffmpeg.ensureFfmpeg()).resolves.toBe(fakeBin)
  })

  it('PATH 中没有可用 ffmpeg 时抛出明确错误', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    const emptyDir = path.join(h.userData, 'empty-path')
    fs.mkdirSync(emptyDir, { recursive: true })
    process.env.PATH = emptyDir
    h.exec = (_cmd, _args, _opts, cb) => cb(new Error('not found'))
    await expect(ffmpeg.detectSystemFfmpeg()).rejects.toThrow(/未在系统 PATH 中找到可用的 ffmpeg/)
  })

  it('已保存的 PATH 路径存在但不可运行时视为未就绪（status 不采用，ensure 抛指引）', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    const broken = path.join(h.userData, 'broken-saved-ffmpeg')
    fs.mkdirSync(ffmpegDir(), { recursive: true })
    fs.writeFileSync(broken, 'broken')
    fs.writeFileSync(path.join(ffmpegDir(), 'state.json'), JSON.stringify({ source: 'path', path: broken }))
    h.exec = (_cmd, _args, _opts, cb) => cb(new Error('cannot run'))
    const status = await ffmpeg.getFfmpegStatus()
    expect(status.ready).toBe(false)
    expect(status.source).toBeNull()
    await expect(ffmpeg.ensureFfmpeg()).rejects.toThrow(ffmpeg.FFMPEG_NOT_READY_MESSAGE)
  })

  it('where/which 返回的候选不可运行（-version 无输出）时不采用，继续扫描 PATH 兜底', async () => {
    process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
    const binDir = path.join(h.userData, 'broken-bin')
    fs.mkdirSync(binDir, { recursive: true })
    const broken = path.join(binDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
    fs.writeFileSync(broken, 'not-executable')
    const goodDir = path.join(h.userData, 'good-bin')
    fs.mkdirSync(goodDir, { recursive: true })
    const good = path.join(goodDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
    fs.writeFileSync(good, 'good')
    process.env.PATH = binDir + path.delimiter + goodDir
    h.exec = (cmd, args, _opts, cb) => {
      if (args[0] === '-version') {
        if (cmd === good) cb(null, 'ffmpeg version 6.1.1-static', '')
        else cb(new Error('cannot execute'))
        return
      }
      cb(new Error('where unavailable'))
    }

    const found = await ffmpeg.detectSystemFfmpeg()
    expect(found.path).toBe(good)
    expect(found.version).toBe('6.1.1-static')
  })
})

describe('IPC 注册与 preload 契约', () => {
  it('registerFfmpegHandlers 注册 status/download/detect-path/reset 四个 channel', () => {
    h.handlers.clear()
    ffmpeg.registerFfmpegHandlers()
    expect([...h.handlers.keys()].sort()).toEqual([
      'ffmpeg:detect-path',
      'ffmpeg:download',
      'ffmpeg:reset',
      'ffmpeg:status',
    ])
  })

  it('preload.cjs 暴露 ffmpegApi（status/download/detectPath/reset/onProgress 及退订）', () => {
    const preload = read('../electron/preload.cjs')
    expect(preload).toContain('const ffmpegApi = {')
    expect(preload).toContain("ipcRenderer.invoke('ffmpeg:status')")
    expect(preload).toContain("ipcRenderer.invoke('ffmpeg:download')")
    expect(preload).toContain("ipcRenderer.invoke('ffmpeg:detect-path')")
    expect(preload).toContain("ipcRenderer.invoke('ffmpeg:reset')")
    expect(preload).toContain("ipcRenderer.on('ffmpeg:progress'")
    expect(preload).toContain("ipcRenderer.removeListener('ffmpeg:progress'")
    expect(preload).toContain('ffmpegApi,')
  })

  it('main.ts 注册 ffmpeg handler 并在退出时中止下载', () => {
    const main = read('../electron/main.ts')
    expect(main).toContain('registerFfmpegHandlers()')
    expect(main).toContain('killFfmpegDownloads()')
  })
})

describe('现有 ffmpeg 使用点改走管理器（无模块顶层写死路径）', () => {
  it('biliApi.ts：删除顶层 ffmpegPath 常量，三个 ffmpeg 函数内部 await ensureFfmpeg()', () => {
    const src = read('../electron/biliApi.ts')
    expect(src).not.toMatch(/^const ffmpegPath\s*=/m)
    expect(src).not.toContain("require('ffmpeg-static')")
    expect(src).not.toContain('resolveFfmpegPath')
    expect(src).toContain("from './ffmpeg'")
    expect((src.match(/await ensureFfmpeg\(\)/g) || []).length).toBeGreaterThanOrEqual(3)
  })

  it('localMusic.ts：不再静态 import ffmpeg-static，读标签兜底 async 获取且失败返回 null', () => {
    const src = read('../electron/localMusic.ts')
    expect(src).not.toContain("from 'ffmpeg-static'")
    expect(src).toContain("from './ffmpeg'")
    const start = src.indexOf('async function readTagsWithFfmpeg')
    expect(start).toBeGreaterThan(-1)
    const block = src.slice(start, src.indexOf('return new Promise', start))
    expect(block).toContain('await ensureFfmpeg()')
    expect(block).toContain('return null')
  })

  it('mvExport.ts：删除 resolveFfmpegPath 与顶层常量，spawnEncoder/probeMedia/decodePcm/runExport 全部 await ensureFfmpeg()', () => {
    const src = read('../electron/mvExport.ts')
    expect(src).not.toContain('resolveFfmpegPath')
    expect(src).not.toMatch(/^const ffmpegPath\s*=/m)
    expect(src).not.toContain("require('ffmpeg-static')")
    expect(src).toContain("from './ffmpeg'")
    expect(src).toMatch(/async function spawnEncoder/)
    expect(src).toMatch(/const encoder = await spawnEncoder\(/)
    expect(src).toMatch(/async function probeMedia/)
    expect(src).toMatch(/async function decodePcm/)
    expect((src.match(/await ensureFfmpeg\(\)/g) || []).length).toBeGreaterThanOrEqual(4)
  })
})

describe('渲染层设置页入口与弹窗（按需版才显示）', () => {
  it('SettingsAboutSection：onShowFfmpeg 可选，仅传入时显示「ffmpeg 管理」按钮', () => {
    const src = read('../src/components/SettingsAboutSection.tsx')
    expect(src).toContain('onShowFfmpeg?: () => void')
    expect(src).toMatch(/\{onShowFfmpeg && \(/)
    expect(src).toContain('ffmpeg 管理')
    expect(src).toContain('Film')
  })

  it('useFfmpegManaged：仅 status.managed === true 时返回 true；无 platform.ffmpeg 保持 false', () => {
    const src = read('../src/hooks/useFfmpegManaged.ts')
    expect(src).toContain('platform.ffmpeg')
    expect(src).toContain('s.managed === true')
    expect(src).toContain('setManaged(false)')
  })

  it('Settings.tsx：仅 managed 时把 onShowFfmpeg 传给关于分组，并渲染 FfmpegManagerModal', () => {
    const src = read('../src/pages/Settings.tsx')
    expect(src).toContain('useFfmpegManaged()')
    expect(src).toContain('onShowFfmpeg={ffmpegManaged ?')
    expect(src).toContain('<FfmpegManagerModal')
  })

  it('FfmpegManagerModal：标题/下载/检测 PATH/重置/进度条/onProgress 订阅齐全', () => {
    const src = read('../src/components/FfmpegManagerModal.tsx')
    expect(src).toContain('ffmpeg 管理')
    expect(src).toContain('下载 ffmpeg')
    expect(src).toContain('检测系统 PATH 中的 ffmpeg')
    expect(src).toContain('重置/清除')
    expect(src).toContain('onProgressFn?.(')
    expect(src).toContain('ffmpeg-progress__fill')
    expect(src).toContain('useModalFocus')
    expect(src).toContain('about-modal')
  })

  it('platform.ffmpeg getter：从 electronAPI.ffmpegApi 组装，缺失/不完整为 undefined', async () => {
    const win = window as Window & { electronAPI?: unknown }
    delete win.electronAPI
    expect(electronPlatform.ffmpeg).toBeUndefined()

    win.electronAPI = {
      ffmpegApi: { status: () => Promise.resolve(null) },
    } as unknown as Window['electronAPI']
    expect(electronPlatform.ffmpeg).toBeUndefined()

    const calls: string[] = []
    win.electronAPI = {
      ffmpegApi: {
        status: () => {
          calls.push('status')
          return Promise.resolve({ managed: true, ready: false })
        },
        download: () => {
          calls.push('download')
          return Promise.resolve({ ok: true })
        },
        detectPath: () => {
          calls.push('detect')
          return Promise.resolve({ ok: true })
        },
        reset: () => {
          calls.push('reset')
          return Promise.resolve({ ok: true })
        },
        onProgress: (cb: (p: unknown) => void) => {
          calls.push('onProgress')
          cb({ phase: 'done' })
          return () => calls.push('unsub')
        },
      },
    } as unknown as Window['electronAPI']
    const cap = electronPlatform.ffmpeg
    expect(cap).toBeDefined()
    await cap!.status()
    await cap!.download()
    await cap!.detectPath()
    await cap!.reset()
    const off = cap!.onProgress(() => {})
    off()
    expect(calls).toEqual(['status', 'download', 'detect', 'reset', 'onProgress', 'unsub'])
    delete win.electronAPI
  })
})

describe('electron-builder.config.cjs 打包双变体', () => {
  const requireCjs = createRequire(import.meta.url)
  type BuilderCfg = {
    appId: string
    productName: string
    asar: boolean
    directories: { output: string }
    files: string[]
    asarUnpack: string[]
    publish: { provider: string; owner: string; repo: string }[]
    extraResources: { from: string; to: string }[]
    win: { target: string; icon: string }
    nsis: Record<string, unknown>
    mac: Record<string, unknown>
    linux: Record<string, unknown>
    dmg: Record<string, unknown>
    electronLanguages: string[]
  }
  const builder = requireCjs('../electron-builder.config.cjs') as ((arg?: unknown) => BuilderCfg) & {
    buildConfig: (mode?: string) => BuilderCfg
    resolveMode: (arg?: unknown) => string
  }

  it('bundled：与历史 package.json build 等价（输出 release、含 ffmpeg-static、原 artifactName）', () => {
    const cfg = builder.buildConfig('bundled')
    expect(cfg.directories.output).toBe('release')
    expect(cfg.files).toContain('node_modules/ffmpeg-static/**')
    expect(cfg.asarUnpack).toContain('node_modules/ffmpeg-static/**')
    expect(cfg.nsis.artifactName).toBe('${productName}-Setup-${version}-${arch}.${ext}')
    expect(cfg.mac.artifactName).toBe('${productName}-${version}-${arch}.${ext}')
    expect(cfg.linux.artifactName).toBe('${productName}-${version}-${arch}.${ext}')
    expect(cfg.appId).toBe('com.saieroscar.bilimusic')
    expect(cfg.productName).toBe('BiliMusic')
    expect(cfg.asar).toBe(true)
    expect(cfg.electronLanguages).toEqual(['zh-CN', 'en-US'])
    expect(cfg.publish).toEqual([{ provider: 'github', owner: 'SaiErOscar', repo: 'BiliMusic' }])
    expect(cfg.extraResources.map((r) => r.to)).toEqual(['icons', 'app.ico', 'mcp'])
    expect(cfg.win).toEqual({ target: 'nsis', icon: 'electron/icon.png' })
    expect(cfg.nsis.oneClick).toBe(false)
    expect(cfg.nsis.include).toBe('build/installer.nsh')
  })

  it('ondemand：files/asarUnpack 去掉 ffmpeg-static，输出 release-ondemand，artifactName 追加 -ondemand', () => {
    const bundled = builder.buildConfig('bundled')
    const cfg = builder.buildConfig('ondemand')
    expect(cfg.directories.output).toBe('release-ondemand')
    // electron-builder 自动收集生产依赖：必须用否定模式排除 ffmpeg-static
    expect(cfg.files.some((p) => !p.startsWith('!') && p.includes('ffmpeg-static'))).toBe(false)
    expect(cfg.files).toContain('!**/node_modules/ffmpeg-static/**')
    expect(cfg.asarUnpack.join('\n')).not.toContain('ffmpeg-static')
    expect(cfg.nsis.artifactName).toBe('${productName}-Setup-${version}-${arch}-ondemand.${ext}')
    expect(cfg.mac.artifactName).toBe('${productName}-${version}-${arch}-ondemand.${ext}')
    expect(cfg.linux.artifactName).toBe('${productName}-${version}-${arch}-ondemand.${ext}')
    // 其余配置与内置版一致
    expect(cfg.appId).toBe(bundled.appId)
    expect(cfg.productName).toBe(bundled.productName)
    expect(cfg.publish).toEqual(bundled.publish)
    expect(cfg.extraResources).toEqual(bundled.extraResources)
    expect(cfg.nsis.include).toBe(bundled.nsis.include)
    expect(cfg.nsis.uninstallDisplayName).toBe(bundled.nsis.uninstallDisplayName)
    expect(cfg.win).toEqual(bundled.win)
    expect(cfg.dmg).toEqual(bundled.dmg)
  })

  it('默认 bundled；环境变量 ondemand 切换；electron-builder 传入上下文对象不被误判', () => {
    const old = process.env.BILIMUSIC_FFMPEG_MODE
    try {
      delete process.env.BILIMUSIC_FFMPEG_MODE
      expect(builder.resolveMode()).toBe('bundled')
      expect(builder().directories.output).toBe('release')
      process.env.BILIMUSIC_FFMPEG_MODE = 'ondemand'
      expect(builder.resolveMode()).toBe('ondemand')
      expect(builder().directories.output).toBe('release-ondemand')
      // electron-builder 读取 .cjs 配置时会把上下文对象作为参数传入
      expect(builder({ projectDir: '.' }).directories.output).toBe('release-ondemand')
      process.env.BILIMUSIC_FFMPEG_MODE = 'something-else'
      expect(builder.resolveMode()).toBe('bundled')
    } finally {
      if (old === undefined) delete process.env.BILIMUSIC_FFMPEG_MODE
      else process.env.BILIMUSIC_FFMPEG_MODE = old
    }
  })

  it('package.json 的 electron:build 显式传 --config，旧 build 字段已移除', () => {
    const pkg = JSON.parse(read('../package.json')) as {
      build?: unknown
      scripts: Record<string, string>
    }
    expect(pkg.build).toBeUndefined()
    expect(pkg.scripts['electron:build']).toContain('--config electron-builder.config.cjs')
  })
})
