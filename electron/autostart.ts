/**
 * v1.4.20 开机自启：Windows 用「计划任务」（Task Scheduler）在登录时触发，
 * 而不是写注册表 Run 键。macOS 用系统登录项（app.setLoginItemSettings）；
 * Linux 写 ~/.config/autostart/bilimusic.desktop（XDG Autostart 规范）。
 */
import { app, ipcMain } from 'electron'
import { execFile } from 'child_process'
import fs from 'fs'
import path from 'path'

export const AUTOSTART_TASK_NAME = 'BiliMusic'

function runSchtasks(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('schtasks', args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

/** 计划任务要执行的命令：打包环境是 BiliMusic.exe；开发环境是 electron.exe + 项目目录 */
export function buildAutoStartCommand(): string {
  // Linux AppImage 的 process.execPath 是临时挂载点（/tmp/.mount_*），重启即失效；真实路径在 APPIMAGE
  const exe = process.platform === 'linux' && process.env.APPIMAGE ? process.env.APPIMAGE : process.execPath
  if (app.isPackaged) return `"${exe}"`
  return `"${exe}" "${app.getAppPath()}"`
}

function linuxDesktopFile(): string {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(app.getPath('home'), '.config')
  return path.join(configHome, 'autostart', 'bilimusic.desktop')
}

function linuxDesktopContent(): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=BiliMusic',
    'Comment=BiliMusic music player',
    `Exec=${buildAutoStartCommand()}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n')
}

async function isEnabled(): Promise<boolean> {
  if (process.platform === 'win32') {
    const r = await runSchtasks(['/Query', '/TN', AUTOSTART_TASK_NAME])
    return r.ok
  }
  if (process.platform === 'linux') {
    return fs.existsSync(linuxDesktopFile())
  }
  return app.getLoginItemSettings().openAtLogin
}

async function setEnabled(enabled: boolean): Promise<{ ok: boolean; enabled: boolean; error?: string }> {
  if (process.platform === 'win32') {
    const args = enabled
      ? ['/Create', '/F', '/SC', 'ONLOGON', '/TN', AUTOSTART_TASK_NAME, '/TR', buildAutoStartCommand()]
      : ['/Delete', '/TN', AUTOSTART_TASK_NAME, '/F']
    const r = await runSchtasks(args)
    const now = await isEnabled()
    if (!enabled) {
      // 删除不存在的任务时 schtasks 会非零退出，但状态已是 false，视为成功
      return { ok: now === false, enabled: now, error: now ? (r.stderr || r.stdout || '删除计划任务失败') : undefined }
    }
    return { ok: r.ok && now, enabled: now, error: r.ok ? (now ? undefined : '计划任务创建后未查到') : (r.stderr || r.stdout || '创建计划任务失败') }
  }
  if (process.platform === 'linux') {
    const file = linuxDesktopFile()
    try {
      if (enabled) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, linuxDesktopContent(), { encoding: 'utf8', mode: 0o644 })
      } else {
        try { fs.unlinkSync(file) } catch { /* 不存在即视为已关闭 */ }
      }
      const now = fs.existsSync(file)
      return { ok: now === enabled, enabled: now, error: now === enabled ? undefined : '写入 Linux 自启项未生效' }
    } catch (err) {
      return { ok: false, enabled: fs.existsSync(file), error: '写入 Linux 自启项失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  }
  // macOS
  app.setLoginItemSettings({ openAtLogin: enabled })
  const now = app.getLoginItemSettings().openAtLogin
  return { ok: now === enabled, enabled: now, error: now === enabled ? undefined : '系统登录项设置未生效' }
}

export function registerAutoStartHandlers(): void {
  ipcMain.handle('autostart:get', async () => ({ enabled: await isEnabled(), taskName: AUTOSTART_TASK_NAME }))
  ipcMain.handle('autostart:set', async (_e, enabled: boolean) => setEnabled(!!enabled))
}
