/**
 * v1.4.20：设置页「关于」分组。
 *
 * 从 Settings.tsx 抽出：CI 在 Windows 上以 CRLF 检出（每行多 1 字节），
 * 原文件在 LF 下刚好 <72KB、CRLF 下 72.45KB 触发体积守卫；抽出本分组留出余量。
 */
import { Info, RefreshCw, BookOpen, HardDrive, Github, Trash2, Settings as SettingsIcon, Film } from 'lucide-react'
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
  onShowAboutProject: () => void
  /** 按需版（managed）才传入：含 ffmpeg 的版本不显示「ffmpeg 管理」入口 */
  onShowFfmpeg?: () => void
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
  onShowAboutProject,
  onShowFfmpeg,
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
        {cacheMsg && <span className="settings-hint">{cacheMsg}</span>}
        {updateStatus && <span>{updateStatus}</span>}
      </div>
    </SettingsGroup>
  )
}
