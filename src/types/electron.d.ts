export interface DesktopLyricState {
  /** 桌面歌词窗当前是否实际可见 */
  visible: boolean
  /** 用户意图：是否想显示桌面歌词（播放页按钮文字以此为准） */
  intent: boolean
  /** 播放页抑制中（播放页打开且主窗口聚焦，此时即使 intent=true 也不显示） */
  suppressed: boolean
}

/** v1.4.8-pre1 主进程投递给渲染层的媒体键命令名 */
export type MediaKeyCommand = 'toggle-play' | 'next' | 'prev' | 'stop'

export interface DownloadOptions {
  artist?: string
  title?: string
  lyricContent?: string
}

/** v1.4.6 MV 导出请求载荷（渲染层解析好音源/歌词后交给主进程） */
export interface MvExportPayload {
  title: string
  artist: string
  audioUrl: string
  coverUrl: string
  duration: number
  lyrics: { time: number; text: string }[]
  watermark: boolean
  /**
   * v1.4.9-pre3 无控件导出：true 时舞台隐藏进度条/时间/播放按钮/音量/循环，
   * 只留封面、歌曲信息、歌词与水印。缺省/false 保持既有画面（含控件）。
   */
  clean?: boolean
  /**
   * v1.4.10-pre1 音频可视化跟随（AppSettings.audioVisualizer）：true 时导出画面在封面下缘
   * 显示频谱柱状图（主进程先离线分析音频，把整曲频谱时间线注入离屏舞台）。
   * clean 为 true 时不显示（无控件导出不含可视化）。
   * 注：频谱数据本身（spectrum/spectrumHz/spectrumBars）由主进程注入离屏舞台，渲染层不传。
   */
  visualizer?: boolean
  /** 流畅度档位（快速/标准/流畅/极致），缺省标准 */
  smoothness?: string
  outputDir?: string
}

export interface MvExportProgress {
  /**
   * error：任务失败（与 done 分离，批量侧不会把失败当 100% 完成）；
   * analyze：v1.4.10-pre1 音频可视化的离线频谱分析（仅可视化开启时出现）
   */
  phase: 'audio' | 'analyze' | 'render' | 'compose' | 'done' | 'error'
  percent: number
  message?: string
  filePath?: string
}

/** v1.4.6 MV 导出能力（桌面端专属，electronAPI 平铺暴露） */
export interface MvExportApi {
  exportMvSingle: (payload: MvExportPayload, ownerTag?: string) => Promise<{ ok: boolean; filePath?: string; message?: string }>
  /** ownerTag：批量下载传 'batch'，取消按发起方隔离，不误杀并发中的单曲导出 */
  cancelMvExport: (ownerTag?: string) => Promise<{ ok: boolean }>
  onMvExportProgress: (callback: (progress: MvExportProgress) => void) => () => void
}

/**
 * 按需版 ffmpeg 管理（桌面端专属；含 ffmpeg 的版本 managed=false，设置页不显示入口）。
 * 字段与主进程 electron/ffmpeg.ts 的 FfmpegStatus / FfmpegProgress 保持一致。
 */
export type FfmpegSource = 'bundled' | 'downloaded' | 'path' | null
export type FfmpegPhase = 'downloading' | 'verifying' | 'done' | 'error'

export interface FfmpegProgress {
  received: number
  total: number
  percent: number
  phase: FfmpegPhase
  message?: string
}

export interface FfmpegStatus {
  managed: boolean
  ready: boolean
  source: FfmpegSource
  path: string | null
  version: string | null
  downloading: boolean
  received: number
  total: number
  percent: number
  error: string | null
}

export interface FfmpegActionResult {
  ok: boolean
  message?: string
  path?: string
  version?: string
  status?: FfmpegStatus
}

export interface FfmpegApi {
  status: () => Promise<FfmpegStatus>
  download: () => Promise<FfmpegActionResult>
  detectPath: () => Promise<FfmpegActionResult>
  reset: () => Promise<FfmpegActionResult>
  onProgress: (callback: (progress: FfmpegProgress) => void) => () => void
}

/**
 * v1.4.13-pre14 原生对话框能力：渲染层确认框交给主进程 dialog.showMessageBox。
 * 返回 true = 用户点「确定」；false = 取消 / 关闭对话框（语义同 window.confirm）。
 */
/** v1.4.20 外部 Agent 接入（MCP）——工具定义由渲染层发布给主进程 */
export interface McpToolSchema {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpStatusResult {
  running: boolean
  port: number
  toolCount: number
  endpointFile: string
  error?: string
}

export interface McpClientConfig {
  configJson: string
  prompt: string
  command: string
  args: string[]
  endpoint: string
}

export interface NativeDialogApi {
  confirm: (options: { message: string; detail?: string }) => Promise<boolean>
}

/** v1.4.15-pre5 本地音乐：扫描到的一个音频文件 */
export interface LocalScannedFile {
  filePath: string
  size: number
  /** 最后修改时间（ISO） */
  mtime: string
}

/** v1.4.15-pre5 本地音乐：扫描进度 */
export interface LocalScanProgress {
  scanned: number
  found: number
  current: string
  skipped: number
}

/** v1.4.15-pre5 本地音乐：扫描结果 */
export interface LocalScanResult {
  ok: boolean
  canceled?: boolean
  message?: string
  files?: LocalScannedFile[]
  /** 是否因为触到上限而提前停止 */
  truncated?: boolean
  truncatedReason?: string
  skipped?: number
}

export interface BiliApi {
  downloadAudio: (audioUrl: string, filename: string, customDir?: string, options?: DownloadOptions) => Promise<{
    filePath: string
    size: number
  }>
  downloadVideo: (videoUrl: string, audioUrl: string, filename: string, customDir?: string, options?: DownloadOptions) => Promise<{
    filePath: string
    size: number
  }>
  openDownloadDir: (dirPath?: string) => Promise<{ success: boolean }>
  /** 下载记录：检测记录文件是否仍存在于磁盘 */
  pathExists: (filePath: string) => Promise<boolean>
  /** 下载记录：用系统默认程序打开文件（message 非空为错误信息） */
  openRecordFile: (filePath: string) => Promise<{ success: boolean; message?: string }>
  /** 下载记录：在文件管理器中定位文件 */
  showRecordInFolder: (filePath: string) => Promise<{ success: boolean }>
  getDefaultDownloadDir: () => Promise<string>
  selectDownloadFolder: () => Promise<string | null>
  onDownloadProgress: (callback: (data: { filename: string; received: number; total: number; percent: number }) => void) => () => void
  qrGenerate: () => Promise<{
    url: string
    qrcodeKey: string
  }>
  qrPoll: (qrcodeKey: string) => Promise<{
    code: number
    status: number
    message: string
    url: string
  }>
  getCookies: () => Promise<{
    isLoggedIn: boolean
    sessdata: string
    biliJct: string
    dedeUserId: string
    dedeCkMd5?: string
  }>
  logout: () => Promise<{ success: boolean }>
  setCookies?: (payload: { sessdata: string; biliJct: string; dedeUserId: string; dedeCkMd5?: string }) => Promise<{ success: boolean; message?: string }>
  dealFavorite: (rid: number | string, addMediaIds: number[], delMediaIds?: number[]) => Promise<{ code: number; message: string }>
  fetchBiliJson: (path: string, params?: Record<string, string | number | boolean>) => Promise<unknown>
  openLoginWindow: () => Promise<{ success: boolean }>
}

export interface OiapiSong {
  name: string
  singer: string[]
  album: string
  mid: string
  id: string | number
  album_mid: string
  duration: number
  image: string
}

export interface OiapiLyricData {
  content?: string
  conteng?: string
  base64?: string
  cache?: boolean
  /**
   * v1.4.9-pre2 歌词双语：网易云 tlyric 翻译 LRC。
   * 可选字段，仅网易云源可能返回；QQ / LRCLIB 及旧版主进程不返回，读取方按缺省处理。
   */
  translation?: string
}

/** v1.3.7 网易云搜索行（duration 为毫秒） */
export interface NeteaseSong {
  name: string
  id: string | number
  artists?: { name?: string }[]
  album?: { name?: string }
  duration?: number
}

/** v1.3.7 LRCLIB 搜索行（列表接口不带歌词正文） */
export interface LrclibSong {
  id: string | number
  trackName: string
  artistName?: string
  albumName?: string
  duration?: number
  instrumental?: boolean
}

export interface LyricsApi {
  search: (keyword: string, page?: number, limit?: number) => Promise<OiapiSong[]>
  /** v1.4.21-pre1：mid 为 QQ 官方取词用的 songmid，缺省时走 OIAPI */
  get: (id: string | number, format?: 'lrc' | 'qrc' | 'ksc', mid?: string) => Promise<OiapiLyricData | null>
  /** v1.3.7 手动匹配多源：网易云（offset 翻页） */
  searchNetease: (keyword: string, offset?: number, limit?: number) => Promise<NeteaseSong[]>
  getNetease: (id: string | number) => Promise<OiapiLyricData | null>
  /** v1.3.7 手动匹配多源：LRCLIB（不支持翻页，失败返回空数组） */
  searchLrclib: (keyword: string) => Promise<LrclibSong[]>
  getLrclib: (id: string | number) => Promise<OiapiLyricData | null>
  /**
   * v1.4.16-pre4 本地歌词文件。
   *
   * readLocal：按「同目录同名」推导候选路径并逐个尝试（.lrc 优先 .txt），
   * 命中返回内容与实际路径，未命中返回 null。用于本地曲目自动匹配。
   *
   * pickLocal：弹系统文件选择框手动挑一个歌词文件。
   * 本地曲目与 B 站视频都能用——后者没有本地路径，只能手动导入。
   */
  readLocal: (audioPath: string) => Promise<LocalLyricFile | null>
  pickLocal: () => Promise<LocalLyricFile | null>
}

/** 本地歌词文件（主进程读取结果） */
export interface LocalLyricFile {
  content: string
  path: string
}

export interface PersistentStorageApi {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
  removeItem: (key: string) => Promise<void>
}






export interface TrayPlayerState {
  hasTrack: boolean
  title: string
  artist: string
  coverUrl: string
  isPlaying: boolean
  queueLength: number
  theme: 'light' | 'dark'
}

export type TrayPlayerCommand = 'toggle-play' | 'next' | 'prev'

export interface MiniLyricLine {
  time: number
  text: string
  /** v1.4.13-pre11 次级文本（译文 / AI 增强），显示在主行下方 */
  sub?: string
}

export interface MiniPlayerState {
  hasTrack: boolean
  title: string
  artist: string
  coverUrl: string
  isPlaying: boolean
  volume: number
  isMuted: boolean
  progress: number
  duration: number
  lyricLines: MiniLyricLine[]
  synced: boolean
  theme: 'light' | 'dark'
  lyricTextColor: string
  lyricControlColor: string
  /** 桌面歌词字号/粗细（v1.3.6） */
  lyricFontSize: number
  lyricFontWeight: number
  lyricFontFamily: string
  /** 播放顺序（v1.3.2）：供桌面歌词窗播放顺序按钮展示当前模式 */
  repeatMode: 'none' | 'all' | 'one' | 'shuffle'
  /** v1.3.10 自动颜色开关：歌词文字色（封面提色）/ 控件色（窗周围背景采样） */
  autoTextColor?: boolean
  autoControlColor?: boolean
  /** v1.3.10 自动算出的实际颜色（与手动色分离，歌词窗据此显示） */
  autoLyricTextColor?: string
  autoLyricControlColor?: string
  /** v1.4.5 用户主动选「不显示歌词」：歌词窗显示「无歌词」，区别于自动匹配失败 */
  noLyric?: boolean
  /**
   * v1.4.17：桌面歌词窗背景（底部控制坞那层玻璃底）的不透明度，0–100。
   *
   * 0 = 完全透明（只剩文字与图标浮在桌面上），100 = 当前默认的实心程度。
   * 无级调节，允许小数。
   */
  lyricBgOpacity?: number
}

export type MiniCommand =
  | { type: 'toggle' }
  | { type: 'next' }
  | { type: 'prev' }
  | { type: 'volume'; value: number }
  | { type: 'seek'; value: number }
  | { type: 'show-window' }
  | { type: 'cycle-repeat-mode' }
  | { type: 'show-lyric-window' }
  | { type: 'close-lyric-window' }
  | { type: 'show-player' }
  /** v1.4.18-pre2（B）：锁定整窗点击穿透 */
  | { type: 'toggle-lock' }
  /** v1.4.18-pre2（D）：切换置顶层级（always ⇄ normal） */
  | { type: 'cycle-layer' }
  /** v1.4.18-pre3（C）：切换静音 */
  | { type: 'toggle-mute' }
  /** v1.4.18-pre3（F）：滚轮缩放整窗 */
  | { type: 'zoom'; scale: number }
  | { type: 'update-lyric-appearance'; lyricTextColor?: string; lyricControlColor?: string; lyricFontSize?: number; lyricFontWeight?: number; lyricFontFamily?: string; autoLyricTextColor?: string; autoLyricControlColor?: string; autoTextColor?: boolean; autoControlColor?: boolean; lyricBgOpacity?: number }

export interface WebdavConfigInput {
  url: string
  username: string
  password: string
}
export interface WebdavConfigInfo {
  url: string
  username: string
  configured: boolean
}
export interface WebdavResult {
  ok: boolean
  status: number
  etag: string | null
  content: string | null
  message?: string
}

/** Trae 中国版凭据（与 electron/trae.ts 的 TraeCredential 同形） */
export type TraeEdition = 'cn'
export type TraeCredentialSource = 'desktop' | 'cli' | 'saved'

export interface TraeUidFusionInfo {
  businessUid?: string
  oldUid?: string
  newUid?: string
  businessStatus?: number
}

export interface TraeCredential {
  accessToken: string
  refreshToken?: string
  userId: string
  accountName?: string
  tenantId?: string
  host: string
  userRegion?: string
  uidFusionInfo?: TraeUidFusionInfo
  expiresAtMs: number
  refreshExpiresAtMs?: number
  edition: TraeEdition
  source: TraeCredentialSource
}

export interface TraeAccount {
  id: string
  accountName: string
  userId: string
  edition: TraeEdition
  source: TraeCredentialSource
  expiresAtMs: number
  refreshExpiresAtMs?: number
  active: boolean
}

/** trae:save-credential 回执（Trae 无网页登录流程，故无 login/poll 结果类型） */
export interface TraeSaveResult {
  ok: boolean
  message?: string
}

/** trae:credits 回执；上游不提供时为 null */
export type TraeCredits = { remaining: number; used: number } | null

/**
 * v1.5.1：从旧 Electron 版「完全迁移」到 Rust 版（仅 Rust/Tauri 版 shim 暴露）。
 * 对应 src-tauri/src/migration.rs 的 migration:detect 返回。
 */
export interface MigrationDetectResult {
  electronPresent: boolean
  electronInstalled: boolean
  electronAppPath: string
  uninstaller: string
  electronDataDir: string
  migrated: boolean
  dismissed: boolean
  shouldPrompt: boolean
  /** v1.5.2：旧版 Electron 的 Cookies 里是否有 B 站登录态 */
  cookiesAvailable?: boolean
  /** v1.5.2：旧版有 B 站登录 Cookie 而本版还没有 → 需要补迁账户 */
  cookiesPending?: boolean
  platform: string
}

/** migration:migrate 返回：复制了哪些文件、localStorage 全量键值、未能迁移的项目 */
export interface MigrationMigrateResult {
  ok: boolean
  copied: string[]
  skipped: string[]
  /** 旧版 Chromium localStorage 的键值（歌单/我喜欢/最近播放/下载记录等），由渲染层写入本版 localStorage */
  localStorage: Record<string, string>
  localStorageCount: number
  /** v1.5.2：从旧版 Cookies 迁过来的 B 站 Cookie 条数（0 表示旧版没有登录态） */
  cookiesMigrated?: number
  electronDataDir: string
}

/** migration:uninstall-electron 返回 */
export interface MigrationUninstallResult {
  ok: boolean
  message?: string
}

// 统一更新事件（整包 electron-updater + 渲染热补丁共用此通道）
export type UpdaterEvent =
  | { type: 'checking' }
  | { type: 'up-to-date'; version: string }
  | { type: 'available'; version: string; notes?: string }
  | { type: 'progress'; percent: number }
  | { type: 'downloaded'; version: string }
  | { type: 'manual'; url: string }
  | { type: 'renderer-available'; version: string }
  | { type: 'renderer-progress'; percent: number }
  | { type: 'renderer-ready-to-apply'; version: string }
  /** v1.4.14-pre1：OTA 已套用，实际生效版本变化（外壳版本不变，界面据此刷新） */
  | { type: 'version-changed'; version: string }
  /** v1.5.1：手动检查更新后提示已有 Rust 版本（Windows） */
  | { type: 'rust-available'; version?: string; url?: string }
  | { type: 'error'; message: string }

declare global {
  interface Window {
    electronAPI: {
      minimize: () => void
      maximize: () => void
      close: () => void
      isMaximized?: () => Promise<boolean>
      toggleFullscreen?: () => void
      isFullscreen?: () => Promise<boolean>
      setWindowButtonVisibility?: (visible: boolean) => void
      onMaximizedChange?: (callback: (isMaximized: boolean) => void) => () => void
      onFullscreenChange?: (callback: (isFullscreen: boolean) => void) => () => void
      updateTrayPlayerState?: (state: TrayPlayerState) => void
      onTrayPlayerCommand?: (callback: (command: TrayPlayerCommand) => void) => () => void
      /** v1.5.2：Linux Rust 版托盘样式切换（unified 统一弹窗 / native 系统原生菜单）；Electron 与其它平台不提供 */
      tray?: {
        setStyle?: (style: 'unified' | 'native') => Promise<{ ok: boolean }>
      }
      updateMiniPlayerState?: (state: MiniPlayerState) => void
      /** v1.4.21-pre1：仅进度变化的轻量通道 */
      updateMiniProgress?: (progress: number, duration: number) => void
      onMiniPlayerCommand?: (callback: (command: MiniCommand) => void) => () => void
      toggleDesktopLyric?: () => void
      /** 桌面歌词状态：visible=实际可见 / intent=用户意图（按钮文字跟随它）/ suppressed=播放页抑制中 */
      getDesktopLyricVisible?: () => Promise<DesktopLyricState>
      onDesktopLyricVisible?: (callback: (state: DesktopLyricState) => void) => () => void
      showDesktopLyric?: () => void
      hideDesktopLyric?: () => void
      /** 上报播放页（NowPlaying）开关状态，主进程据此计算桌面歌词抑制 */
      setNowPlayingOpen?: (open: boolean) => void
      onOpenNowPlaying?: (callback: () => void) => () => void
      /** v1.4.18-pre2：锁定态 / 锁定悬停 / 置顶层级变化 */
      onLock?: (callback: (v: { locked: boolean }) => void) => () => void
      onLockHover?: (callback: (v: { hovering: boolean }) => void) => () => void
      onLayer?: (callback: (v: { layer: 'always' | 'normal' }) => void) => () => void
      openExternal: (url: string) => Promise<void>
      listSystemFonts: () => Promise<string[]>
      openColorPicker?: (initialHex?: string) => Promise<string | null>
      getAppVersion?: () => Promise<string>
      checkForUpdate?: () => Promise<void>
      /** v1.5.1：关闭「已有 Rust 版本」提示（不再提示） */
      dismissRustPrompt?: () => Promise<{ ok: boolean }>
      quitAndInstall?: () => void
      applyRendererUpdate?: () => void
      notifyRendererReady?: () => void
      onUpdaterEvent?: (callback: (event: UpdaterEvent) => void) => () => void
      configureWebdav?: (cfg: WebdavConfigInput) => Promise<{ ok: boolean }>
      getWebdavConfig?: () => Promise<WebdavConfigInfo>
      testWebdav?: () => Promise<{ ok: boolean; message: string }>
      webdavGet?: (relPath: string) => Promise<WebdavResult>
      webdavPut?: (relPath: string, content: string, etag?: string) => Promise<WebdavResult>
      webdavDelete?: (relPath: string) => Promise<WebdavResult>
      clearWebdav?: () => Promise<{ ok: boolean }>
      saveBackupFile?: (content: string) => Promise<{ ok: boolean; canceled?: boolean; path?: string; message?: string }>
      openBackupFile?: () => Promise<{ ok: boolean; canceled?: boolean; path?: string; content?: string; message?: string }>
      deleteBackupFile?: (filePath: string) => Promise<{ ok: boolean; message?: string }>
      /** v1.4.15 歌单 M3U：另存为对话框 + 写 UTF-8 文本；取消时 canceled=true */
      playlistExportM3u?: (payload: { name: string; content: string }) => Promise<{ ok: boolean; canceled?: boolean; path?: string; message?: string }>
      /** v1.4.15 歌单 M3U：打开对话框 + 读回文本，解析在渲染层 */
      playlistImportM3u?: () => Promise<{ ok: boolean; canceled?: boolean; path?: string; content?: string; message?: string }>
      /** v1.4.15-pre5 本地音乐：选目录 */
      localMusicPickDir?: () => Promise<{ ok: boolean; canceled?: boolean; path?: string }>
      /** v1.4.15-pre5 本地音乐：递归扫描音频文件，进度经 localMusicOnProgress 回报 */
      localMusicScan?: (dirPath: string) => Promise<LocalScanResult>
      /** v1.4.15-pre5 本地音乐：取消正在进行的扫描 */
      localMusicCancel?: () => Promise<{ ok: boolean }>
      /** v1.4.15-pre5 本地音乐：读文件头尾字节，解析在渲染层 audioTags.ts */
      localMusicReadTags?: (filePath: string) => Promise<{ ok: boolean; head?: number[]; tail?: number[]; size?: number; message?: string }>
      /** v1.4.15-pre5 本地音乐：ffmpeg 兜底读标签 */
      localMusicReadTagsFallback?: (filePath: string) => Promise<{ ok: boolean; tags?: { title?: string; artist?: string; album?: string; duration?: number }; message?: string }>
      /** v1.4.15-pre5 本地音乐：检查文件是否还存在，返回缺失列表 */
      localMusicCheckExists?: (paths: string[]) => Promise<{ ok: boolean; missing: string[] }>
      /** v1.4.16-pre2 本地音乐：为一组本地文件授权（M3U 导入的本地路径条目） */
      localMusicAuthorizePaths?: (paths: string[]) => Promise<{ ok: boolean }>
      /** v1.4.15-pre5 本地音乐：订阅扫描进度，返回退订函数 */
      localMusicOnProgress?: (cb: (p: LocalScanProgress) => void) => () => void
      platform: string
      persistentStorage?: PersistentStorageApi
      /** v1.4.13-pre4 WorkBuddy 国内/国际版 */
      workbuddy?: {
        localCredentials: () => Promise<{ accessToken: string; region: 'cn' | 'global'; account?: string; expiresAt?: number }[]>
        savedCredential: () => Promise<{ accessToken: string; region: 'cn' | 'global'; account?: string; expiresAt?: number } | null>
        startLogin: (region: 'cn' | 'global') => Promise<{ ok: boolean; key?: string; message?: string }>
        pollLogin: (key: string) => Promise<{ status: 'pending' } | { status: 'ok'; credential: { accessToken: string; region: 'cn' | 'global'; account?: string; expiresAt?: number } } | { status: 'expired' }>
        saveCredential: (cred: unknown) => Promise<{ ok: boolean; message?: string }>
        models: (region: 'cn' | 'global', token: string) => Promise<{ id: string; name: string }[]>
        chat: (cred: unknown, model: string, messages: unknown[], temperature?: number) => Promise<string>
        /** v1.4.13-pre11 账号池 */
        accounts: () => Promise<{ id: string; region: 'cn' | 'global'; account: string; expiresAt: number; origin: 'local' | 'saved'; active: boolean }[]>
        /** v1.4.13-pre11 积分；上游不提供时为 null */
        credits: (cred: unknown) => Promise<{ remaining: number; used: number } | null>
        lastCredits: () => Promise<number>
      }
      /** Trae 中国版：本机客户端 / CLI 登录态 + 模型 + chat + 积分（无网页登录） */
      trae?: {
        localCredentials: () => Promise<TraeCredential[]>
        savedCredential: () => Promise<TraeCredential | null>
        saveCredential: (cred: TraeCredential) => Promise<TraeSaveResult>
        models: (region: string, token: string) => Promise<{ id: string; name: string }[]>
        chat: (cred: TraeCredential, model: string, messages: unknown[], temperature?: number) => Promise<string>
        accounts: () => Promise<TraeAccount[]>
        credits: (cred: TraeCredential) => Promise<TraeCredits>
        lastCredits: () => Promise<number>
      }
      /** v1.5.1：从旧 Electron 版完全迁移（仅 Rust/Tauri 版 shim 暴露；Electron 版自身不提供） */
      migration?: {
        detect: () => Promise<MigrationDetectResult>
        migrate: () => Promise<MigrationMigrateResult>
        dismiss: () => Promise<{ ok: boolean }>
        uninstallElectron: () => Promise<MigrationUninstallResult>
      }
      /** v1.5.3 恢复初始设置：清理主进程/Rust 侧本机数据（AI 配置、凭证、WebDAV 配置等）；老后端无此字段 */
      resetAll?: () => Promise<{ ok: boolean; message?: string }>
      /** v1.4.13-pre1 用户画像：外部文件编辑 + 学习记录 */
      userProfile?: {
        read: () => Promise<{ text: string; path: string }>
        open: () => Promise<{ ok: boolean; path?: string; message?: string }>
        reveal: () => Promise<{ ok: boolean; path?: string; message?: string }>
        getLearned: () => Promise<unknown>
        applyLearned: () => Promise<{ ok: boolean; message: string }>
        clearLearned: () => Promise<{ ok: boolean }>
        /** v1.4.14-pre3：liked / disliked 是用户显式表态，与 played / skipped 的隐式行为区分 */
        record: (
          kind: 'played' | 'skipped' | 'lyricReverted' | 'liked' | 'disliked',
          key?: string,
        ) => Promise<{ ok: boolean }>
        recordPlaylist: (tracks: number) => Promise<{ ok: boolean }>
        writeText?: (text: string) => Promise<{ ok: boolean; message?: string }>
        setLearned?: (signals: unknown) => Promise<{ ok: boolean; message?: string }>
      }
      /** v1.4.11-pre3 AI 底座：Provider 配置读写（密钥在主进程经 safeStorage 加密落盘） */
      aiConfig?: {
        get: () => Promise<import('./index').AiSettings>
        set: (config: import('./index').AiSettings) => Promise<{ ok: boolean }>
      }
      biliApi: BiliApi
      lyricsApi: LyricsApi
      /** v1.4.8-pre1 全局媒体键（globalShortcut，桌面专属）；pre5 起回报失败键位 */
      setMediaKeysEnabled?: (enabled: boolean) => Promise<{
        ok: boolean
        reason?: 'not-ready' | 'occupied' | 'partial' | 'error'
        failedKeys?: string[]
        error?: string
      }>
      getMediaKeysEnabled?: () => Promise<boolean>
      onMediaKeyCommand?: (callback: (command: MediaKeyCommand) => void) => () => void
      exportMvSingle?: MvExportApi['exportMvSingle']
      cancelMvExport?: MvExportApi['cancelMvExport']
      onMvExportProgress?: MvExportApi['onMvExportProgress']
      /** 按需版 ffmpeg 管理（状态/下载/检测 PATH/重置/进度）；老 preload 无此字段 */
      ffmpegApi?: FfmpegApi
      /** v1.4.13-pre14 原生确认框（dialog.showMessageBox）；老 preload 无此字段，调用方降级 window.confirm */
      nativeDialog?: NativeDialogApi
      /** v1.4.20 外部 Agent 接入（MCP 本地服务） */
      mcpConfigure?: (enabled: boolean) => Promise<McpStatusResult>
      mcpStatus?: () => Promise<McpStatusResult>
      mcpPublishTools?: (tools: McpToolSchema[]) => Promise<{ ok: boolean; count: number }>
      mcpGetConfig?: () => Promise<McpClientConfig>
      mcpRespond?: (payload: { id: string; ok: boolean; message: string; needsConfirm?: boolean; error?: string }) => void
      onMcpInvoke?: (callback: (req: { id: string; tool: string; args: Record<string, unknown> }) => void) => () => void
      /** v1.4.20 开机自启（Windows 计划任务） */
      autoStartGet?: () => Promise<{ enabled: boolean; taskName: string }>
      autoStartSet?: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean; error?: string }>
    }
  }
}
