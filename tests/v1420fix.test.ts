// v1.4.20 修订：设置页两栏配平 + Windows 开机自启（免管理员计划任务）
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { parseWinTaskResult, describeWinTaskError } from '../electron/autostartProtocol'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
/** 剥掉注释，只对可执行代码做断言（注释里会写「不再用 schtasks」这类说明） */
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

describe('v1.4.20 修订：开机自启（Windows 免管理员计划任务）', () => {
  const src = read('electron/autostart.ts')
  const code = stripComments(src)

  it('不再用 schtasks /SC ONLOGON（标准用户会卡住并被拒绝访问）', () => {
    expect(code).not.toContain('schtasks')
    expect(code).not.toContain("'/SC'")
  })

  it('改用任务计划 COM：当前用户登录触发 + 交互式令牌 + 最低权限 + 不限运行时长', () => {
    expect(code).toContain('Schedule.Service')
    expect(code).toContain('RegisterTaskDefinition')
    expect(code).toContain('Triggers.Create(9)')
    expect(code).toContain('$trigger.UserId = $user')
    expect(code).toContain('LogonType = 3')
    expect(code).toContain('RunLevel = 0')
    expect(code).toContain("ExecutionTimeLimit = 'PT0S'")
    expect(code).toContain('DisallowStartIfOnBatteries = $false')
  })

  it('脚本走 EncodedCommand + 环境变量传参，脚本主体为纯 ASCII', () => {
    expect(code).toContain('-EncodedCommand')
    expect(code).toContain('utf16le')
    expect(code).toContain('BILIMUSIC_AUTOSTART_EXE')
    const start = src.indexOf('const WIN_TASK_SCRIPT = [')
    const end = src.indexOf('].join', start)
    expect(start).toBeGreaterThan(-1)
    const block = src.slice(start, end)
    expect(/[^\x00-\x7F]/.test(block)).toBe(false)
  })

  it('解析状态码：成功 / 失败 / 超时 / 无输出', () => {
    expect(parseWinTaskResult('RESULT=OK;ENABLED=1;CODE=\r\n')).toEqual({ ok: true, enabled: true, code: undefined })
    expect(parseWinTaskResult('noise\r\nRESULT=OK;ENABLED=0;CODE=\r\n')).toEqual({ ok: true, enabled: false, code: undefined })
    expect(parseWinTaskResult('RESULT=ERR;ENABLED=0;CODE=HRESULT_0x80070005')).toEqual({ ok: false, enabled: false, code: 'HRESULT_0x80070005' })
    expect(parseWinTaskResult('', true).code).toBe('TIMEOUT')
    expect(parseWinTaskResult('garbage').code).toBe('NO_RESULT')
  })

  it('错误信息为可读中文，不再是系统 GBK 乱码', () => {
    expect(describeWinTaskError('HRESULT_0x80070005')).toContain('拒绝访问')
    expect(describeWinTaskError('SERVICE_UNAVAILABLE')).toContain('任务计划服务')
    expect(describeWinTaskError('TIMEOUT')).toContain('超时')
    expect(describeWinTaskError('EXE_MISSING')).toContain('程序路径')
  })
})

describe('v1.4.20 修订：开机自启界面反馈', () => {
  const extra = read('src/components/SettingsExtraSections.tsx')
  it('注册期间禁用开关并显示「设置中…」，结束后恢复可点', () => {
    expect(extra).toContain('autoBusy')
    expect(extra).toContain('设置中…')
    expect(extra).toContain('disabled={autoBusy}')
    expect(extra).toContain('finally')
  })
  it('ToggleSwitch 支持 disabled', () => {
    const controls = read('src/pages/settingsControls.tsx')
    expect(controls).toContain('disabled?: boolean')
    expect(controls).toContain('disabled={disabled}')
  })
})

describe('v1.4.20 修订：设置页两栏配平', () => {
  const settings = read('src/pages/Settings.tsx')
  it('播放页分组位于左栏（第二个 settings-column 之前）', () => {
    const marker = '<div className="settings-column">'
    const second = settings.indexOf(marker, settings.indexOf(marker) + 1)
    const playPage = settings.indexOf('<SettingsGroup title="播放页"')
    expect(playPage).toBeGreaterThan(-1)
    expect(playPage).toBeLessThan(second)
  })
})
