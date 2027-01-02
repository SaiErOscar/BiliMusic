/**
 * v1.5.3：恢复初始设置确认弹窗。
 *
 * 入口在设置页「关于」分组。弹窗先列出将被清除的全部本机数据，
 * 提供「打开备份」（用户可先导出备份，关闭备份弹窗后回到本确认框）、
 * 「确认恢复」（危险色，二次确认）与「取消」。
 *
 * 确认后顺序：清 renderer localStorage 里所有本应用键（枚举删除，不用 clear()）→
 * 调 platform.auth?.logout?.() → 调 platform.resetAll?.()（清理主进程/Rust 侧数据）→
 * window.location.reload()。非桌面端没有 resetAll 时仅清 localStorage 也能工作。
 */
import { useCallback, useState } from 'react'
import { X, AlertTriangle, HardDrive, Loader2, RotateCcw } from 'lucide-react'
import { platform } from '@/platform'
import { clearAllAppLocalStorage, clearPersistedAppStorage } from '@/utils/storage'

export interface ResetSettingsModalProps {
  onClose: () => void
  /** 打开备份弹窗（用户先导出备份）；本确认框保持打开，关闭备份后可回到这里继续 */
  onOpenBackup: () => void
}

/** 将被清除的内容清单（按数据类别列出，供用户在确认前核对） */
export const RESET_CLEARED_ITEMS: string[] = [
  '本机设置与主题偏好（播放、歌词、外观、均衡器、MCP 开关、新手引导状态等）',
  '歌单、我喜欢、最近播放、下载记录',
  '本地曲库索引与已导入目录（不会删除磁盘上的音频文件）',
  '播放统计、歌词偏移与歌词缓存',
  'AI 配置（含 API 密钥）、AI 画像、学习信号、AI 用量与对话日志',
  'B 站登录态（Cookie）',
  'WorkBuddy / Trae 中国版登录凭证',
  'WebDAV 同步配置、设备标识与上次同步时间',
]

export default function ResetSettingsModal({ onClose, onOpenBackup }: ResetSettingsModalProps) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const runReset = useCallback(async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      // 1) renderer localStorage：枚举删除所有本应用键（bilimusic_ 前缀 + theme-mode），不碰其它同源数据
      clearAllAppLocalStorage()
      // 鸿蒙端另有持久化存储副本，一并删除；其它平台为空操作
      await clearPersistedAppStorage().catch(() => undefined)
      // 2) 登出 B 站（后端会清 Cookie）；失败不阻断后续清理
      try {
        await platform.auth?.logout?.()
      } catch { /* ignore */ }
      // 3) 主进程 / Rust 侧清理本机数据（AI 配置、凭证、画像、WebDAV 配置等）；非桌面端缺失即跳过
      const res = await platform.resetAll?.()
      if (res && res.ok === false) {
        setError(res.message || '主进程清理本机数据失败，请重试；若持续失败可重新加载页面后手动清理应用数据目录')
        setBusy(false)
        return
      }
      // 4) 重载应用，回到初始状态
      window.location.reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }, [busy])

  return (
    <div className="bm-backdrop" onClick={busy ? undefined : onClose}>
      <div className="bm-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <div className="bm-head">
          <span className="bm-title"><RotateCcw size={18} /> 恢复初始设置</span>
          <button type="button" className="bm-close" onClick={onClose} disabled={busy}><X size={18} /></button>
        </div>

        {!confirming && (
          <div className="bm-body">
            <p className="bm-hint">将删除本机上的全部 BiliMusic 数据，并恢复到首次安装时的状态。以下内容会被清除：</p>
            <ul className="bm-notes">
              {RESET_CLEARED_ITEMS.map((item) => <li key={item}>{item}</li>)}
            </ul>
            <p className="bm-hint">此操作不可撤销。建议先导出备份：点击「打开备份」导出后关闭备份窗口，即可回到这里继续。</p>
            <div className="bm-actions">
              <button type="button" className="bm-btn ghost" onClick={onClose} disabled={busy}>取消</button>
              <button type="button" className="bm-btn" onClick={onOpenBackup} disabled={busy}>
                <HardDrive size={16} /> 打开备份
              </button>
              <button
                type="button"
                className="bm-btn primary"
                style={{ background: '#e53935' }}
                onClick={() => { setConfirming(true); setError('') }}
                disabled={busy}
              >
                <AlertTriangle size={16} /> 确认恢复
              </button>
            </div>
          </div>
        )}

        {confirming && (
          <div className="bm-body">
            <div className="bm-warn">
              <AlertTriangle size={18} />
              <p>确定要清除全部本机数据吗？此操作不可撤销，清除完成后应用会自动重新加载。</p>
            </div>
            {busy && <p className="bm-hint"><Loader2 size={14} className="bm-spin" /> 正在清除本机数据…</p>}
            {error && <p className="bm-error"><AlertTriangle size={14} /> {error}</p>}
            <div className="bm-actions">
              <button type="button" className="bm-btn ghost" onClick={() => { setConfirming(false); setError('') }} disabled={busy}>返回</button>
              {error && (
                <button type="button" className="bm-btn" onClick={() => window.location.reload()} disabled={busy}>重新加载页面</button>
              )}
              <button
                type="button"
                className="bm-btn primary"
                style={{ background: '#e53935' }}
                onClick={() => { void runReset() }}
                disabled={busy}
              >
                {busy ? <Loader2 size={16} className="bm-spin" /> : <AlertTriangle size={16} />} 确认清除
              </button>
            </div>
            {error && (
              <button type="button" className="bm-btn" onClick={() => { setError(''); void runReset() }} disabled={busy}>
                重试清理
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
