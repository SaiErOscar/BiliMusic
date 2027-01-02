/**
 * 平台适配层（Platform Abstraction Layer）类型定义
 *
 * 目的：把业务逻辑（src/services、src/utils）对 window.electronAPI 的直接依赖，
 * 收口到一组平台无关的 capability 接口，使同一套业务代码未来可复用于
 * Electron（桌面）/ Capacitor（Android）/ 鸿蒙等多端。
 *
 * 设计约束（v1.4.2-pre3 初步解耦，v1.4.4-pre1 续增 fonts/shell/tray，pre2 续增 miniWindow/colorPicker/updater）：
 * - 行为零变化：现有代码已是 `if (window.electronAPI?.xxx) {桌面分支} else {降级}` 模式，
 *   收口只是把「读 electronAPI」换成「读 platform 接口」，降级分支原样保留。
 * - 可空表达可用性：每个 capability 字段设为可选，保留 `if (platform.xxx)` 的运行时能力探测语义，
 *   与现状 `if (window.electronAPI?.biliApi)` 等价。
 * - 方法签名一律从 electron.d.ts 的 BiliApi/LyricsApi 用 Pick 复用，避免类型漂移。
 * - 本轮只提供 Electron 一个实现，留好扩展点，不实现 Capacitor/鸿蒙。
 */

import type {
  BiliApi,
  FfmpegActionResult,
  FfmpegProgress,
  FfmpegStatus,
  LyricsApi,
  PersistentStorageApi,
  WebdavResult,
} from '@/types/electron'
import type { AiSettings } from '@/types'

/** 下载能力：音频/视频下载、下载目录、歌词文件、字节进度订阅；v1.4.6-pre4 增下载记录文件定位三方法 */
export type PlatformDownload = Pick<
  BiliApi,
  | 'downloadAudio'
  | 'downloadVideo'
  | 'openDownloadDir'
  | 'pathExists'
  | 'openRecordFile'
  | 'showRecordInFolder'
  | 'getDefaultDownloadDir'
  | 'selectDownloadFolder'
  | 'onDownloadProgress'
>

/** 登录鉴权能力：扫码登录、Cookie 读取、登出、登录窗 */
export type PlatformAuth = Pick<
  BiliApi,
  'qrGenerate' | 'qrPoll' | 'getCookies' | 'setCookies' | 'logout' | 'openLoginWindow'
>

/** B 站请求能力：主进程 net.fetch 代理（渲染层跨域/风控受限的接口走此通道） */
export type PlatformBiliRequest = Pick<BiliApi, 'fetchBiliJson'>

/** 收藏夹能力：收藏/取消收藏媒体 */
export type PlatformFavorites = Pick<BiliApi, 'dealFavorite'>

/** 歌词能力：QQ / 网易云 / LRCLIB 多源搜索与取词 */
export type PlatformLyrics = LyricsApi

/** 云同步存储能力：WebDAV GET/PUT（ETag 乐观并发）。字段可选，保留调用方分别探测 webdavGet/webdavPut 的语义 */
export interface PlatformStorage {
  webdavGet?: (relPath: string) => Promise<WebdavResult>
  webdavPut?: (relPath: string, content: string, etag?: string) => Promise<WebdavResult>
  webdavDelete?: (relPath: string) => Promise<WebdavResult>
}

/** 运行时能力：平台标识 + 鸿蒙持久化存储 */
export interface PlatformRuntime {
  /** 平台标识，如 'openharmony'；非桌面/未知环境可能为 undefined */
  platform?: string
  /** 鸿蒙等平台的主进程文件持久化存储，其他平台为 undefined */
  persistentStorage?: PersistentStorageApi
  /** 渲染层挂载成功后回报主进程（确认 OTA 热补丁渲染包可用，避免下次启动误回滚）；非桌面环境缺失即静默跳过 */
  notifyRendererReady?: Window['electronAPI']['notifyRendererReady']
}

/**
 * v1.4.11-pre3 AI 底座能力：Provider 配置读写。
 * 密钥在主进程经 safeStorage 加密落盘，渲染层只做透传；非桌面平台缺失即视为不支持 AI。
 */
/**
 * v1.4.13-pre1 用户画像外部文件：读取 / 打开 / 学习记录。
 * 画像存 userData/user-profile.md，用系统编辑器改；应用只在显式「应用学习结果」时追加。
 */
export interface PlatformUserProfile {
  read: () => Promise<{ text: string; path: string }>
  open: () => Promise<{ ok: boolean; path?: string; message?: string }>
  reveal: () => Promise<{ ok: boolean; path?: string; message?: string }>
  getLearned: () => Promise<unknown>
  applyLearned: () => Promise<{ ok: boolean; message: string }>
  clearLearned: () => Promise<{ ok: boolean }>
  /**
   * 记一次学习信号。v1.4.14-pre3 起新增 liked / disliked：
   * 前者是隐式行为（播放 / 跳过），后者是用户在推荐列表上的显式表态。
   */
  record: (
    kind: 'played' | 'skipped' | 'lyricReverted' | 'liked' | 'disliked',
    key?: string,
  ) => Promise<{ ok: boolean }>
  recordPlaylist: (tracks: number) => Promise<{ ok: boolean }>
  /** v1.4.13-pre4 备份恢复：写回画像正文 */
  writeText?: (text: string) => Promise<{ ok: boolean; message?: string }>
  /** v1.4.13-pre4 备份恢复：写回学习信号 */
  setLearned?: (signals: unknown) => Promise<{ ok: boolean; message?: string }>
}

/** v1.4.13-pre4 WorkBuddy：本地凭据 / 网页登录 / 模型列表 / chat */
export interface PlatformWorkBuddy {
  localCredentials: () => Promise<
    { accessToken: string; region: 'cn' | 'global'; account?: string; expiresAt?: number }[]
  >
  savedCredential: () => Promise<
    { accessToken: string; region: 'cn' | 'global'; account?: string; expiresAt?: number } | null
  >
  startLogin: (region: 'cn' | 'global') => Promise<{ ok: boolean; key?: string; message?: string }>
  pollLogin: (
    key: string,
  ) => Promise<
    | { status: 'pending' }
    | { status: 'ok'; credential: { accessToken: string; region: 'cn' | 'global'; account?: string; expiresAt?: number } }
    | { status: 'expired' }
  >
  saveCredential: (cred: unknown) => Promise<{ ok: boolean; message?: string }>
  models: (region: 'cn' | 'global', token: string) => Promise<{ id: string; name: string }[]>
  chat: (cred: unknown, model: string, messages: unknown[], temperature?: number) => Promise<string>
  /** v1.4.13-pre11 账号池：本机桌面端 + 已保存的网页登录 */
  accounts: () => Promise<WorkBuddyAccount[]>
  /** v1.4.13-pre11 查账号积分；上游不提供时返回 null */
  credits: (cred: unknown) => Promise<{ remaining: number; used: number } | null>
  /** 最近一次对话消耗的积分 */
  lastCredits: () => Promise<number>
}

/** v1.4.13-pre11 WorkBuddy 账号池条目 */
export interface WorkBuddyAccount {
  id: string
  region: 'cn' | 'global'
  account: string
  expiresAt: number
  origin: 'local' | 'saved'
  active: boolean
}

/**
 * Trae 中国版能力：本机客户端 / CLI 登录态、模型列表、chat、积分。
 * 与 WorkBuddy 不同，Trae 不提供网页登录流程（没有 startLogin / pollLogin）。
 * 类型直接从 electron.d.ts 的 electronAPI.trae 推导，避免两处漂移。
 */
export type PlatformTrae = NonNullable<Window['electronAPI']['trae']>

/**
 * v1.5.1：从旧 Electron 版「完全迁移」到 Rust 版（检测 / 迁移 / 不再提示 / 卸载 Electron）。
 * 仅 Rust/Tauri 版 shim 暴露；Electron 版自身与移动端缺失即 undefined，调用方按能力探测。
 * 类型直接从 electron.d.ts 的 electronAPI.migration 推导，避免两处漂移。
 */
export type PlatformMigration = NonNullable<Window['electronAPI']['migration']>

export interface PlatformAiConfig {
  get: () => Promise<AiSettings>
  set: (config: AiSettings) => Promise<{ ok: boolean }>
}

/**
 * v1.4.13-pre14 原生确认框能力：渲染层把确认请求交给主进程 dialog.showMessageBox，
 * 弹出系统原生对话框（模态于当前窗口）。手机端/Web 无此能力，
 * 字段可选，调用方以 `if (platform.nativeDialog)` 探测后降级到 window.confirm。
 */
export interface PlatformNativeDialog {
  confirm: (options: { message: string; detail?: string }) => Promise<boolean>
}

/** 字体能力：枚举系统字体。字段可选，缺失时调用方回退内置保底列表（非桌面平台） */
export interface PlatformFonts {
  listSystemFonts?: Window['electronAPI']['listSystemFonts']
}

/**
 * 桌面壳能力：窗口最小化/最大化/关闭、最大化与全屏状态订阅、标题栏按钮显隐、外部链接打开。
 * 手机端（Capacitor/鸿蒙）无此 capability，调用方以 `if (platform.shell)` 探测后降级。
 * 签名用 Pick 复用 electron.d.ts 的 Window.electronAPI，可选字段（isMaximized 等）保持可选。
 */
export type PlatformShell = Pick<
  Window['electronAPI'],
  | 'minimize'
  | 'maximize'
  | 'close'
  | 'isMaximized'
  | 'onMaximizedChange'
  | 'toggleFullscreen'
  | 'isFullscreen'
  | 'onFullscreenChange'
  | 'setWindowButtonVisibility'
  | 'openExternal'
>

/** 托盘能力：推送播放状态给托盘、订阅托盘菜单命令（非桌面平台无托盘） */
export type PlatformTray = Pick<
  Window['electronAPI'],
  'updateTrayPlayerState' | 'onTrayPlayerCommand'
> & {
  /** v1.5.2：Linux Rust 版托盘样式切换（unified 统一弹窗 / native 系统原生菜单）；Electron 与其它平台缺失 */
  setStyle?: (style: 'unified' | 'native') => Promise<{ ok: boolean }>
}

/**
 * 桌面歌词/迷你窗能力：播放状态推送、小窗命令订阅、桌面歌词可见态查询/订阅/开关、
 * 播放页开关上报与「打开播放器」命令订阅。手机端（Capacitor/鸿蒙）无此能力。
 */
export type PlatformMiniWindow = Pick<
  Window['electronAPI'],
  | 'updateMiniPlayerState'
  | 'updateMiniProgress'
  | 'onMiniPlayerCommand'
  | 'toggleDesktopLyric'
  | 'getDesktopLyricVisible'
  | 'onDesktopLyricVisible'
  | 'setNowPlayingOpen'
  | 'onOpenNowPlaying'
>

/**
 * 全局取色器能力（Windows 专属桌面能力：desktopCapturer 全屏准星取色）。
 * 字段可选，缺失时 ColorField 回退原生 `input[type=color]`，功能不缺失。
 * 平台判定复用 `platform.runtime?.platform`，此处不重复暴露 platform 字段。
 */
export interface PlatformColorPicker {
  openColorPicker?: Window['electronAPI']['openColorPicker']
}

/**
 * 更新能力：版本号、主动检查更新、更新事件订阅、下载完成后重启安装 / 应用界面（OTA）更新。
 * 鸿蒙端不提供更新能力（Settings 内 `platform.runtime?.platform === 'openharmony'` 时隐藏入口），
 * 字段可选，缺失时调用方静默降级。
 */
export type PlatformUpdater = Pick<
  Window['electronAPI'],
  | 'getAppVersion'
  | 'checkForUpdate'
  | 'dismissRustPrompt'
  | 'quitAndInstall'
  | 'applyRendererUpdate'
  | 'onUpdaterEvent'
>

/**
 * 本地备份文件能力：导出/读取/删除 .bmback 备份文件的系统文件对话框（桌面专属）。
 * 手机端无此能力，BackupModal 以 `hasFileApi`（saveBackupFile && openBackupFile）探测后隐藏文件导入/导出入口。
 */
export type PlatformBackup = Pick<
  Window['electronAPI'],
  'saveBackupFile' | 'openBackupFile' | 'deleteBackupFile'
>

/**
 * WebDAV 连接配置能力：读取/保存连接配置、测试连通性（桌面专属；云同步数据读写走 storage）。
 * 字段可选，缺失时 Settings 的 WebDAV 段自然降级（无配置即不显示已同步态）。
 */
export type PlatformWebdavConfig = Pick<
  Window['electronAPI'],
  'getWebdavConfig' | 'configureWebdav' | 'testWebdav'
>

/**
 * 歌单 M3U 文件能力（桌面专属）：导出走「另存为」写 UTF-8 文本，导入走「打开」读回文本。
 * 主进程只搬文本，M3U 的生成与解析都在渲染层（src/services/m3u.ts）。
 * 字段可选，缺失时歌单页自然隐藏导出/导入入口。
 */
export type PlatformPlaylistFile = Pick<
  Window['electronAPI'],
  'playlistExportM3u' | 'playlistImportM3u'
>


/**
 * 本地音乐能力（v1.4.15-pre5，桌面专属）：选目录、递归扫描（进度经 onProgress 回报、可取消）、
 * 读文件头尾字节（解析在渲染层 src/services/audioTags.ts）、ffmpeg 兜底读标签、失效检查。
 * 手机端没有 fs 与系统目录对话框，缺失时调用方以 `if (platform.localMusic)` 探测后整块隐藏。
 * 签名 Pick 自 Window['electronAPI']（这组方法不在 BiliApi 下，是独立通道），
 * 内部各方法沿用其可选性，与 PlatformFonts / PlatformPlaylistFile 一致。
 */
export type PlatformLocalMusic = Pick<
  Window['electronAPI'],
  | 'localMusicPickDir'
  | 'localMusicScan'
  | 'localMusicCancel'
  | 'localMusicReadTags'
  | 'localMusicReadTagsFallback'
  | 'localMusicCheckExists'
  | 'localMusicAuthorizePaths'
  | 'localMusicOnProgress'
>

/**
 * MV 导出能力（v1.4.6，桌面专属）：单首播放界面 MP4 导出、取消与进度订阅。
 * 手机端无 ffmpeg/离屏渲染链路，缺失时调用方隐藏「导出 MV」入口。
 */
export type PlatformMvExport = Pick<
  Window['electronAPI'],
  'exportMvSingle' | 'cancelMvExport' | 'onMvExportProgress'
>

/**
 * 通知栏媒体控制能力（v1.4.7-pre4，Android 专属）。
 * JS 把播放状态推给原生前台服务（MediaSession + 通知），系统媒体控件的用户
 * 指令经 onCommand 回抛；WebView 内 audio 仍是真正播放器。
 * 桌面端走 navigator.mediaSession（PlayerContext 已有），不实现此能力。
 */
export interface PlatformMediaNotify {
  updateSession: (meta: {
    title: string
    artist: string
    coverUrl?: string
    isPlaying: boolean
    positionSec: number
    durationSec: number
  }) => Promise<void>
  stopSession: () => Promise<void>
  /** 返回取消订阅函数；action ∈ play/pause/next/previous/seek（seek 的 value 为秒） */
  onCommand: (cb: (action: 'play' | 'pause' | 'next' | 'previous' | 'seek', value?: number) => void) => () => void
}

/**
 * 平台能力聚合。每个 capability 可选，缺失即代表当前平台不支持该能力，
 * 调用方按现有 `if (platform.xxx)` 模式做能力探测与降级。
 */
/** v1.4.8-pre1 桌面全局媒体键（仅 Electron，移动端无） */
export interface MediaKeysSetResult {
  /** 全部键位注册成功为 true；关闭时恒 true */
  ok: boolean
  /**
   * partial：部分键位被占用；occupied：全部失败；not-ready：应用未就绪；error：异常；
   * requires-restart（v1.4.13-pre14）：本次启动已固定走另一条收键路径
   * （HardwareMediaKeyHandling 与 Windows SMTC 互斥，appendSwitch 只在 app ready 前有效），
   * 此时不注册也不反注册任何键位，需重启应用后生效。
   */
  reason?: 'not-ready' | 'occupied' | 'partial' | 'error' | 'requires-restart'
  /** 本次注册失败的键位（partial/occupied 时非空） */
  failedKeys?: string[]
  /** reason=error 时的原始错误文本 */
  error?: string
}

export interface PlatformMediaKeys {
  /** 开启/关闭全局媒体键注册，返回真实注册结果 */
  setEnabled: (enabled: boolean) => Promise<MediaKeysSetResult>
  /** 当前是否有任一媒体键已注册（主进程权威态） */
  getEnabled: () => Promise<boolean>
  /** 订阅来自主进程的媒体键命令，返回取消订阅函数 */
  onCommand: (cb: (command: 'toggle-play' | 'next' | 'prev' | 'stop') => void) => () => void
}

/** v1.4.20 外部 Agent 接入（MCP 本地服务，桌面端专属） */
export interface PlatformMcpToolSchema {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface PlatformMcpStatus {
  running: boolean
  port: number
  toolCount: number
  endpointFile: string
  error?: string
}

export interface PlatformMcpClientConfig {
  configJson: string
  prompt: string
  command: string
  args: string[]
  endpoint: string
}

export interface PlatformMcp {
  configure: (enabled: boolean) => Promise<PlatformMcpStatus>
  status: () => Promise<PlatformMcpStatus>
  publishTools: (tools: PlatformMcpToolSchema[]) => Promise<{ ok: boolean; count: number }>
  getConfig: () => Promise<PlatformMcpClientConfig>
  respond: (payload: { id: string; ok: boolean; message: string; needsConfirm?: boolean; error?: string }) => void
  onInvoke: (cb: (req: { id: string; tool: string; args: Record<string, unknown> }) => void) => () => void
}

/** v1.4.20 开机自启（Windows 计划任务；其他平台为系统登录项） */
export interface PlatformAutoStart {
  get: () => Promise<{ enabled: boolean; taskName: string }>
  set: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean; error?: string }>
}

/**
 * 按需版 ffmpeg 管理能力（桌面端专属）：状态查询、下载、检测系统 PATH、重置与进度订阅。
 * 仅当主进程报告 managed === true（按需版）时设置页才显示「ffmpeg 管理」入口；
 * 移动端 / 老 preload 无此 capability，自然隐藏。
 */
export interface PlatformFfmpeg {
  status: () => Promise<FfmpegStatus>
  download: () => Promise<FfmpegActionResult>
  detectPath: () => Promise<FfmpegActionResult>
  reset: () => Promise<FfmpegActionResult>
  onProgress: (callback: (progress: FfmpegProgress) => void) => () => void
}

/** v1.5.3 恢复初始设置：主进程/Rust 侧清理本机数据的结果 */
export interface PlatformResetResult {
  ok: boolean
  message?: string
}

export interface Platform {
  download?: PlatformDownload
  auth?: PlatformAuth
  biliRequest?: PlatformBiliRequest
  favorites?: PlatformFavorites
  lyrics?: PlatformLyrics
  storage?: PlatformStorage
  runtime?: PlatformRuntime
  fonts?: PlatformFonts
  shell?: PlatformShell
  tray?: PlatformTray
  miniWindow?: PlatformMiniWindow
  colorPicker?: PlatformColorPicker
  updater?: PlatformUpdater
  backup?: PlatformBackup
  webdavConfig?: PlatformWebdavConfig
  /** v1.4.15 歌单 M3U 导出/导入（系统文件对话框，桌面专属） */
  playlistFile?: PlatformPlaylistFile
  /** v1.4.15-pre5 本地音乐（递归扫描/读标签/失效检查，桌面专属；缺失即整块隐藏） */
  localMusic?: PlatformLocalMusic
  mvExport?: PlatformMvExport
  mediaNotify?: PlatformMediaNotify
  /** v1.4.8-pre1 桌面全局媒体键 */
  mediaKeys?: PlatformMediaKeys
  /** v1.4.11-pre3 AI 底座：Provider 配置（密钥经 safeStorage 加密，桌面端专属） */
  aiConfig?: PlatformAiConfig
  /** v1.4.13-pre1 用户画像外部文件 + 学习记录 */
  userProfile?: PlatformUserProfile
  /** v1.4.13-pre4 WorkBuddy 国内/国际版 */
  workbuddy?: PlatformWorkBuddy
  /** Trae 中国版（本机客户端 / CLI 登录态，桌面专属；缺失即视为不支持） */
  trae?: PlatformTrae
  /** v1.5.1 从旧 Electron 版完全迁移（仅 Rust 版提供；缺失即视为不适用） */
  migration?: PlatformMigration
  /** v1.4.13-pre14 原生确认框（dialog.showMessageBox），非桌面端缺失即降级 window.confirm */
  nativeDialog?: PlatformNativeDialog
  /** v1.4.20 外部 Agent 接入（MCP 本地服务） */
  mcp?: PlatformMcp
  /** v1.4.20 开机自启（计划任务） */
  autoStart?: PlatformAutoStart
  /** v1.4.22+ 按需版 ffmpeg 管理（设置 → 关于 → ffmpeg 管理） */
  ffmpeg?: PlatformFfmpeg
  /**
   * v1.5.3 恢复初始设置：清理主进程/Rust 侧本机数据（AI 配置、WorkBuddy/Trae 凭证、
   * 用户画像、WebDAV 配置等）。可选能力：非桌面端或老后端缺失时，调用方仅清 renderer localStorage。
   */
  resetAll?: () => Promise<PlatformResetResult>
}
