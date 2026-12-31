/**
 * v1.4.20：设置页的「MCP 接入」与「启动与引导」两个板块。
 *
 * 从 Settings.tsx 抽出来，避免主文件涨回 72KB 体积守卫线以上；
 * 两个板块都是自带状态的小组件（MCP 状态 / 发现配置、开机自启是否已注册）。
 */
import { useEffect, useRef, useState } from 'react'
import { Plug, Power, Copy, Check, BookOpen, PanelTop } from 'lucide-react'
import { platform } from '@/platform'
import { useAppSettings } from '@/hooks/useAppSettings'
import { useModalFocus } from '@/hooks/useModalFocus'
import { SettingsGroup, SettingsRow, StyledSelect, ToggleSwitch } from '@/pages/settingsControls'

/** v1.4.20 修订：手动配置 JSON 从设置页内联块收进弹窗，减少右栏高度（MCP 分组 686 → 407px）。 */
function McpConfigModal({ configJson, onClose }: { configJson: string; onClose: () => void }) {
  const dialogRef = useModalFocus<HTMLDivElement>(onClose)
  return (
    <div className="ai-sheet-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="ai-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="MCP 手动配置"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ai-sheet__head">
          <strong>MCP 手动配置</strong>
          <button type="button" className="ai-sheet__close" onClick={onClose} aria-label="关闭">×</button>
        </div>
        <div className="ai-sheet__body">
          <p className="ai-sheet__hint">粘贴到 Agent 的 mcpServers 配置里；需要环境变量 ELECTRON_RUN_AS_NODE=1 与 BILIMUSIC_MCP_ENDPOINT</p>
          <pre className="mcp-config">{configJson}</pre>
        </div>
      </div>
    </div>
  )
}

export function McpAccessGroup() {
  const { settings, setAppSettings } = useAppSettings()
  const [mcpStatus, setMcpStatus] = useState<{ running: boolean; port: number; toolCount: number; endpointFile: string; error?: string } | null>(null)
  const [mcpConfig, setMcpConfig] = useState<{ configJson: string; prompt: string } | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  // 快速连点开关时，用请求序号丢弃陈旧响应（否则旧 ON 的失败回滚会把最后一次 ON 关掉）
  const mcpReqSeq = useRef(0)

  useEffect(() => {
    platform.mcp?.status().then((s) => setMcpStatus(s)).catch(() => {})
    platform.mcp?.getConfig().then((c) => setMcpConfig(c)).catch(() => {})
  }, [])

  if (!platform.mcp) return null

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1800)
    } catch {
      setCopiedKey('error')
    }
  }
  const toggleMcp = async () => {
    const next = !settings.mcpEnabled
    const seq = ++mcpReqSeq.current
    setAppSettings({ mcpEnabled: next })
    try {
      const st = await platform.mcp?.configure(next)
      if (seq !== mcpReqSeq.current) return // 已有更新的开关操作，忽略本次结果
      if (!st) return
      if (next && !st.running) {
        // 启动失败：回滚开关，避免设置显示「已开启」而服务实际未起
        setAppSettings({ mcpEnabled: false })
        setMcpStatus({ ...st, error: st.error || 'MCP 服务未能启动' })
        return
      }
      setMcpStatus(st)
    } catch (err) {
      if (seq !== mcpReqSeq.current) return
      setAppSettings({ mcpEnabled: false })
      setMcpStatus({ running: false, port: 0, toolCount: 0, endpointFile: '', error: '启动 MCP 服务失败：' + (err instanceof Error ? err.message : String(err)) })
    }
  }

  return (
    <>
    <SettingsGroup title="MCP 接入" icon={<Plug size={20} />}>
      <SettingsRow label="外部 Agent 接入" description="开启后，Codex / DSH / Claude Code / WorkBuddy 等外部 Agent 可通过 MCP 调用播放控制、歌单、下载、Wiki 等能力">
        <ToggleSwitch checked={settings.mcpEnabled} onChange={toggleMcp} />
      </SettingsRow>
      <SettingsRow label="服务状态" description={mcpStatus?.error || (mcpStatus?.running ? `127.0.0.1:${mcpStatus.port} · ${mcpStatus.toolCount} 个工具 · 仅本机可访问` : '未开启（打开上方开关后启动）')}>
        <span className={`mcp-status${mcpStatus?.running ? ' mcp-status--on' : ''}`}>{mcpStatus?.running ? '运行中' : '未开启'}</span>
      </SettingsRow>
      <SettingsRow label="一键接入提示词" description="复制后直接粘贴给桌面 Agent，由它完成 MCP 配置；完整 JSON 可点「查看手动配置」" stacked>
        <div className="settings-actions">
          <button type="button" onClick={() => mcpConfig && copyText('prompt', mcpConfig.prompt)}>
            {copiedKey === 'prompt' ? <Check size={14} /> : <Copy size={14} />}
            {copiedKey === 'prompt' ? '已复制' : '复制接入提示词'}
          </button>
          <button type="button" onClick={() => mcpConfig && copyText('config', mcpConfig.configJson)}>
            {copiedKey === 'config' ? <Check size={14} /> : <Copy size={14} />}
            {copiedKey === 'config' ? '已复制' : '复制手动配置'}
          </button>
          <button type="button" disabled={!mcpConfig} onClick={() => setConfigOpen(true)}>查看手动配置</button>
        </div>
      </SettingsRow>
      <SettingsRow label="允许需确认操作" description="删除歌单、导出 MV 等动作默认拒绝；打开后外部 Agent 才可执行">
        <ToggleSwitch checked={settings.mcpAllowConfirm} onChange={() => setAppSettings({ mcpAllowConfirm: !settings.mcpAllowConfirm })} />
      </SettingsRow>
    </SettingsGroup>
    {configOpen && mcpConfig && <McpConfigModal configJson={mcpConfig.configJson} onClose={() => setConfigOpen(false)} />}
    </>
  )
}

export function StartupGuideGroup({ onShowOnboarding }: { onShowOnboarding: () => void }) {
  const [autoStart, setAutoStart] = useState<boolean | null>(null)
  // v1.4.20 修订：注册计划任务需要起一次 PowerShell（约 1 秒），期间禁用开关并提示「设置中…」，
  // 避免用户以为没点上而反复点击；失败后恢复可点击，便于重试。
  const [autoBusy, setAutoBusy] = useState(false)
  const [autoErr, setAutoErr] = useState('')
  const canAutoStart = !!platform.autoStart

  useEffect(() => {
    if (!platform.autoStart) return
    platform.autoStart.get().then((r) => setAutoStart(r.enabled)).catch((err) => {
      setAutoStart(false)
      setAutoErr('读取开机自启状态失败：' + (err instanceof Error ? err.message : String(err)))
    })
  }, [])

  const toggleAutoStart = async () => {
    if (!platform.autoStart || autoBusy || autoStart === null) return
    const next = !autoStart
    setAutoBusy(true)
    setAutoErr('')
    try {
      const r = await platform.autoStart.set(next)
      if (r) {
        setAutoStart(r.enabled)
        setAutoErr(r.ok ? '' : (r.error || '设置开机自启失败'))
      } else {
        setAutoErr('设置开机自启失败：主进程未返回结果')
      }
    } catch (err) {
      setAutoErr('设置开机自启失败：' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setAutoBusy(false)
    }
  }

  // 注意：整个分组不能因为缺少 autoStart 能力而隐藏——「新手引导」在非 Electron 平台也必须能重开
  return (
    <SettingsGroup title="启动与引导" icon={<Power size={20} />} className="settings-span">
      {canAutoStart && (
        <SettingsRow label="开机自启" description={autoErr ? '⚠ ' + autoErr : '使用系统计划任务（Windows 计划任务 / Linux XDG 自启 / macOS 登录项）自动启动 BiliMusic'}>
          {autoStart === null ? <span className="mcp-status">读取中…</span> : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {autoBusy && <span className="mcp-status">设置中…</span>}
              <ToggleSwitch checked={!!autoStart} disabled={autoBusy} onChange={toggleAutoStart} />
            </div>
          )}
        </SettingsRow>
      )}
      <SettingsRow label="新手引导" description="简短介绍搜索、桌面歌词、AI 与 MCP 入口，随时可以重看">
        <div className="settings-actions">
          <button type="button" onClick={onShowOnboarding}>
            <BookOpen size={14} />
            重新查看新手引导
          </button>
        </div>
      </SettingsRow>
    </SettingsGroup>
  )
}

/**
 * v1.5.2：Linux（Rust 版）托盘交互样式。
 *
 * 仅当 shim 暴露 platform.tray.setStyle（Linux Rust 版）时显示；Electron 版与其它平台隐藏。
 * - 统一弹窗：不挂原生菜单，双击托盘图标（或按中键）打开自绘托盘面板；
 * - 系统原生菜单：单击托盘图标弹出系统菜单（菜单首项也可打开统一弹窗）。
 */
const TRAY_STYLE_UNIFIED = '统一弹窗（双击托盘图标）'
const TRAY_STYLE_NATIVE = '系统原生菜单（单击）'

export function TrayStyleGroup() {
  const { settings, setAppSettings } = useAppSettings()
  const setStyle = platform.tray?.setStyle
  if (!setStyle) return null
  const current: 'unified' | 'native' = settings.trayStyle === 'native' ? 'native' : 'unified'
  const choose = (label: string) => {
    const next: 'unified' | 'native' = label === TRAY_STYLE_NATIVE ? 'native' : 'unified'
    setAppSettings({ trayStyle: next })
    setStyle(next).catch(() => {})
  }
  return (
    <SettingsGroup title="托盘" icon={<PanelTop size={20} />} className="settings-span">
      <SettingsRow
        label="托盘交互样式"
        description="统一弹窗：Linux 上双击托盘图标（或按中键）打开自绘托盘面板；系统原生菜单：单击托盘图标弹出系统菜单"
      >
        <StyledSelect
          value={current === 'native' ? TRAY_STYLE_NATIVE : TRAY_STYLE_UNIFIED}
          onChange={choose}
          options={[TRAY_STYLE_UNIFIED, TRAY_STYLE_NATIVE]}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}
