/**
 * v1.4.20 修订：Windows 任务计划脚本的纯协议层（不依赖 Electron，便于单测）。
 *
 * 脚本只输出一行 ASCII：RESULT=OK|ERR;ENABLED=0|1;CODE=<错误码>。
 * 不解析系统本地化文本——中文 Windows 下 schtasks/PowerShell 的本地化消息
 * 常是 GBK，按 UTF-8 读会变成乱码（v1.4.20 首发用户截图里的「□□□」）。
 */

export type WinTaskResult = { ok: boolean; enabled: boolean; code?: string }

export function parseWinTaskResult(stdout: string, killed = false): WinTaskResult {
  const m = /RESULT=(OK|ERR);ENABLED=([01]);CODE=([A-Za-z0-9_]*)/.exec(String(stdout || ''))
  if (m) return { ok: m[1] === 'OK', enabled: m[2] === '1', code: m[3] || undefined }
  return { ok: false, enabled: false, code: killed ? 'TIMEOUT' : 'NO_RESULT' }
}

export function describeWinTaskError(code?: string): string {
  if (code === 'TIMEOUT') return '任务计划服务响应超时，请稍后重试'
  if (code === 'SERVICE_UNAVAILABLE') return '无法连接 Windows 任务计划服务'
  if (code === 'EXE_MISSING') return '找不到 BiliMusic 程序路径，无法创建开机自启'
  if (code === 'NOT_ENABLED') return '计划任务已创建但未启用'
  if (code === 'NO_RESULT') return '任务计划服务未返回结果'
  if (code && code.startsWith('HRESULT_')) {
    const hr = code.slice('HRESULT_'.length)
    if (hr.toUpperCase() === '0X80070005') return '系统拒绝访问（权限不足），无法创建当前用户的登录计划任务'
    if (hr) return '创建计划任务失败（' + hr + '）'
  }
  return '设置开机自启失败，请稍后重试'
}
