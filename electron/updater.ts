import { app, BrowserWindow, ipcMain, net, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { emitUpdater, setUpdaterWindow, ulog } from './updaterBus'
import {
  fetchManifest,
  getActiveRendererRoot,
  getEffectiveVersion,
  initOtaUpdater,
  rendererUpdateAvailable,
  semverGt,
  stageRendererUpdate,
} from './otaUpdater'
import { isFfmpegManaged } from './ffmpeg'

const RELEASES_URL = 'https://github.com/SaiErOscar/BiliMusic/releases/latest'
const CHECK_INTERVAL = 6 * 60 * 60 * 1000
const STARTUP_DELAY = 10 * 1000

// 供 main.ts 的 app:// 处理器解析当前生效渲染层根目录
export { getActiveRendererRoot }

let busy = false

// ===== v1.5.1：已有 Rust 版本的提示（可「不再提示」，持久化在 userData） =====
const RUST_PROMPT_FILE = () => path.join(app.getPath('userData'), 'rust-update-prompt.json')

export function isRustPromptDismissed(): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(RUST_PROMPT_FILE(), 'utf8')) as { dismissed?: boolean }
    return raw?.dismissed === true
  } catch {
    return false
  }
}

export function dismissRustPrompt(): void {
  try {
    fs.mkdirSync(path.dirname(RUST_PROMPT_FILE()), { recursive: true })
    fs.writeFileSync(RUST_PROMPT_FILE(), JSON.stringify({ dismissed: true }), 'utf8')
  } catch {
    /* 写盘失败不影响本次隐藏 */
  }
}

/** 手动检查更新后调用：Windows 上若最新 Release 有 Rust 安装包，提示用户前往 GitHub 下载。 */
export async function emitRustAvailableIfNeeded(): Promise<void> {
  if (process.platform !== 'win32') return
  if (isRustPromptDismissed()) return
  let version = ''
  let url = RELEASES_URL
  let hasRustRelease = false
  try {
    const resp = await net.fetch('https://api.github.com/repos/SaiErOscar/BiliMusic/releases/latest', {
      headers: { 'User-Agent': 'BiliMusic', Accept: 'application/vnd.github+json' },
    })
    if (resp.ok) {
      const rel = (await resp.json()) as { tag_name?: string; html_url?: string; assets?: { name?: string }[] }
      const hasRust = Array.isArray(rel.assets) && rel.assets.some((a) => typeof a.name === 'string' && a.name.includes('-rust-'))
      if (hasRust) {
        hasRustRelease = true
        version = String(rel.tag_name || '').replace(/^v/, '')
        if (rel.html_url) url = rel.html_url
      }
    }
  } catch {
    /* 网络失败不弹 Rust 版本提示：本次手动检查本身已反馈错误 */
  }
  // 只有最新 Release 确实带 Rust 安装包才提示，避免 API 失败/无 Rust 产物时误报
  if (!hasRustRelease) return
  emitUpdater({ type: 'rust-available', version, url })
}

// 整包自动更新依赖系统级安装器与签名：mac 未签名不可用，鸿蒙非 Electron 安装器。
function canAutoUpdateShell(): boolean {
  if (process.platform === 'darwin') return false
  if ((process.platform as string) === 'openharmony') return false
  return true
}

// electron-updater 仅 Win/Linux 用，且为外部依赖（鸿蒙 resfile 无 node_modules）。
// 动态 import 延迟加载：鸿蒙/mac 永不触发解析，避免 main.js 在鸿蒙上加载失败。
type AutoUpdater = (typeof import('electron-updater'))['autoUpdater']
let autoUpdaterPromise: Promise<AutoUpdater> | null = null

function loadAutoUpdater(): Promise<AutoUpdater> {
  if (!autoUpdaterPromise) {
    autoUpdaterPromise = import('electron-updater').then((mod) => {
      const updater = (mod.default ?? mod).autoUpdater
      updater.autoDownload = true
      updater.autoInstallOnAppQuit = true
      // v1.5.0：ffmpeg 双变体各自跟随自己的更新清单。
      // bundled 读 latest.yml（默认）；按需版切到 'ondemand' channel，
      // electron-updater 按 <channel><平台后缀>.yml 读取（Windows: ondemand.yml，
      // Linux: ondemand-linux.yml / ondemand-linux-arm64.yml，CI 随 Release 一并发布，
      // 描述 -ondemand 安装包）——按需版用户更新后仍是按需版，不会被换装成内置版。
      if (isFfmpegManaged()) {
        updater.channel = 'ondemand'
        ulog('updater: channel=ondemand（按需 ffmpeg 版）')
      }
      updater.on('update-available', (info) =>
        emitUpdater({
          type: 'available',
          version: info.version,
          notes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
        }),
      )
      updater.on('download-progress', (p) => emitUpdater({ type: 'progress', percent: Math.round(p.percent) }))
      updater.on('update-downloaded', (info) => emitUpdater({ type: 'downloaded', version: info.version }))
      updater.on('error', (err) =>
        emitUpdater({ type: 'error', message: err instanceof Error ? err.message : String(err) }),
      )
      return updater
    })
  }
  return autoUpdaterPromise
}

// 统一检查：manifest 为唯一检测源。渲染补丁优先；需整包时由 electron-updater(Win/Linux) 或手动(mac) 接管。
export async function checkForUpdates(manual: boolean): Promise<void> {
  if (busy) return
  busy = true
  try {
    if (manual) emitUpdater({ type: 'checking' })
    // 开发态判据用 dev server 是否存在（比 app.isPackaged 可靠：鸿蒙 .hap 上 isPackaged 可能为 false）
    if (process.env.VITE_DEV_SERVER_URL) {
      if (manual) emitUpdater({ type: 'up-to-date', version: app.getVersion() })
      return
    }

    const manifest = await fetchManifest()
    ulog('check: manifest=', manifest ? `renderer=${manifest.rendererVersion} shell=${manifest.shellVersion} minShell=${manifest.minShellVersion}` : 'none', '| appV=', app.getVersion())
    if (!manifest) {
      if (manual) emitUpdater({ type: 'up-to-date', version: app.getVersion() })
      return
    }

    const appV = app.getVersion()

    // v1.4.21-pre1：外壳（内核）更新优先。旧逻辑渲染补丁优先，导致发版只刷渲染层、
    // 主进程/原生依赖仍是旧版。现在 shellVersion 更高就走安装包更新（自带下载进度）。
    if (semverGt(manifest.shellVersion, appV)) {
      ulog('check: -> shell update, canAutoUpdate=', canAutoUpdateShell())
      // electron-updater 需真实安装包的 app-update.yml，仅打包态加载（electron:start 等非打包运行跳过）
      if (canAutoUpdateShell() && app.isPackaged) {
        const updater = await loadAutoUpdater() // 仅 Win/Linux 才动态加载 electron-updater
        await updater.checkForUpdates()
      } else if (manual) {
        void shell.openExternal(RELEASES_URL) // mac 未签名 / 鸿蒙：引导手动下载
        emitUpdater({ type: 'manual', url: RELEASES_URL })
      }
      return
    }

    // v1.4.21-pre1：仅渲染层更新（外壳版本相同）才走 OTA 热补丁
    if (rendererUpdateAvailable(manifest, appV)) {
      ulog('check: -> renderer patch', manifest.rendererVersion)
      await stageRendererUpdate(manifest)
      return
    }

    // 3) 已最新
    if (manual) emitUpdater({ type: 'up-to-date', version: appV })
  } catch (err) {
    emitUpdater({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  } finally {
    busy = false
  }
}

export function initUpdates(opts: {
  window: () => BrowserWindow | null
  bundledRendererRoot: string
  reload: () => void
}): void {
  setUpdaterWindow(opts.window)
  initOtaUpdater({ bundledRendererRoot: opts.bundledRendererRoot, reload: opts.reload })

  ipcMain.handle('updater:check', async () => {
    await checkForUpdates(true)
    await emitRustAvailableIfNeeded()
  })
  ipcMain.handle('updater:rust-prompt-dismiss', () => {
    dismissRustPrompt()
    return { ok: true }
  })
  ipcMain.on('updater:quit-and-install', () => {
    if (canAutoUpdateShell()) void loadAutoUpdater().then((u) => u.quitAndInstall())
  })
  // v1.4.14-pre1：返回「实际生效的版本」而非安装包外壳版本。
  // OTA 只换渲染层 asar、不动外壳，用 app.getVersion() 会让热重载后版本号看起来没变。
  ipcMain.handle('app:get-version', () => getEffectiveVersion())

  // 非开发态：启动后延迟首检 + 周期检查（含鸿蒙 .hap；dev server 运行时跳过）
  if (!process.env.VITE_DEV_SERVER_URL) {
    setTimeout(() => {
      void checkForUpdates(false)
    }, STARTUP_DELAY)
    setInterval(() => {
      void checkForUpdates(false)
    }, CHECK_INTERVAL)
  }
}
