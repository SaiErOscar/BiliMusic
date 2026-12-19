/**
 * v1.4.20 开机自启：Windows 用「计划任务」（Task Scheduler）在登录时触发，
 * 而不是写注册表 Run 键。macOS 用系统登录项（app.setLoginItemSettings）；
 * Linux 写 ~/.config/autostart/bilimusic.desktop（XDG Autostart 规范）。
 *
 * v1.4.20 修订：Windows 不再用 `schtasks /SC ONLOGON`。该命令默认建「任意用户登录」
 * 触发的任务，标准用户会卡在提权上并以「拒绝访问」失败；且 schtasks 的中文输出是 GBK，
 * execFile 按 UTF-8 解码成了乱码。现在改用 Task Scheduler COM（系统自带 PowerShell 调
 * Schedule.Service）：
 *  - 登录触发器限定为当前用户（LogonTrigger.UserId），主体用交互式令牌、最低权限（LUA），
 *    标准用户即可注册，不需要管理员；
 *  - 脚本只回 ASCII 状态码（RESULT=OK;ENABLED=1;CODE=），不解析系统本地化文本；
 *  - 任务不设运行时长上限（PT0S），避免播放器常驻 72 小时后被任务计划结束。
 */
import { app, ipcMain } from 'electron'
import { execFile } from 'child_process'
import fs from 'fs'
import path from 'path'
import { describeWinTaskError, parseWinTaskResult, type WinTaskResult } from './autostartProtocol'

export const AUTOSTART_TASK_NAME = 'BiliMusic'

/** Windows 任务计划脚本（纯 ASCII，经 -EncodedCommand 传入；参数走环境变量避免引号问题） */
const WIN_TASK_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$action = $env:BILIMUSIC_AUTOSTART_ACTION',
  '$taskName = $env:BILIMUSIC_AUTOSTART_TASK',
  "function Emit([string]$status, [string]$enabled, [string]$code) { Write-Output ('RESULT=' + $status + ';ENABLED=' + $enabled + ';CODE=' + $code) }",
  'try {',
  '  $svc = New-Object -ComObject Schedule.Service',
  '  $svc.Connect()',
  "  $root = $svc.GetFolder('\\')",
  '} catch {',
  "  Emit 'ERR' '0' 'SERVICE_UNAVAILABLE'",
  '  exit 0',
  '}',
  "if ($action -eq 'get') {",
  '  try {',
  '    $t = $root.GetTask($taskName)',
  "    if ([bool]$t.Enabled) { Emit 'OK' '1' '' } else { Emit 'OK' '0' '' }",
  '  } catch {',
  "    Emit 'OK' '0' ''",
  '  }',
  '  exit 0',
  '}',
  "if ($action -eq 'disable') {",
  '  try { $root.DeleteTask($taskName, 0) } catch { }',
  "  Emit 'OK' '0' ''",
  '  exit 0',
  '}',
  "if ($action -ne 'enable') { Emit 'ERR' '0' 'BAD_ACTION'; exit 0 }",
  '$exe = $env:BILIMUSIC_AUTOSTART_EXE',
  '$argLine = $env:BILIMUSIC_AUTOSTART_ARGS',
  '$workDir = $env:BILIMUSIC_AUTOSTART_CWD',
  "if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { Emit 'ERR' '0' 'EXE_MISSING'; exit 0 }",
  'try {',
  '  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
  '  $def = $svc.NewTask(0)',
  "  $def.RegistrationInfo.Description = 'BiliMusic autostart at user logon'",
  '  $def.RegistrationInfo.Author = $user',
  '  $def.Settings.Enabled = $true',
  '  $def.Settings.DisallowStartIfOnBatteries = $false',
  '  $def.Settings.StopIfGoingOnBatteries = $false',
  "  $def.Settings.ExecutionTimeLimit = 'PT0S'",
  '  $def.Settings.MultipleInstances = 2',
  '  $trigger = $def.Triggers.Create(9)',
  '  $trigger.Enabled = $true',
  '  $trigger.UserId = $user',
  "  $trigger.Delay = 'PT2S'",
  '  $actionObj = $def.Actions.Create(0)',
  '  $actionObj.Path = $exe',
  '  if ($argLine) { $actionObj.Arguments = $argLine }',
  '  if ($workDir) { $actionObj.WorkingDirectory = $workDir }',
  '  $def.Principal.UserId = $user',
  '  $def.Principal.LogonType = 3',
  '  $def.Principal.RunLevel = 0',
  '  $root.RegisterTaskDefinition($taskName, $def, 6, $user, $null, 3) | Out-Null',
  '  $t = $root.GetTask($taskName)',
  "  if ([bool]$t.Enabled) { Emit 'OK' '1' '' } else { Emit 'ERR' '0' 'NOT_ENABLED' }",
  '} catch {',
  "  $hr = ''",
  "  try { $hr = ('0x{0:X8}' -f $_.Exception.HResult) } catch { }",
  "  Emit 'ERR' '0' ('HRESULT_' + $hr)",
  '}',
  'exit 0',
].join('\n')

function runWinTask(action: 'get' | 'enable' | 'disable', extraEnv?: Record<string, string>): Promise<WinTaskResult> {
  return new Promise((resolve) => {
    const encoded = Buffer.from(WIN_TASK_SCRIPT, 'utf16le').toString('base64')
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
    const psExe = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    execFile(
      psExe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        timeout: 20000,
        env: {
          ...process.env,
          BILIMUSIC_AUTOSTART_ACTION: action,
          BILIMUSIC_AUTOSTART_TASK: AUTOSTART_TASK_NAME,
          ...(extraEnv || {}),
        },
      },
      (err, stdout) => {
        const killed = !!(err && (err as { killed?: boolean }).killed)
        resolve(parseWinTaskResult(String(stdout || ''), killed))
      },
    )
  })
}


/** 计划任务要执行的目标：打包环境是 BiliMusic.exe；开发环境是 electron.exe + 项目目录 */
function buildAutoStartTarget(): { exe: string; args: string; cwd: string } {
  // Linux AppImage 的 process.execPath 是临时挂载点（/tmp/.mount_*），重启即失效；真实路径在 APPIMAGE
  const exe = process.platform === 'linux' && process.env.APPIMAGE ? process.env.APPIMAGE : process.execPath
  if (app.isPackaged) return { exe, args: '', cwd: path.dirname(exe) }
  const appPath = app.getAppPath()
  return { exe, args: '"' + appPath + '"', cwd: appPath }
}

/** 计划任务要执行的命令（Linux .desktop 的 Exec 行等使用） */
export function buildAutoStartCommand(): string {
  const target = buildAutoStartTarget()
  return target.args ? '"' + target.exe + '" ' + target.args : '"' + target.exe + '"'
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
    'Exec=' + buildAutoStartCommand(),
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n')
}

async function isEnabled(): Promise<boolean> {
  if (process.platform === 'win32') {
    const r = await runWinTask('get')
    return r.ok && r.enabled
  }
  if (process.platform === 'linux') {
    return fs.existsSync(linuxDesktopFile())
  }
  return app.getLoginItemSettings().openAtLogin
}

async function setEnabled(enabled: boolean): Promise<{ ok: boolean; enabled: boolean; error?: string }> {
  if (process.platform === 'win32') {
    if (!enabled) {
      const r = await runWinTask('disable')
      const now = await isEnabled()
      if (!now) return { ok: true, enabled: false }
      return { ok: false, enabled: now, error: describeWinTaskError(r.code) }
    }
    const target = buildAutoStartTarget()
    const r = await runWinTask('enable', {
      BILIMUSIC_AUTOSTART_EXE: target.exe,
      BILIMUSIC_AUTOSTART_ARGS: target.args,
      BILIMUSIC_AUTOSTART_CWD: target.cwd,
    })
    const now = r.ok && r.enabled ? true : await isEnabled()
    if (r.ok && now) return { ok: true, enabled: true }
    return { ok: false, enabled: now, error: describeWinTaskError(r.code) }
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
