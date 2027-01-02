/**
 * v1.4.20：设置页「关于」分组。
 *
 * 从 Settings.tsx 抽出：CI 在 Windows 上以 CRLF 检出（每行多 1 字节），
 * 原文件在 LF 下刚好 <72KB、CRLF 下 72.45KB 触发体积守卫；抽出本分组留出余量。
 */
import { Info, RefreshCw, BookOpen, HardDrive, Github, Trash2, Settings as SettingsIcon, Film, Sparkles, RotateCcw } from 'lucide-react'
import { SettingsGroup, SettingsRow } from '@/pages/settingsControls'

export interface SettingsAboutSectionProps {
  appVersion: string
  isHarmonyOS: boolean
  updateStatus: string
  updateAction: 'restart' | 'reload' | null
  cacheMsg: string
  onCheckUpdate: () => void
  onRunUpdateAction: () => void
  onShowHelp: () => void
  onShowBackup: () => void
  /** v1.5.3：打开「恢复初始设置」确认弹窗（所有平台都显示） */
  onShowReset?: () => void
  onShowAboutProject: () => void
  /** 按需版（managed）才传入：含 ffmpeg 的版本不显示「ffmpeg 管理」入口 */
  onShowFfmpeg?: () => void
  /** v1.5.1：Electron 手动检查更新后，主进程若发现最新 Release 有 Rust 版则给出提示 */
  rustPrompt?: { version?: string; url?: string } | null
  onOpenRustDownload?: () => void
  onDismissRustPrompt?: () => void
  onClearCache: () => void
}

export function SettingsAboutSection({
  appVersion,
  isHarmonyOS,
  updateStatus,
  updateAction,
  cacheMsg,
  onCheckUpdate,
  onRunUpdateAction,
  onShowHelp,
  onShowBackup,
  onShowReset,
  onShowAboutProject,
  onShowFfmpeg,
  rustPrompt,
  onOpenRustDownload,
  onDismissRustPrompt,
  onClearCache,
}: SettingsAboutSectionProps) {
  return (
    <SettingsGroup title="关于" icon={<Info size={20} />} className="settings-span">
      <SettingsRow label="版本">
        <span className="settings-version">BiliMusic v{appVersion}</span>
      </SettingsRow>
      <div className="settings-actions">
        {!isHarmonyOS && (
          <button type="button" onClick={onCheckUpdate}>
            <SettingsIcon size={14} />
            检查更新
          </button>
        )}
        {!isHarmonyOS && updateAction && (
          <button type="button" onClick={onRunUpdateAction}>
            <RefreshCw size={14} />
            {updateAction === 'restart' ? '重启并安装' : '立即重载'}
          </button>
        )}
        <button type="button" onClick={onShowHelp}>
          <BookOpen size={14} />
          使用说明
        </button>
        {!isHarmonyOS && (
          <button type="button" onClick={onShowBackup}>
            <HardDrive size={14} />
            备份数据
          </button>
        )}
        <button type="button" onClick={onShowAboutProject}>
          <Github size={14} />
          关于项目
        </button>
        {onShowFfmpeg && (
          <button type="button" onClick={onShowFfmpeg}>
            <Film size={14} />
            ffmpeg 管理
          </button>
        )}
        <button type="button" onClick={onClearCache}>
          <Trash2 size={14} />
          清除缓存
        </button>
        {onShowReset && (
          <button type="button" onClick={onShowReset} style={{ color: '#e53935' }}>
            <RotateCcw size={14} />
            恢复初始设置
          </button>
        )}
        {cacheMsg && <span className="settings-hint">{cacheMsg}</span>}
        {updateStatus && <span>{updateStatus}</span>}
      </div>
      {rustPrompt && (
        <div className="settings-rust-prompt">
          <span className="settings-rust-prompt__text">
            <Sparkles size={14} />
            已有 Rust 版本{rustPrompt.version ? ` v${rustPrompt.version}` : ''}，更轻量，可前往 GitHub 下载
          </span>
          <div className="settings-rust-prompt__actions">
            <button type="button" onClick={onOpenRustDownload}>
              前往 GitHub 下载
            </button>
            <button type="button" className="settings-rust-prompt__dismiss" onClick={onDismissRustPrompt}>
              不再提示
            </button>
          </div>
        </div>
      )}
    </SettingsGroup>
  )
}
