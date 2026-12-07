import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Cloud,
  CloudDownload,
  Sparkles,
  CloudUpload,
  FileDown,
  FileUp,
  Download,
  FolderOpen,
  HardDrive,
  Github,
  Info,
  LogIn,
  LogOut,
  Monitor,
  Moon,
  Music2,
  Palette,
  RefreshCw,
  Settings as SettingsIcon,
  Sun,
  Trash2,
  UserRound,
  BookOpen,
  AlignLeft,
} from 'lucide-react'
import { ActionButton, MusicHero, MusicPageShell, MusicSection } from '@/components/AppleMusicPage'
import HelpModal from '@/components/HelpModal'
import BackupModal from '@/components/BackupModal'
import FontSelect from '@/components/FontSelect'
import ColorField from '@/components/ColorField'
import AiPlaylistPanel from '@/components/AiPlaylistPanel'
import AiPortraitPanel from '@/components/AiPortraitPanel'
import AiSettingsSheet, { type AiSettingsTab } from '@/components/AiSettingsSheet'
import { useTheme } from '@/hooks/useTheme'
import { useAppSettings } from '@/hooks/useAppSettings'
import { selectDownloadFolder } from '@/services/api'
import { isMvExportSupported } from '@/services/mvExport'
import { AI_PRESETS, aiUnsupportedReason, getAiConfig, isAiSupported, saveAiConfig, testAiConnection } from '@/services/ai'
import { clearUsage, estimateCostYuan, formatUsage, loadUsage } from '@/services/aiUsage'
import { FALLBACK_MODELS, fetchModelOptions, hostOf, type ModelOption } from '@/services/aiModels'
import AiConfigSheet, { type AiSourceTab } from '@/components/AiConfigSheet'
import EqualizerSheet, { eqPresetLabel } from '@/components/EqualizerSheet'
import WorkBuddyPane from '@/components/WorkBuddyPane'
import { forgetApi, labelFromUrl, rememberApi } from '@/services/aiApiMemory'
import type { AiSettings } from '@/types'
import { platform, isNativeApp } from '@/platform'
import { usePlayer, useSleepRemainingText, formatMediaKeyName } from '@/contexts/PlayerContext'
import { SLEEP_PRESET_MINUTES } from '@/utils/sleepTimer'
import { useAuth } from '@/contexts/AuthContext'
import { clearPlayStats, createPlaylistsExport, importPlaylistsFromText } from '@/utils/storage'
import { runSync, forceUpload, forceDownload, getLastSync, SYNC_STATE_EVENT, WEBDAV_CONFIGURED_EVENT, type SyncResult } from '@/utils/sync'
import { clearNonCriticalCache } from '@/utils/safeStorage'
import type { AppSettings, DownloadFormat, SidebarState, ThemeMode } from '@/types'
import { BUILTIN_THEMES, getPreset } from '@/theme/tokens'
import { currentResolvedMode } from '@/theme/apply'
import { MAX_LYRIC_PRESETS, MAX_PRESET_NAME_LENGTH, applyPresetToPatch, findPreset, presetFromSettings, removePreset, upsertPreset } from '@/theme/lyricPresets'

// v1.4.9-pre1：设置页内共用的胶囊按钮 / 预设输入框样式
const chipButtonStyle = {
  padding: '4px 10px',
  borderRadius: 999,
  border: '1px solid var(--glass-border)',
  background: 'transparent',
  color: 'var(--color-foreground)',
  fontSize: 12,
  cursor: 'pointer',
}
const presetInputStyle = {
  width: 110,
  padding: '4px 8px',
  borderRadius: 'var(--radius-sm)',
  border: '1px solid var(--glass-border)',
  background: 'var(--glass-bg)',
  color: 'var(--color-foreground)',
  fontSize: 12,
}

export default function Settings() {
  const { mode, setMode } = useTheme()
  const { settings, setAppSettings } = useAppSettings()
  const { isLoggedIn, username, avatar, logout, setShowLogin } = useAuth()
  // v1.4.8-pre1 睡眠定时：与 PlayerBar 弹层共用 PlayerContext 接口
  const {
    sleepEndsAt,
    sleepAfterCurrent,
    startSleepCountdown,
    startSleepAfterCurrent,
    cancelSleepTimer,
    mediaKeysStatus,
  } = usePlayer()
  const sleepRemaining = useSleepRemainingText()
  const sleepActive = sleepEndsAt !== null || sleepAfterCurrent
  const importInputRef = useRef<HTMLInputElement | null>(null)
  const [playlistTransferMessage, setPlaylistTransferMessage] = useState('')
  // v1.4.9-pre1 歌词窗样式预设：输入名、操作提示、当前主题基色
  const [lyricPresetName, setLyricPresetName] = useState('')
  const [lyricPresetMessage, setLyricPresetMessage] = useState('')
  const themePreset = getPreset(settings.themeId)
  const themeSeed = currentResolvedMode() === 'dark' ? themePreset.dark : themePreset.light
  const hasSeedOverride = Boolean(
    settings.themeSeedOverride.primary || settings.themeSeedOverride.secondary || settings.themeSeedOverride.accent,
  )

  const saveLyricPreset = () => {
    const preset = presetFromSettings(settings, lyricPresetName)
    setAppSettings({ lyricPresets: upsertPreset(settings.lyricPresets, preset) })
    setLyricPresetName('')
    setLyricPresetMessage(`已保存「${preset.name}」`)
  }

  const applyLyricPreset = (id: string) => {
    const preset = findPreset(settings.lyricPresets, id)
    if (!preset) return
    setAppSettings(applyPresetToPatch(preset))
    setLyricPresetMessage(`已应用「${preset.name}」`)
  }

  const deleteLyricPreset = (id: string) => {
    const preset = findPreset(settings.lyricPresets, id)
    setAppSettings({ lyricPresets: removePreset(settings.lyricPresets, id) })
    setLyricPresetMessage(preset ? `已删除「${preset.name}」` : '')
  }
  const [appVersion, setAppVersion] = useState('1.0.0')

  // v1.4.11-pre3 AI 底座：Provider 配置（密钥存主进程，经 safeStorage 加密落盘）
  const [aiConfig, setAiConfig] = useState<AiSettings>({
    baseUrl: '', model: '', apiKey: '', proxyMode: 'system', proxyUrl: '',
    recommendMode: 'click', userProfile: { text: '', updatedAt: '' }, persona: '',
  })
  const [aiMessage, setAiMessage] = useState('')
  const [aiTesting, setAiTesting] = useState(false)

  // v1.4.13-pre1 用户画像：外部文件编辑 + 学习记录
  const [profileMessage, setProfileMessage] = useState('')

  // v1.4.13-pre1 AI 用量统计（本地，估算值）
  const [usageText, setUsageText] = useState(() => formatUsage(loadUsage()))

  // v1.4.13-pre4 模型下拉：优先从 /models 拉取，失败回落内置表
  const [modelOptions, setModelOptions] = useState<ModelOption[]>(() => FALLBACK_MODELS[hostOf('https://api.deepseek.com')] || [])
  const [modelSource, setModelSource] = useState('')
  /** 是否处于「自定义模型名」模式（下拉里选不到时手填） */
  const [customModel, setCustomModel] = useState(false)
  /* v1.4.13-pre12：WorkBuddy 面板已并入 AI 配置面板，不再有独立弹窗状态 */
  /** v1.4.13-pre11 AI 配置二级菜单 */
  const [aiSheetOpen, setAiSheetOpen] = useState(false)
  /** 二级菜单当前分页：直连 / WorkBuddy 中国版 / WorkBuddy 国际版 */
  const [aiTab, setAiTab] = useState<AiSourceTab>('direct')
  /**
   * v1.4.14-pre4「AI 助手」设置抽屉。
   *
   * 与上面 aiSheetOpen（连接来源三页）是两个抽屉：这里放配置分区
   * （推荐 / 画像 / 清洗 / 连接），连接分区里再进上面那个。
   * 拆成两层而不是硬塞进一个抽屉，是因为连接面板本身已有三页，
   * 再叠四页会变成七页一排，比原来的行数问题更难用。
   */
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false)
  const [aiSettingsTab, setAiSettingsTab] = useState<AiSettingsTab>('recommend')
  /**
   * v1.4.15-pre1「均衡器」设置抽屉。
   *
   * 十根柱子 + 九个预设 + 总开关放进抽屉，分组里只留一行入口：
   * 抽屉内容约占 320px，直接铺进「播放」会让那一组从 4 行涨到 5 行还撑高整栏。
   * 与 AI 配置同一范式——配置进抽屉，组里只留状态摘要与入口。
   */
  const [eqSheetOpen, setEqSheetOpen] = useState(false)
  /** 清除播放统计后自增，通知听歌画像面板重置已生成的结果 */
  const [playStatsResetSignal, setPlayStatsResetSignal] = useState(0)
  /** 抽屉里「清除播放统计」的反馈文案 */
  const [playStatsMessage, setPlayStatsMessage] = useState('')
  /**
   * 刷新模型列表。
   *
   * v1.4.13-pre7：接受可选的 baseUrl/model 覆盖。
   * 切换预设时 state 还没更新完，直接用旧 aiConfig 去拉会拿到上一个服务商的列表，
   * 所以由调用方把目标预设传进来。
   */
  const refreshModels = async (overrideBaseUrl?: string, overrideModel?: string) => {
    setModelSource('拉取中…')
    const cfg: AiSettings = overrideBaseUrl === undefined
      ? aiConfig
      : { ...aiConfig, baseUrl: overrideBaseUrl, model: overrideModel ?? aiConfig.model }
    const r = await fetchModelOptions(cfg)
    setModelOptions(r.models)
    setModelSource(r.fromApi ? '已从接口拉取' : '接口不可用，用内置列表')
  }

  const openProfile = async () => {
    const cap = platform.userProfile
    if (!cap) { setProfileMessage('当前平台不支持'); return }
    const r = await cap.open()
    setProfileMessage(r.ok ? '已用系统编辑器打开画像文件，保存后即刻生效' : (r.message || '打开失败'))
  }
  const revealProfile = async () => {
    const cap = platform.userProfile
    if (!cap) return
    const r = await cap.reveal()
    setProfileMessage(r.ok ? '已在文件管理器中定位画像文件' : (r.message || '定位失败'))
  }
  const applyLearned = async () => {
    const cap = platform.userProfile
    if (!cap) return
    const r = await cap.applyLearned()
    setProfileMessage(r.message)
  }
  const clearLearned = async () => {
    const cap = platform.userProfile
    if (!cap) return
    await cap.clearLearned()
    setProfileMessage('已清除学习记录（不影响你手写的画像）')
  }

  useEffect(() => {
    if (!isAiSupported()) return
    void getAiConfig().then((c) => { setAiConfig(c); aiLoadedRef.current = true }).catch(() => {})
  }, [])

  /**
   * 配置变化即保存（300ms 防抖）。
   *
   * 用「首次加载完成」闸门跳过挂载时的那一次，避免把默认值写回去覆盖已存配置。
   */
  const aiLoadedRef = useRef(false)
  const aiSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 最近一次尚未落盘的配置；卸载时用它补写 */
  const aiPendingRef = useRef<AiSettings | null>(null)
  useEffect(() => {
    if (!isAiSupported()) return
    if (!aiLoadedRef.current) return
    /*
     * v1.4.13-pre8：去掉 300ms 防抖，改为立即落盘。
     *
     * 防抖在这里换不来任何好处（写的是一个几百字节的 json），却制造了一个
     * 真实的时间窗口：用户改完下拉立刻切页，那一次改动就可能没写进去。
     * 之前两版都在这个窗口上打补丁（补写、卸载兜底），都不如直接不引入窗口。
     * 连点下拉最多多写几次盘，代价可以忽略。
     */
    if (aiSaveTimer.current) clearTimeout(aiSaveTimer.current)
    aiPendingRef.current = null
    void saveAiConfig(aiConfig).catch((err) => {
      setAiMessage(err instanceof Error ? err.message : String(err))
    })
  }, [aiConfig])

  /*
   * v1.4.13-pre7：卸载时把未落盘的改动补写掉。
   *
   * 这是「推荐方式改了不生效」的最后一块拼图：防抖 300ms，而用户改完下拉
   * 往往立刻切到别的页面——组件卸载时 cleanup 只 clearTimeout，那一次改动
   * 就永远没写进主进程。发现页读的是主进程里的已存配置，于是看起来「没生效」。
   */
  useEffect(() => {
    return () => {
      const pending = aiPendingRef.current
      if (!pending) return
      aiPendingRef.current = null
      void saveAiConfig(pending).catch(() => {})
    }
  }, [])

  /**
   * 改配置。
   *
   * v1.4.13-pre4 修 bug：原实现只 setState 不落盘，导致「改推荐方式 → 回发现页无效 →
   * 再回设置又变回默认」——因为发现页读的是主进程里的已存配置，而设置页改的只是本地状态。
   * 现在凡是走这个函数都立即持久化（防抖合并，避免连点下拉反复写盘）。
   */
  /**
   * 改配置：只更新本地 state，**保存交给下方 useEffect**。
   *
   * v1.4.13-pre4 二次修正：上一版把 setTimeout 与 setAiMessage 写在 setAiConfig 的
   * 更新函数里——那是 React 要求纯函数的副作用位置，StrictMode 双调用/并发渲染下
   * 定时器会被清掉或重复注册，导致「改了没存」。
   */
  /**
   * 预设下拉当前应显示的 id。
   *
   * v1.4.13-pre7：不能只按 baseUrl 反查——WorkBuddy 的 baseUrl 是空串，
   * 空串既等于「自定义」也匹配不到任何预设，于是选了 WorkBuddy 之后
   * 下拉回显成「自定义」，看起来像登录丢了。来源为 workbuddy 时直接返回它。
   */
  const currentPresetId =
    aiConfig.source === 'workbuddy'
      ? 'workbuddy'
      : /*
         * v1.4.13-pre8：必须排除 WorkBuddy 预设。
         * 它的 baseUrl 是空串，而「自定义」也表现为空地址——不排除的话，
         * 选「自定义」会被反查成 WorkBuddy（用户看到的「选自定义就变成 Workbuddy」）。
         */
        (AI_PRESETS.find((p) => p.id !== 'workbuddy' && p.baseUrl && p.baseUrl === aiConfig.baseUrl)?.id || '')

  const patchAiConfig = (patch: Partial<AiSettings>) => {
    setAiConfig((c) => ({ ...c, ...patch }))
  }

  const persistAiConfig = async (next: AiSettings) => {
    try {
      await saveAiConfig(next)
      setAiMessage('已保存')
    } catch (err) {
      setAiMessage(err instanceof Error ? err.message : String(err))
    }
  }

  const runAiTest = async () => {
    setAiTesting(true)
    setAiMessage('测试中…')
    try {
      // 先落盘再测：代理由主进程按已存配置下发，不保存就测的是旧代理
      await saveAiConfig(aiConfig)
      const r = await testAiConnection(aiConfig)
      setAiMessage(r.message)
    } catch (err) {
      setAiMessage(err instanceof Error ? err.message : String(err))
    } finally {
      setAiTesting(false)
    }
  }

  /*
   * v1.4.14-pre4 抽屉入口行的摘要。
   *
   * 配置收进抽屉后，分组里这一行是用户唯一能看见 AI 配置状态的地方，
   * 所以它要同时回答「当前用什么模型」和「推荐怎么触发」两个高频问题，
   * 而不是只写一句「打开设置」。
   */
  const aiConnectSummary = aiConfig.source === 'workbuddy'
    ? '当前：WorkBuddy ' + (aiConfig.wbRegion === 'global' ? '国际版' : '中国版')
      + ' · ' + (aiConfig.wbModel || '未选模型')
    : aiConfig.baseUrl
      ? '当前：' + labelFromUrl(aiConfig.baseUrl) + ' · ' + (aiConfig.model || '未选模型')
      : '尚未配置；进「连接」分区选择服务'
  const recommendModeLabel = aiConfig.recommendMode === 'auto'
    ? '自动推荐'
    : aiConfig.recommendMode === 'off' ? '不推荐' : '点击后推荐'
  const aiSettingsSummary = aiConnectSummary + ' · ' + recommendModeLabel

  /** 清除播放统计：抽屉里触发，分组里的画像结果也要一并清掉 */
  const clearPlayStatsAndReset = () => {
    clearPlayStats()
    setPlayStatsResetSignal((n) => n + 1)
    setPlayStatsMessage('已清除播放统计')
  }

  const [updateStatus, setUpdateStatus] = useState('')
  const [updateAction, setUpdateAction] = useState<'restart' | 'reload' | null>(null)
  const [cacheMsg, setCacheMsg] = useState('')
  const [showHelp, setShowHelp] = useState(false)
  const [showBackup, setShowBackup] = useState(false)
  // 鸿蒙端不提供更新能力，仅展示版本号
  const isHarmonyOS = platform.runtime?.platform === 'openharmony'

  useEffect(() => {
    platform.updater?.getAppVersion?.()?.then((v) => {
      if (v) setAppVersion(v)
    })
    return platform.updater?.onUpdaterEvent?.((event) => {
      switch (event.type) {
        case 'checking':
          setUpdateStatus('正在检查更新…'); setUpdateAction(null); break
        case 'up-to-date':
          setUpdateStatus(`已是最新版本（v${event.version}）`); setUpdateAction(null); break
        case 'available':
          setUpdateStatus(`发现新版本 v${event.version}，正在下载…`); setUpdateAction(null); break
        case 'progress':
          setUpdateStatus(`正在下载更新… ${event.percent}%`); break
        case 'downloaded':
          setUpdateStatus(`新版本 v${event.version} 已下载`); setUpdateAction('restart'); break
        case 'manual':
          setUpdateStatus('已打开下载页，请手动下载最新版本'); setUpdateAction(null); break
        case 'renderer-available':
          setUpdateStatus(`发现界面更新 v${event.version}，正在下载…`); setUpdateAction(null); break
        case 'renderer-progress':
          setUpdateStatus(`正在下载界面更新… ${event.percent}%`); break
        case 'renderer-ready-to-apply':
          setUpdateStatus(`界面更新 v${event.version} 已就绪`); setUpdateAction('reload'); break
        /*
         * v1.4.14-pre1 修复「OTA 热重载后版本号不更新」：
         * 版本号原本只在挂载时拉一次 app:get-version，而 OTA 只替换渲染层、
         * 不改外壳版本。这里收到主进程推来的生效版本就立即刷新显示。
         */
        case 'version-changed':
          setAppVersion(event.version); break
        case 'error':
          setUpdateStatus(`检查更新失败：${event.message}`); setUpdateAction(null); break
      }
    })
  }, [])

  const checkUpdate = () => {
    setUpdateStatus('正在检查更新…')
    setUpdateAction(null)
    platform.updater?.checkForUpdate?.()
  }
  const runUpdateAction = () => {
    if (updateAction === 'restart') platform.updater?.quitAndInstall?.()
    else if (updateAction === 'reload') platform.updater?.applyRendererUpdate?.()
  }

  // ===== 云同步（WebDAV）=====
  const [davUrl, setDavUrl] = useState('')
  const [davUser, setDavUser] = useState('')
  const [davPass, setDavPass] = useState('')
  const [davConfigured, setDavConfigured] = useState(false)
  const [syncMessage, setSyncMessage] = useState('')
  const [syncBusy, setSyncBusy] = useState(false)
  const [lastSync, setLastSync] = useState(getLastSync())

  useEffect(() => {
    platform.webdavConfig?.getWebdavConfig?.().then((c) => {
      if (c?.configured) {
        setDavUrl(c.url)
        setDavUser(c.username)
        setDavConfigured(true)
      }
    })
    const onSyncState = () => setLastSync(getLastSync())
    window.addEventListener(SYNC_STATE_EVENT, onSyncState)
    return () => window.removeEventListener(SYNC_STATE_EVENT, onSyncState)
  }, [])

  const persistWebdav = async (): Promise<boolean> => {
    if (!davUrl.trim() || !davUser.trim()) {
      setSyncMessage('请填写 WebDAV 地址和账号')
      return false
    }
    // 密码留空表示沿用已保存的密码（主进程处理）
    await platform.webdavConfig?.configureWebdav?.({ url: davUrl.trim(), username: davUser.trim(), password: davPass })
    setDavConfigured(true)
    setDavPass('')
    window.dispatchEvent(new CustomEvent(WEBDAV_CONFIGURED_EVENT)) // 通知 useAutoSync 启用
    return true
  }
  const handleSaveWebdav = async () => {
    if (await persistWebdav()) setSyncMessage('配置已保存')
  }
  const handleTestWebdav = async () => {
    if (!(await persistWebdav())) return
    setSyncMessage('正在测试连接…')
    const r = await platform.webdavConfig?.testWebdav?.()
    setSyncMessage(r?.message || '测试失败')
  }
  const runSyncTask = async (task: () => Promise<SyncResult>, busyText: string) => {
    if (!davConfigured) {
      setSyncMessage('请先配置并保存 WebDAV')
      return
    }
    setSyncBusy(true)
    setSyncMessage(busyText)
    const r = await task()
    setSyncMessage(r.message)
    setSyncBusy(false)
  }

  const changeDownloadDir = async () => {
    const dir = await selectDownloadFolder()
    if (dir) setAppSettings({ downloadDir: dir })
  }

  const exportPlaylists = () => {
    const payload = createPlaylistsExport()
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `bilimusic-playlists-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    URL.revokeObjectURL(url)
    setPlaylistTransferMessage(`已导出 ${payload.playlists.length} 个歌单`)
  }

  const importPlaylists = async (file?: File) => {
    if (!file) return
    try {
      const result = importPlaylistsFromText(await file.text())
      setPlaylistTransferMessage(`已导入 ${result.imported} 个歌单${result.skipped ? `，跳过 ${result.skipped} 个无效项目` : ''}`)
    } catch (error) {
      setPlaylistTransferMessage(error instanceof Error ? error.message : '导入失败，请检查文件格式')
    } finally {
      if (importInputRef.current) importInputRef.current.value = ''
    }
  }

  return (
    <>
    <MusicPageShell>
      <MusicHero
        eyebrow="Preferences"
        title="设置"
        subtitle="整理外观、播放、下载和账号，让每一次打开都保持熟悉的节奏。"
        tone="red"
        action={(
          isLoggedIn ? (
            <ActionButton tone="subtle" onClick={logout}>
              <LogOut size={16} />
              退出登录
            </ActionButton>
          ) : (
            <ActionButton onClick={() => setShowLogin(true)}>
              <LogIn size={16} />
              扫码登录
            </ActionButton>
          )
        )}
      />

      {/*
        v1.4.9-pre4 修正：两栏按「真实渲染高度」配平，不再按行数。
        上一版数行数（左 13 / 右 16）看似均衡，实际左栏矮 400px 以上——因为
        歌单云同步的输入框行、睡眠定时与样式预设的 stacked 行都比普通开关行高得多。

        实测各板块估算高度：外观 516 / 播放 398 / 播放页 300 / 下载 596 /
        桌面歌词 570 / 歌单云同步 488 / 歌单迁移 180。
        穷举所有分法后取语义与均衡兼顾的一组：
          左栏 = 外观 516 + 播放 398 + 桌面歌词 570 = 1484
          右栏 = 播放页 300 + 下载 596 + 云同步 488 + 迁移 180 = 1564
        差值 80px（约 5%），且语义成组：左＝全局外观与播放行为，右＝页面/下载/数据。
      */}
      <div className="settings-grid">
        <div className="settings-column">


        
          <SettingsGroup title="外观" icon={<Palette size={20} />}>
            <SettingsRow label="主题模式">
              <SegmentedControl
                options={[
                  { value: 'light' as ThemeMode, label: '浅色', icon: <Sun size={14} /> },
                  { value: 'dark' as ThemeMode, label: '深色', icon: <Moon size={14} /> },
                  { value: 'system' as ThemeMode, label: '系统', icon: <Monitor size={14} /> },
                ]}
                value={mode}
                onChange={setMode}
              />
            </SettingsRow>
            <SettingsRow label="主题配色" description="更换整体品牌色；明暗由上方主题模式决定">
              <StyledSelect
                value={themePreset.name}
                onChange={(name) => {
                  const preset = BUILTIN_THEMES.find(t => t.name === name)
                  if (preset) setAppSettings({ themeId: preset.id, themeSeedOverride: {} })
                }}
                options={BUILTIN_THEMES.map(t => t.name)}
              />
            </SettingsRow>
            <SettingsRow label="自定义基色" description="在所选主题上覆盖主色 / 辅助色 / 点缀色，重置即回主题原色">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <ColorField value={settings.themeSeedOverride.primary || themeSeed.primary} onChange={(primary) => setAppSettings({ themeSeedOverride: { ...settings.themeSeedOverride, primary } })} title="主色" />
                <ColorField value={settings.themeSeedOverride.secondary || themeSeed.secondary} onChange={(secondary) => setAppSettings({ themeSeedOverride: { ...settings.themeSeedOverride, secondary } })} title="辅助色" />
                <ColorField value={settings.themeSeedOverride.accent || themeSeed.accent} onChange={(accent) => setAppSettings({ themeSeedOverride: { ...settings.themeSeedOverride, accent } })} title="点缀色" />
                {hasSeedOverride && (
                  <button type="button" onClick={() => setAppSettings({ themeSeedOverride: {} })} style={chipButtonStyle}>重置</button>
                )}
              </div>
            </SettingsRow>
            <SettingsRow label="侧边栏">
              <SegmentedControl
                options={[
                  { value: 'expanded' as SidebarState, label: '展开' },
                  { value: 'collapsed' as SidebarState, label: '折叠' },
                  { value: 'auto' as SidebarState, label: '自动' },
                ]}
                value={settings.sidebarState}
                onChange={(sidebarState) => setAppSettings({ sidebarState })}
              />
            </SettingsRow>
            <SettingsRow label="标题栏与播放条字体" description="主窗口信息区（播放条歌曲名/歌手）使用的字体">
              <FontSelect value={settings.titleFontFamily} onChange={(titleFontFamily) => setAppSettings({ titleFontFamily })} />
            </SettingsRow>
            <SettingsRow label="播放页歌词字体" description="播放页歌词使用的字体">
              <FontSelect value={settings.playerLyricFontFamily} onChange={(playerLyricFontFamily) => setAppSettings({ playerLyricFontFamily })} />
            </SettingsRow>
          </SettingsGroup>

          {/* v1.4.9-pre4 板块拆分：「播放」原含 13 行（音质/自动播放/可视化/媒体键/睡眠定时/
              歌词显示/歌词双语/桌面歌词配色字号粗细字体/样式预设），既过长又与「外观」挤在同一列
              造成左右失衡。现按功能语义拆成三个板块：
              - 播放：核心播放行为（音质、自动播放、全局媒体键、睡眠定时）
              - 播放页：播放页本身的显示项（可视化、歌词显示、歌词双语）
              - 桌面歌词：歌词窗外观（配色、字号、粗细、字体、样式预设）
              拆分后左栏 外观6+播放4+播放页3=13 行，右栏 下载10+桌面歌词6=16 行，两侧接近。 */}
          <SettingsGroup title="播放" icon={<Music2 size={20} />}>
            <SettingsRow label="音质">
              <StyledSelect
                value={settings.playQuality}
                onChange={(playQuality) => setAppSettings({ playQuality: playQuality as AppSettings['playQuality'] })}
                options={['标准', '高品质', '无损']}
              />
            </SettingsRow>
            {/*
              v1.4.15-pre1 均衡器入口。
              十根柱子不进分组：一组上限 7 行，而均衡器本体占 300px 以上，
              铺开会把「播放」从 4 行撑到 5 行、左栏整体抬高并破坏两栏配平。
              这里只留一行「当前预设 + 开关状态」，点击开抽屉——与「AI 设置」同一范式。
            */}
            <SettingsRow
              label="均衡器"
              description={'当前：' + eqPresetLabel(settings.equalizer.preset) + ' · ' + (settings.equalizer.enabled ? '已开启' : '已关闭')}
            >
              <ActionButton onClick={() => setEqSheetOpen(true)}>打开设置</ActionButton>
            </SettingsRow>
            <SettingsRow label="自动播放" description="播放结束时自动播放推荐">
              <ToggleSwitch checked={settings.autoPlay} onChange={() => setAppSettings({ autoPlay: !settings.autoPlay })} />
            </SettingsRow>
            {/*
              v1.4.15-pre2 淡入淡出切歌。
              两行合并成一行：开关与时长是同一件事的两个参数，拆成两行会把「播放」撑到 7 行
              （上限即 7），失去再加播放项的余量。
              时长用下拉而非数字输入：合法区间只有 1~10 秒的整数档，
              下拉天然杜绝越界输入，也省掉一次校验失败的往返。
            */}
            <SettingsRow
              label="淡入淡出切歌"
              description={settings.crossfadeEnabled ? '切歌时淡出淡入，不会突然切换' : '切歌时直接切换'}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {settings.crossfadeEnabled && (
                  <StyledSelect
                    value={String(settings.crossfadeSeconds)}
                    onChange={(v) => setAppSettings({ crossfadeSeconds: Number(v) })}
                    options={['1', '2', '3', '4', '5', '6', '8', '10']}
                  />
                )}
                <ToggleSwitch
                  checked={settings.crossfadeEnabled}
                  onChange={() => setAppSettings({ crossfadeEnabled: !settings.crossfadeEnabled })}
                />
              </div>
            </SettingsRow>
            {platform.mediaKeys && (
              <SettingsRow
                label="全局媒体键"
                description={
                  // v1.4.8-pre5：显示主进程回报的真实注册态，不再只反映开关意愿
                  settings.globalMediaKeys && mediaKeysStatus && !mediaKeysStatus.ok
                    ? mediaKeysStatus.reason === 'partial'
                      ? `部分键位被占用：${mediaKeysStatus.failedKeys.map(formatMediaKeyName).join('、')}（其余仍生效）`
                      : '未生效：键位被其他程序占用，可稍后重试'
                    : '应用切到后台时系统媒体键仍控制 BiliMusic（开启后会占用其他播放器的媒体键）'
                }
              >
                <ToggleSwitch checked={settings.globalMediaKeys} onChange={() => setAppSettings({ globalMediaKeys: !settings.globalMediaKeys })} />
              </SettingsRow>
            )}
            <SettingsRow
              label="睡眠定时"
              description="到点或播完当前曲后自动停止播放"
              // v1.4.9-pre3 修复：六个药丸按钮横排时控件区必然超宽，把左侧文字列压到
              // min-content（中文 min-content＝单字宽）导致标签逐字竖排。这行改为纵向堆叠：
              // 标签在上、按钮组在下并允许换行，宽度不再互相挤压。
              stacked
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                {SLEEP_PRESET_MINUTES.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => startSleepCountdown(m)}
                    style={{
                      padding: '4px 10px',
                      borderRadius: 999,
                      border: '1px solid var(--glass-border)',
                      background: 'transparent',
                      color: 'var(--color-foreground)',
                      fontSize: 12,
                      cursor: 'pointer',
                    }}
                  >
                    {m} 分钟
                  </button>
                ))}
                <button
                  type="button"
                  onClick={startSleepAfterCurrent}
                  style={{
                    padding: '4px 10px',
                    borderRadius: 999,
                    border: '1px solid var(--glass-border)',
                    background: 'transparent',
                    color: 'var(--color-foreground)',
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  播完当前曲
                </button>
                {sleepActive && (
                  <button
                    type="button"
                    onClick={cancelSleepTimer}
                    style={{
                      padding: '4px 10px',
                      borderRadius: 999,
                      border: 'none',
                      background: 'rgba(255, 55, 95, 0.15)',
                      color: '#ff375f',
                      fontSize: 12,
                      cursor: 'pointer',
                    }}
                  >
                    取消定时
                  </button>
                )}
                {sleepActive && (
                  <span style={{ fontSize: 12, opacity: 0.7 }}>
                    {sleepAfterCurrent && '播完当前曲后停止'}
                    {sleepAfterCurrent && sleepEndsAt !== null && '；'}
                    {sleepEndsAt !== null && `倒计时剩余 ${sleepRemaining ?? '0:00'}`}
                  </span>
                )}
              </div>
            </SettingsRow>
          </SettingsGroup>



          <SettingsGroup title="歌单云同步" icon={<Cloud size={20} />}>
            <SettingsRow label="WebDAV 地址">
              <input
                className="settings-input"
                type="url"
                value={davUrl}
                onChange={(e) => setDavUrl(e.target.value)}
                placeholder="https://dav.jianguoyun.com/dav/"
                autoComplete="off"
                spellCheck={false}
              />
            </SettingsRow>
            <SettingsRow label="账号">
              <input
                className="settings-input"
                type="text"
                value={davUser}
                onChange={(e) => setDavUser(e.target.value)}
                placeholder="WebDAV 账号"
                autoComplete="off"
                spellCheck={false}
              />
            </SettingsRow>
            <SettingsRow label="密码" description="坚果云等建议使用应用专用密码">
              <input
                className="settings-input"
                type="password"
                value={davPass}
                onChange={(e) => setDavPass(e.target.value)}
                placeholder={davConfigured ? '已保存（修改请重新输入）' : '应用专用密码'}
                autoComplete="off"
              />
            </SettingsRow>
            <div className="settings-actions">
              <button type="button" onClick={handleTestWebdav}>
                <RefreshCw size={14} />
                测试连接
              </button>
              <button type="button" onClick={handleSaveWebdav}>
                保存配置
              </button>
            </div>
            <div className="settings-actions is-divided">
              <button type="button" className="is-primary" onClick={() => runSyncTask(runSync, '正在同步…')} disabled={!davConfigured || syncBusy}>
                <RefreshCw size={14} />
                立即同步
              </button>
              <button type="button" onClick={() => runSyncTask(forceUpload, '正在上传…')} disabled={!davConfigured || syncBusy}>
                <CloudUpload size={14} />
                上传到云端
              </button>
              <button type="button" onClick={() => runSyncTask(forceDownload, '正在下载…')} disabled={!davConfigured || syncBusy}>
                <CloudDownload size={14} />
                从云端下载
              </button>
              {syncMessage && <span>{syncMessage}</span>}
              {lastSync && <span>上次同步：{new Date(lastSync).toLocaleString()}</span>}
            </div>
          </SettingsGroup>



          {/*
            v1.4.13-pre11：「下载」从左侧移到右侧。
            AI 连接配置收进二级菜单后左栏比右栏高 15%，超过两栏平衡的 10% 上限；
            下载组约 300px，移过来正好补平。
          */}
          <SettingsGroup title="下载" icon={<Download size={20} />}>
            <SettingsRow label="下载目录">
              <div className="settings-path">
                <span>{settings.downloadDir}</span>
                <button type="button" onClick={changeDownloadDir}>
                  <FolderOpen size={14} />
                  更改
                </button>
              </div>
            </SettingsRow>
            <SettingsRow label="下载音质">
              <StyledSelect
                value={settings.downloadQuality}
                onChange={(downloadQuality) => setAppSettings({ downloadQuality: downloadQuality as AppSettings['downloadQuality'] })}
                options={['标准', '高品质', '无损']}
              />
            </SettingsRow>
            <SettingsRow label="默认下载格式" description="音频仅含声音，视频含画面+声音">
              <SegmentedControl
                options={[
                  { value: 'audio' as DownloadFormat, label: '音频' },
                  { value: 'video' as DownloadFormat, label: '视频' },
                ]}
                value={settings.downloadFormat}
                onChange={(downloadFormat) => setAppSettings({ downloadFormat })}
              />
            </SettingsRow>
            <SettingsRow label="打开目录" description="在文件管理器中打开下载目录">
              <button type="button" onClick={() => platform.download?.openDownloadDir?.(settings.downloadDir)}>
                <FolderOpen size={14} />
                打开
              </button>
            </SettingsRow>
            {isMvExportSupported() && (
              <>
                <SettingsRow label="MV 导出水印" description="导出播放界面 MV 时在画面角落加 BiliMusic 角标">
                  <ToggleSwitch checked={settings.mvWatermark} onChange={() => setAppSettings({ mvWatermark: !settings.mvWatermark })} />
                </SettingsRow>
                {/* v1.4.9-pre3 无控件导出：只留封面、标题歌手、歌词与水印，隐藏进度条/时间/播放按钮/音量/循环；v1.4.10-pre1 起连频谱柱状图一并隐藏 */}
                <SettingsRow label="MV 无控件导出" description="导出时隐藏播放控件与频谱柱状图，只保留封面、歌曲信息与歌词（纯净成片）">
                  <ToggleSwitch checked={settings.mvCleanExport} onChange={() => setAppSettings({ mvCleanExport: !settings.mvCleanExport })} />
                </SettingsRow>
                <SettingsRow label="MV 导出流畅度" description="关键帧密度：档位越高画面越流畅，导出越慢、临时占用越大">
                  <select
                    className="settings-select"
                    value={settings.mvSmoothness}
                    onChange={(e) => setAppSettings({ mvSmoothness: e.target.value as typeof settings.mvSmoothness })}
                  >
                    <option value="快速">快速（0.15 秒/帧）</option>
                    <option value="标准">标准（0.1 秒/帧）</option>
                    <option value="流畅">流畅（0.05 秒/帧）</option>
                    <option value="极致">极致（0.03 秒/帧）</option>
                  </select>
                </SettingsRow>
              </>
            )}
          </SettingsGroup>



        </div>





        <div className="settings-column">





          {/*
            v1.4.13-pre12：歌单云同步与歌单迁移一起移到右侧。
            「代理」「保存与测试」移入 AI 配置面板后右栏变矮 13.5%，需要补回；
            两者同属「歌单搬运」，既有测试也钉住了它们必须同栏。
          */}



          {/* v1.4.14-pre10（用户第 1 项）：歌单迁移从左侧移到右侧。
              实测左栏 1855px / 右栏 1597px，差 13.9% 超过 10% 上限；
              迁移组仅 112px，移过来正好补平（左 1720 / 右 1734，差 0.8%）。
              与云同步仍同属「歌单数据搬运」，只是分列两侧——语义未变。 */}
          <SettingsGroup title="歌单迁移" icon={<FileDown size={20} />}>
            <div className="settings-actions settings-actions--stacked">
              <button type="button" onClick={exportPlaylists}>
                <FileDown size={14} />
                导出歌单
              </button>
              <button type="button" onClick={() => importInputRef.current?.click()}>
                <FileUp size={14} />
                导入歌单
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept="application/json,.json"
                hidden
                onChange={(e) => importPlaylists(e.target.files?.[0])}
              />
              {playlistTransferMessage && <span>{playlistTransferMessage}</span>}
            </div>
          </SettingsGroup>

          {/* v1.4.11-pre3 AI 底座：Provider 配置。密钥不写注册表、经 safeStorage 加密落盘，
              并随「导出全部数据」一并导出。
              放在右栏首位：组内 5 行，最小窗口下也落在首屏内。
              v1.4.11-pre4：不再静默隐藏——能力缺失时显示一行原因，
              否则 OTA 渲染补丁把渲染层锁旧版时，用户只会看到「设置里没有 AI」而无从排查。 */}
          {!isAiSupported() ? (
            <SettingsGroup title="AI 助手" icon={<Sparkles size={20} />}>
              <SettingsRow label="不可用" stacked description={aiUnsupportedReason()}>
                <span style={{ fontSize: 12, opacity: 0.7 }}>AI 配置需要桌面端主进程支持</span>
              </SettingsRow>
            </SettingsGroup>
          ) : (
            <SettingsGroup title="AI 助手" icon={<Sparkles size={20} />}>
              {/*
                v1.4.14-pre4「AI 设置抽屉化」。

                旧版这里静态 4 行（推荐方式 / 标题清洗 / 画像与人设 / AI 连接），
                看着没超限；但两个子面板通过 Row(...) 注入的行不进静态标签，
                默认态真实渲染 7 行（正好顶上限），生成歌单/画像预览后到 9 行。
                测试只数静态 <SettingsRow>，所以一直是绿的——检测口径与真实观感脱节。

                现在：配置全部收进 AiSettingsSheet（推荐 / 画像 / 清洗 / 连接 四个分区），
                分组只留三个高频入口——
                  智能歌单（生成）、听歌画像（生成）、AI 设置（抽屉）。
                生成入口刻意留在组内：它们是功能入口不是配置，藏进抽屉等于把主功能埋掉。
                行数：默认 3 行，歌单预览 / 画像结果各 +1，最坏 5 行（上限 7，留 2 行缓冲）。
              */}
              <AiPlaylistPanel config={aiConfig} Row={SettingsRow} />
              <AiPortraitPanel config={aiConfig} Row={SettingsRow} resetSignal={playStatsResetSignal} />
              <SettingsRow label="AI 设置" description={aiSettingsSummary}>
                <ActionButton onClick={() => setAiSettingsOpen(true)}>打开设置</ActionButton>
              </SettingsRow>
            </SettingsGroup>
          )}

          {/*
            v1.4.13-pre11（用户第 4 项）：用量与费用独立成组。
            DeepSeek 的金额只有在区分「命中缓存 / 未命中缓存」之后才算得准
            （缓存命中价约为未命中的 1/10），所以这里把三段分开显示。
            同时把右栏高度补回来——AI 连接配置收进二级菜单后两栏差 15%。
          */}
          {isAiSupported() && (
            <SettingsGroup title="AI 用量" icon={<Sparkles size={20} />}>
              <SettingsRow
                label="本月消耗"
                stacked
                description={aiConfig.source === 'workbuddy'
                  ? 'WorkBuddy 按积分计费；积分来自上游回传，未提供时不计'
                  : 'token 为估算值（字符数/3）；金额按内置单价估算，非账单'}
              >
                <span style={{ fontSize: 12, opacity: 0.8 }}>{usageText}</span>
              </SettingsRow>
              <SettingsRow label="输入明细" description="命中缓存的输入单价约为未命中的 1/10，分开记才不会高估">
                <span style={{ fontSize: 12, opacity: 0.75 }}>
                  {(() => {
                    const u = loadUsage()
                    if (!u.calls) return '暂无数据'
                    return '缓存命中 ' + u.cacheHitTokens.toLocaleString()
                      + ' · 未命中 ' + u.cacheMissTokens.toLocaleString()
                      + ' · 输出 ' + u.outputTokens.toLocaleString()
                  })()}
                </span>
              </SettingsRow>
              {/*
                v1.4.13-pre13（用户要求）：金额、积分、刷新合并成一行。
                拆成三行时右栏比左栏高 14.6%（脚本已修正口径后实测），
                合并后省下约 220px。
              */}
              <SettingsRow
                label="费用与积分"
                description="金额按内置单价估算（非账单）；积分由上游回传，未提供时不计"
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, opacity: 0.85 }}>
                    {(() => {
                      const u = loadUsage()
                      if (!u.calls) return '金额：暂无数据'
                      const cost = estimateCostYuan(u)
                      return '金额：' + (cost === null ? '不适用' : '约 ¥' + cost.toFixed(2))
                    })()}
                  </span>
                  <span style={{ fontSize: 12, opacity: 0.85 }}>
                    {(() => {
                      const u = loadUsage()
                      return '积分：' + (u.wbCredits > 0 ? u.wbCredits.toFixed(2) : '本月未消耗')
                    })()}
                  </span>
                  <ActionButton onClick={() => setUsageText(formatUsage(loadUsage()))}>刷新</ActionButton>
                </div>
              </SettingsRow>
            </SettingsGroup>
          )}





        
          {!isNativeApp() && (
            <SettingsGroup title="桌面歌词" icon={<AlignLeft size={20} />}>
              <SettingsRow label="歌词文字颜色" description="桌面歌词的文字颜色（自动：从视频封面提主色）">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12, opacity: 0.7 }}>自动</span>
                  <ToggleSwitch checked={settings.autoTextColor} onChange={() => setAppSettings({ autoTextColor: !settings.autoTextColor })} />
                  <ColorField value={settings.autoTextColor && settings.autoLyricTextColor ? settings.autoLyricTextColor : settings.lyricTextColor} onChange={(lyricTextColor) => setAppSettings({ lyricTextColor })} title={settings.autoTextColor ? '已启用自动颜色（封面提色）' : '点击从屏幕拾取文字颜色'} disabled={settings.autoTextColor} />
                </div>
              </SettingsRow>
              <SettingsRow label="歌词按钮颜色" description="桌面歌词的播放/上一首等按钮颜色（自动：每 5 秒采样窗周围背景取对比色）">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 12, opacity: 0.7 }}>自动</span>
                  <ToggleSwitch checked={settings.autoControlColor} onChange={() => setAppSettings({ autoControlColor: !settings.autoControlColor })} />
                  <ColorField value={settings.autoControlColor && settings.autoLyricControlColor ? settings.autoLyricControlColor : settings.lyricControlColor} onChange={(lyricControlColor) => setAppSettings({ lyricControlColor })} title={settings.autoControlColor ? '已启用自动颜色（背景采样）' : '点击从屏幕拾取按钮颜色'} disabled={settings.autoControlColor} />
                </div>
              </SettingsRow>
              {/* v1.4.17：字号与背景透明度合成一行——板块有 7 行上限，单独加一行会超 */}
              <SettingsRow label="歌词字号" description="桌面歌词的文字大小（18-60px）；右侧为背景透明度，0% 全透明（桌面歌词窗内也可调）">
                <input type="range" min={18} max={60} step={1} value={settings.lyricFontSize} onChange={(e) => setAppSettings({ lyricFontSize: Number(e.target.value) })} style={{ width: 110, accentColor: 'var(--color-primary)' }} />
                <span style={{ marginLeft: 6, minWidth: 28, display: 'inline-block' }}>{settings.lyricFontSize}</span>
                <input type="range" min={0} max={100} step={1} value={settings.lyricBgOpacity} onChange={(e) => setAppSettings({ lyricBgOpacity: Number(e.target.value) })} style={{ width: 110, marginLeft: 10, accentColor: 'var(--color-primary)' }} />
                <span style={{ marginLeft: 6, minWidth: 36, display: 'inline-block' }}>{settings.lyricBgOpacity}%</span>
                <select
                  className="settings-select"
                  style={{ marginLeft: 10 }}
                  value={settings.lyricLineMode}
                  onChange={(e) => setAppSettings({ lyricLineMode: e.target.value as 'auto' | 'oneline' | 'wrap' })}
                  title="长歌词的处理方式"
                >
                  <option value="auto">自动</option>
                  <option value="oneline">单行滚动</option>
                  <option value="wrap">折行不滚</option>
                </select>
              </SettingsRow>
              <SettingsRow label="歌词粗细" description="桌面歌词的文字粗细（400-900，桌面歌词窗内也可调）">
                <input type="range" min={400} max={900} step={20} value={settings.lyricFontWeight} onChange={(e) => setAppSettings({ lyricFontWeight: Number(e.target.value) })} style={{ width: 140, accentColor: 'var(--color-primary)' }} />
                <span style={{ marginLeft: 8, minWidth: 32, display: 'inline-block' }}>{settings.lyricFontWeight}</span>
              </SettingsRow>
              <SettingsRow label="歌词字体" description="桌面歌词使用的字体（桌面歌词窗内也可调）">
                <FontSelect value={settings.lyricFontFamily} onChange={(lyricFontFamily) => setAppSettings({ lyricFontFamily })} />
              </SettingsRow>
              {/*
                v1.4.13-pre11（用户第 5、6 项）：两个开关合并成一行——
                板块有 7 行上限，拆成两行会超（实测 8 行）。
                副行 = 主行下方的译文或 AI 翻译；外文自动翻译默认关闭（会消耗 API）。
              */}
              <SettingsRow
                label="双语副行"
                description="桌面歌词在主行下方显示译文或 AI 翻译；开启「自动」后，外文歌词没有现成译文时会自动翻译一次（消耗 API）"
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <ToggleSwitch
                    checked={settings.desktopLyricSubline}
                    onChange={() => setAppSettings({ desktopLyricSubline: !settings.desktopLyricSubline })}
                  />
                  <span style={{ fontSize: 12, opacity: 0.7 }}>自动</span>
                  <ToggleSwitch
                    checked={settings.autoAiLyricForeign}
                    onChange={() => setAppSettings({ autoAiLyricForeign: !settings.autoAiLyricForeign })}
                  />
                </div>
              </SettingsRow>
              <SettingsRow label="样式预设" description={lyricPresetMessage || `把当前歌词窗外观存为预设，最多 ${MAX_LYRIC_PRESETS} 个，同名覆盖`} stacked>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <input
                    value={lyricPresetName}
                    onChange={(e) => setLyricPresetName(e.target.value)}
                    placeholder="预设名称"
                    maxLength={MAX_PRESET_NAME_LENGTH}
                    style={presetInputStyle}
                  />
                  <button type="button" onClick={saveLyricPreset} style={chipButtonStyle}>保存</button>
                  {settings.lyricPresets.map((preset) => (
                    <span key={preset.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                      <button type="button" onClick={() => applyLyricPreset(preset.id)} style={chipButtonStyle}>{preset.name}</button>
                      <button type="button" onClick={() => deleteLyricPreset(preset.id)} title="删除预设" style={chipButtonStyle}>×</button>
                    </span>
                  ))}
                </div>
              </SettingsRow>
            </SettingsGroup>
          )}

          {/* v1.4.9-pre4 桌面歌词板块：歌词窗外观（配色/字号/粗细/字体/样式预设）。
              放左栏与「外观」相邻——两者都是「视觉呈现」，语义连贯且高度配平。 */}



          <SettingsGroup title="播放页" icon={<Monitor size={20} />}>
            {/*
              v1.4.11-pre3 修正：封面取景原先排在「播放页」组末尾，实测在 1280×720 及更矮窗口下
              落在首屏之外（top=665 / 容器可视高 603），用户报障「设置里找不到」。移到组首，
              让它在最小窗口下也位于首屏内；组内其余顺序不变。
              播放页与 MV 导出共用同一设置，保证成片与屏幕观感一致。
            */}
            <SettingsRow label="封面显示方式" description="播放页与导出的 MV 共用：裁剪铺满方框 / 保持原比例完整显示 / 拉伸填满（变形）">
              <select
                className="settings-select"
                value={settings.coverFit}
                onChange={(e) => setAppSettings({ coverFit: e.target.value as typeof settings.coverFit })}
              >
                <option value="cover">裁剪（铺满方框）</option>
                <option value="contain">保持原比例（可能留白）</option>
                <option value="fill">拉伸（填满，会变形）</option>
              </select>
            </SettingsRow>
            <SettingsRow label="音频可视化" description="播放页与导出的 MV 显示频谱柱状图（开启后起播与导出略慢；勾选 MV 无控件导出时不含）">
              <ToggleSwitch checked={settings.audioVisualizer} onChange={() => setAppSettings({ audioVisualizer: !settings.audioVisualizer })} />
            </SettingsRow>
            <SettingsRow label="歌词显示" description="播放页自动显示歌词">
              <ToggleSwitch checked={settings.showLyrics} onChange={() => setAppSettings({ showLyrics: !settings.showLyrics })} />
            </SettingsRow>
            <SettingsRow label="歌词双语" description="歌词行下方显示译文（仅网易云源提供翻译）">
              <ToggleSwitch checked={settings.lyricBilingual} onChange={() => setAppSettings({ lyricBilingual: !settings.lyricBilingual })} />
            </SettingsRow>
          </SettingsGroup>

        </div>

          {/* 账号与关于横跨整行（.settings-span → grid-column: 1 / -1），保持两栏通栏布局 */}
          <SettingsGroup title="账号" icon={<UserRound size={20} />} className="settings-span">
            <div className="settings-account">
              <div className="settings-account__avatar">
                {isLoggedIn && avatar ? <img src={avatar} alt="" /> : <UserRound size={22} />}
              </div>
              <div className="settings-account__body">
                <span className={isLoggedIn ? 'is-online' : ''}>{isLoggedIn ? '已登录' : '未登录'}</span>
                <strong>{isLoggedIn ? username : 'BiliBili 账号'}</strong>
              </div>
              <button type="button" onClick={isLoggedIn ? logout : () => setShowLogin(true)}>
                {isLoggedIn ? <LogOut size={14} /> : <LogIn size={14} />}
                {isLoggedIn ? '退出' : '登录'}
              </button>
            </div>
          </SettingsGroup>

          <SettingsGroup title="关于" icon={<Info size={20} />} className="settings-span">
            <SettingsRow label="版本">
              <span className="settings-version">BiliMusic v{appVersion}</span>
            </SettingsRow>
            <div className="settings-actions">
              {!isHarmonyOS && (
                <button type="button" onClick={checkUpdate}>
                  <SettingsIcon size={14} />
                  检查更新
                </button>
              )}
              {!isHarmonyOS && updateAction && (
                <button type="button" onClick={runUpdateAction}>
                  <RefreshCw size={14} />
                  {updateAction === 'restart' ? '重启并安装' : '立即重载'}
                </button>
              )}
              <button type="button" onClick={() => setShowHelp(true)}>
                <BookOpen size={14} />
                使用说明
              </button>
              {!isHarmonyOS && (
                <button type="button" onClick={() => setShowBackup(true)}>
                  <HardDrive size={14} />
                  备份数据
                </button>
              )}
              <button type="button" onClick={() => platform.shell?.openExternal?.('https://github.com/SaiErOscar/BiliMusic')}>
                <Github size={14} />
                关于项目
              </button>
              <button type="button" onClick={() => {
                const n = clearNonCriticalCache()
                setCacheMsg(`已清除 ${n} 项歌词缓存`)
                setTimeout(() => setCacheMsg(''), 3000)
              }}>
                <Trash2 size={14} />
                清除缓存
              </button>
              {cacheMsg && <span className="settings-hint">{cacheMsg}</span>}
              {updateStatus && <span>{updateStatus}</span>}
            </div>
          </SettingsGroup>
      </div>
          {/*
            v1.4.13-pre11 AI 配置二级菜单：顶部三个分页（直连 / WorkBuddy 中国版 / 国际版）。
            「不要清除原 API」体现在：切到 WorkBuddy 或改地址时，先把当前直连配置
            rememberApi 进记忆，再切来源；记忆里的条目可在下拉里切回，只有点「清除」才删。
          */}
      {/*
        v1.4.14-pre4「AI 助手」设置抽屉：分组里的配置项都在这里。
        与下面那个连接抽屉是父子关系——连接分区的「连接设置」按钮打开它。
      */}
      {aiSettingsOpen && (
        <AiSettingsSheet
          active={aiSettingsTab}
          onChange={setAiSettingsTab}
          onClose={() => setAiSettingsOpen(false)}
          config={aiConfig}
          patchConfig={patchAiConfig}
          titleCleanMode={settings.titleCleanMode}
          onTitleCleanModeChange={(mode) => setAppSettings({ titleCleanMode: mode })}
          onOpenProfile={() => void openProfile()}
          onRevealProfile={() => void revealProfile()}
          onApplyLearned={() => void applyLearned()}
          onClearLearned={() => void clearLearned()}
          profileMessage={profileMessage}
          onClearPlayStats={clearPlayStatsAndReset}
          playStatsMessage={playStatsMessage}
          onOpenConnect={() => setAiSheetOpen(true)}
          connectSummary={aiConnectSummary}
          savedApiCount={aiConfig.savedApis?.length || 0}
          aiMessage={aiMessage}
          usageText={usageText}
          aiTesting={aiTesting}
          onSave={() => void persistAiConfig(aiConfig)}
          onTest={() => void runAiTest()}
          onClearUsage={() => { clearUsage(); setUsageText(formatUsage(loadUsage())) }}
        />
      )}

      {/*
        v1.4.15-pre1 均衡器抽屉。写入前统一过 normalizeEqualizer（见 EqualizerSheet），
        所以这里直接落库，不需要再做一次钳制。
      */}
      {eqSheetOpen && (
        <EqualizerSheet
          value={settings.equalizer}
          onChange={(equalizer) => setAppSettings({ equalizer })}
          onClose={() => setEqSheetOpen(false)}
        />
      )}

      {aiSheetOpen && (
        <AiConfigSheet
          active={aiTab}
          onChange={setAiTab}
          onClose={() => setAiSheetOpen(false)}
        >
          {aiTab === 'direct' ? (
            <>
              <div className="ai-sheet__field">
                <span className="ai-sheet__label">服务预设</span>
                <div className="ai-sheet__row">
                  <select
                    className="settings-select"
                    value={currentPresetId}
                    onChange={(e) => {
                      const id = e.target.value
                      // 先把当前这套直连配置记进记忆，再切——这就是「不清除原 API」
                      if (aiConfig.baseUrl) {
                        patchAiConfig({
                          savedApis: rememberApi(aiConfig.savedApis || [], {
                            label: labelFromUrl(aiConfig.baseUrl),
                            baseUrl: aiConfig.baseUrl,
                            model: aiConfig.model,
                            apiKey: aiConfig.apiKey,
                          }),
                        })
                      }
                      if (id === '') {
                        patchAiConfig({ source: 'provider', baseUrl: '', model: '' })
                        return
                      }
                      const preset = AI_PRESETS.find((p) => p.id === id)
                      if (!preset) return
                      patchAiConfig({ source: 'provider', baseUrl: preset.baseUrl, model: preset.model })
                      void refreshModels(preset.baseUrl, preset.model)
                    }}
                  >
                    <option value="">自定义</option>
                    {AI_PRESETS.filter((p) => p.id !== 'workbuddy').map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="ai-sheet__field">
                <span className="ai-sheet__label">API 地址</span>
                <input
                  className="settings-input"
                  type="url"
                  placeholder="https://api.example.com/v1"
                  value={aiConfig.baseUrl}
                  onChange={(e) => patchAiConfig({ baseUrl: e.target.value })}
                />
              </div>

              <div className="ai-sheet__field">
                <span className="ai-sheet__label">模型</span>
                <div className="ai-sheet__row">
                  <select
                    className="settings-select"
                    value={customModel ? '__custom__' : aiConfig.model}
                    onChange={(e) => {
                      if (e.target.value === '__custom__') { setCustomModel(true); return }
                      setCustomModel(false)
                      patchAiConfig({ model: e.target.value })
                    }}
                  >
                    {!customModel && !modelOptions.some((m) => m.id === aiConfig.model) && aiConfig.model && (
                      <option value={aiConfig.model}>{aiConfig.model}</option>
                    )}
                    {modelOptions.map((m) => (
                      <option key={m.id} value={m.id}>{m.label}</option>
                    ))}
                    <option value="__custom__">自定义…</option>
                  </select>
                  <ActionButton onClick={() => void refreshModels()}>刷新模型</ActionButton>
                </div>
                {modelSource && <span className="ai-sheet__hint">{modelSource}</span>}
                {customModel && (
                  <input
                    className="settings-input"
                    type="text"
                    placeholder="填写模型接口名，例如 gpt-4o-mini"
                    value={aiConfig.model}
                    onChange={(e) => patchAiConfig({ model: e.target.value })}
                  />
                )}
              </div>

              <div className="ai-sheet__field">
                <span className="ai-sheet__label">API 密钥</span>
                <input
                  className="settings-input"
                  type="password"
                  placeholder="sk-..."
                  value={aiConfig.apiKey}
                  onChange={(e) => patchAiConfig({ apiKey: e.target.value })}
                />
                <span className="ai-sheet__hint">经系统加密后存本地，不写注册表、不进明文配置</span>
              </div>

              <div className="ai-sheet__field">
                <span className="ai-sheet__label">已保存的 API（{aiConfig.savedApis?.length || 0}）</span>
                <div className="ai-sheet__row">
                  <ActionButton
                    onClick={() => {
                      if (!aiConfig.baseUrl) return
                      patchAiConfig({
                        savedApis: rememberApi(aiConfig.savedApis || [], {
                          label: labelFromUrl(aiConfig.baseUrl),
                          baseUrl: aiConfig.baseUrl,
                          model: aiConfig.model,
                          apiKey: aiConfig.apiKey,
                        }),
                      })
                      setAiMessage('已记入 API 记忆')
                    }}
                    disabled={!aiConfig.baseUrl}
                  >
                    保存当前
                  </ActionButton>
                </div>
                {(aiConfig.savedApis?.length || 0) === 0 ? (
                  <span className="ai-sheet__hint">
                    切换预设或改地址时不会清除原 API，会自动记到这里，之后可一键切回。
                  </span>
                ) : (
                  <div className="ai-sheet__saved">
                    {(aiConfig.savedApis || []).map((item) => (
                      <div key={item.id} className="ai-sheet__saved-item">
                        <strong>{item.label}</strong>
                        <em>{item.model || '未选模型'}</em>
                        <span style={{ flex: 1 }} />
                        <ActionButton
                          onClick={() => {
                            patchAiConfig({
                              source: 'provider',
                              baseUrl: item.baseUrl,
                              model: item.model,
                              apiKey: item.apiKey || '',
                              savedApis: rememberApi(aiConfig.savedApis || [], {
                                ...item,
                                usedAt: Date.now(),
                              }),
                            })
                            void refreshModels(item.baseUrl, item.model)
                            setAiMessage('已切回 ' + item.label)
                          }}
                        >
                          切回
                        </ActionButton>
                        <ActionButton
                          onClick={() => patchAiConfig({ savedApis: forgetApi(aiConfig.savedApis || [], item.id) })}
                        >
                          清除
                        </ActionButton>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* v1.4.13-pre12（用户第 3 项）：「代理」从设置页移入面板 */}
              <div className="ai-sheet__field">
                <span className="ai-sheet__label">代理</span>
                <div className="ai-sheet__row">
                  <select
                    className="settings-select"
                    value={aiConfig.proxyMode}
                    onChange={(e) => patchAiConfig({ proxyMode: e.target.value as AiSettings['proxyMode'] })}
                  >
                    <option value="system">跟随系统</option>
                    <option value="manual">手动指定</option>
                  </select>
                  {aiConfig.proxyMode === 'manual' && (
                    <input
                      className="settings-input"
                      type="text"
                      placeholder="http://127.0.0.1:7890"
                      value={aiConfig.proxyUrl}
                      onChange={(e) => patchAiConfig({ proxyUrl: e.target.value })}
                    />
                  )}
                </div>
                <span className="ai-sheet__hint">默认跟随系统代理；选手动后独占使用该地址</span>
              </div>

              {/* v1.4.13-pre12（用户第 3 项）：「保存与测试」从设置页移入面板 */}
              <div className="ai-sheet__field">
                <span className="ai-sheet__label">保存与测试</span>
                <div className="ai-sheet__row" style={{ flexWrap: 'wrap' }}>
                  <ActionButton onClick={() => void persistAiConfig(aiConfig)}>保存</ActionButton>
                  <ActionButton onClick={() => void runAiTest()} disabled={aiTesting}>
                    {aiTesting ? '测试中…' : '测试连接'}
                  </ActionButton>
                  <ActionButton onClick={() => { clearUsage(); setUsageText(formatUsage(loadUsage())) }}>清零用量</ActionButton>
                </div>
                <span className="ai-sheet__hint">
                  {aiMessage || usageText || '先保存，再测试地址、密钥、模型与代理是否都通'}
                </span>
              </div>
            </>
          ) : (
            /*
             * v1.4.13-pre12（用户第 2 项）：WorkBuddy 面板完全并入这里，不再有独立弹窗。
             * 区域由分页决定——国内版分页只配国内、国际版分页只配国际，故取消「区域」下拉。
             * 切到 WorkBuddy 前先把直连配置记进记忆（不清除原 API）。
             */
            <WorkBuddyPane
              region={aiTab === 'wb-global' ? 'global' : 'cn'}
              initialModel={aiConfig.wbRegion === (aiTab === 'wb-global' ? 'global' : 'cn') ? aiConfig.wbModel : ''}
              onPick={(cred, model) => {
                if (aiConfig.baseUrl && aiConfig.source !== 'workbuddy') {
                  patchAiConfig({
                    savedApis: rememberApi(aiConfig.savedApis || [], {
                      label: labelFromUrl(aiConfig.baseUrl),
                      baseUrl: aiConfig.baseUrl,
                      model: aiConfig.model,
                      apiKey: aiConfig.apiKey,
                    }),
                  })
                }
                patchAiConfig({ source: 'workbuddy', wbRegion: cred.region, wbModel: model })
                setAiMessage('已切换到 WorkBuddy 模型：' + model)
              }}
            />
          )}
        </AiConfigSheet>
      )}


</MusicPageShell>
    {showHelp && <HelpModal onClose={() => setShowHelp(false)} />}
    {showBackup && <BackupModal onClose={() => setShowBackup(false)} webdavConfigured={davConfigured} />}
    </>
  )
}

function SettingsGroup({
  title,
  icon,
  children,
  className,
}: {
  title: string
  icon: ReactNode
  children: ReactNode
  className?: string
}) {
  const inner = (
    <MusicSection title={title} icon={icon}>
      <div className="settings-panel">{children}</div>
    </MusicSection>
  )
  return className ? <div className={className}>{inner}</div> : inner
}

function SettingsRow({
  label,
  description,
  children,
  stacked = false,
}: {
  label: string
  description?: string
  children: ReactNode
  /**
   * v1.4.9-pre3：控件区是多个按钮/滑块等「宽度不可压缩」的一排时，横向两栏布局会把
   * 左侧文字列挤到 min-content，中文标签于是逐字竖排。置 true 改为纵向堆叠：
   * 文字在上、控件在下并允许换行，二者不再争夺同一行宽度。
   */
  stacked?: boolean
}) {
  return (
    <div className={`settings-row${stacked ? ' settings-row--stacked' : ''}`}>
      <div className="settings-row__text">
        <strong>{label}</strong>
        {description && <span>{description}</span>}
      </div>
      <div className="settings-row__control">{children}</div>
    </div>
  )
}

function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string; icon?: ReactNode }[]
  value: T
  onChange: (v: T) => void
}) {
  return (
    <div className="settings-segment">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          className={value === opt.value ? 'is-active' : ''}
          onClick={() => onChange(opt.value)}
        >
          {opt.icon}
          {opt.label}
        </button>
      ))}
    </div>
  )
}

function StyledSelect({
  value,
  onChange,
  options,
}: {
  value: string
  onChange: (value: string) => void
  options: string[]
}) {
  return (
    <select className="settings-select" value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map(option => <option key={option}>{option}</option>)}
    </select>
  )
}

function ToggleSwitch({ checked, onChange }: { checked: boolean; onChange: () => void }) {
  return (
    <button
      type="button"
      className={`settings-toggle ${checked ? 'is-on' : ''}`}
      role="switch"
      aria-checked={checked}
      onClick={onChange}
    >
      <span />
    </button>
  )
}
