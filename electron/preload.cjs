const { contextBridge, ipcRenderer } = require('electron')

console.log('[preload] Electron preload script starting...')

const biliApi = {
  // 下载音频文件到本地
  downloadAudio: (audioUrl, filename, customDir, options) =>
    ipcRenderer.invoke('bili:downloadAudio', audioUrl, filename, customDir, options),

  // 下载视频（合并画面+声音）
  downloadVideo: (videoUrl, audioUrl, filename, customDir, options) =>
    ipcRenderer.invoke('bili:downloadVideo', videoUrl, audioUrl, filename, customDir, options),

  // 打开下载目录
  openDownloadDir: (dirPath) =>
    ipcRenderer.invoke('bili:openDownloadDir', dirPath),
  // 下载记录：检测记录文件是否仍存在
  pathExists: (filePath) =>
    ipcRenderer.invoke('bili:pathExists', filePath),
  // 下载记录：用系统默认程序打开文件
  openRecordFile: (filePath) =>
    ipcRenderer.invoke('bili:openRecordFile', filePath),
  // 下载记录：在文件管理器中定位文件
  showRecordInFolder: (filePath) =>
    ipcRenderer.invoke('bili:showRecordInFolder', filePath),
  // 获取系统默认下载目录
  getDefaultDownloadDir: () =>
    ipcRenderer.invoke('bili:getDefaultDownloadDir'),
  // 选择下载目录
  selectDownloadFolder: () =>
    ipcRenderer.invoke('bili:selectDownloadFolder'),
  // 保存歌词文件


  // 下载进度回调
  onDownloadProgress: (callback) => {
    const listener = (_event, data) => callback(data)
    ipcRenderer.on('bili:download-progress', listener)
    return () => ipcRenderer.removeListener('bili:download-progress', listener)
  },

  // 扫码登录
  qrGenerate: () =>
    ipcRenderer.invoke('bili:qrGenerate'),

  qrPoll: (qrcodeKey) =>
    ipcRenderer.invoke('bili:qrPoll', qrcodeKey),

  getCookies: () =>
    ipcRenderer.invoke('bili:getCookies'),

  setCookies: (payload) =>
    ipcRenderer.invoke('bili:setCookies', payload),

  // 收藏到 B站收藏夹
  dealFavorite: (rid, addMediaIds, delMediaIds) =>
    ipcRenderer.invoke('bili:dealFavorite', rid, addMediaIds, delMediaIds),
  fetchBiliJson: (path, params) =>
    ipcRenderer.invoke('bili:fetchBiliJson', path, params),

  // 打开 B站官方登录页窗口（账号密码 / 短信 / 扫码，人机验证由官方页处理）
  openLoginWindow: () =>
    ipcRenderer.invoke('bili:openLoginWindow'),

  logout: () =>
    ipcRenderer.invoke('bili:logout'),
}

const lyricsApi = {
  // 搜索 QQ 音乐歌词候选
  search: (keyword, page, limit) =>
    ipcRenderer.invoke('lyrics:search', keyword, page, limit),

  // 获取指定歌曲的 LRC 歌词（v1.4.21：mid 为 QQ 官方取词用的 songmid，缺省走 OIAPI）
  get: (id, format, mid) =>
    ipcRenderer.invoke('lyrics:get', id, format, mid),

  // v1.3.7 手动匹配多源：网易云（offset 翻页）
  searchNetease: (keyword, offset, limit) =>
    ipcRenderer.invoke('lyrics:search-netease', keyword, offset, limit),
  getNetease: (id) =>
    ipcRenderer.invoke('lyrics:get-netease', id),

  // v1.3.7 手动匹配多源：LRCLIB（不支持翻页）
  searchLrclib: (keyword) =>
    ipcRenderer.invoke('lyrics:search-lrclib', keyword),
  getLrclib: (id) =>
    ipcRenderer.invoke('lyrics:get-lrclib', id),

  // v1.4.16-pre4 本地歌词：同目录同名自动匹配 / 手动选文件
  readLocal: (audioPath) =>
    ipcRenderer.invoke('lyrics:read-local', audioPath),
  pickLocal: () =>
    ipcRenderer.invoke('lyrics:pick-local'),
}

const persistentStorage = {
  getItem: (key) => ipcRenderer.invoke('persistent-storage:get', key),
  setItem: (key, value) => ipcRenderer.invoke('persistent-storage:set', key, value),
  removeItem: (key) => ipcRenderer.invoke('persistent-storage:remove', key),
}

// 按需版 ffmpeg 管理：状态查询 / 下载 / 检测系统 PATH / 重置 / 进度订阅
const ffmpegApi = {
  status: () => ipcRenderer.invoke('ffmpeg:status'),
  download: () => ipcRenderer.invoke('ffmpeg:download'),
  detectPath: () => ipcRenderer.invoke('ffmpeg:detect-path'),
  reset: () => ipcRenderer.invoke('ffmpeg:reset'),
  onProgress: (callback) => {
    const listener = (_event, data) => callback(data)
    ipcRenderer.on('ffmpeg:progress', listener)
    return () => ipcRenderer.removeListener('ffmpeg:progress', listener)
  },
}

// v1.4.11-pre3 AI 底座：Provider 配置读写（密钥在主进程经 safeStorage 加密落盘）
const aiConfig = {
  get: () => ipcRenderer.invoke('ai:get-config'),
  set: (config) => ipcRenderer.invoke('ai:set-config', config),
}

// v1.4.13-pre1 用户画像：外部文件编辑 + 学习记录
const userProfile = {
  read: () => ipcRenderer.invoke('profile:read'),
  open: () => ipcRenderer.invoke('profile:open'),
  reveal: () => ipcRenderer.invoke('profile:reveal'),
  getLearned: () => ipcRenderer.invoke('profile:get-learned'),
  applyLearned: () => ipcRenderer.invoke('profile:apply-learned'),
  clearLearned: () => ipcRenderer.invoke('profile:clear-learned'),
  record: (kind, key) => ipcRenderer.invoke('profile:record', kind, key),
  recordPlaylist: (tracks) => ipcRenderer.invoke('profile:record-playlist', tracks),
  writeText: (text) => ipcRenderer.invoke('profile:write-text', text),
  setLearned: (signals) => ipcRenderer.invoke('profile:set-learned', signals),
}

contextBridge.exposeInMainWorld('electronAPI', {
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  toggleFullscreen: () => ipcRenderer.send('window:toggle-fullscreen'),
  isFullscreen: () => ipcRenderer.invoke('window:isFullscreen'),
  setWindowButtonVisibility: (visible) => ipcRenderer.send('window:set-button-visibility', Boolean(visible)),
  onMaximizedChange: (callback) => {
    const listener = (_event, value) => callback(Boolean(value))
    ipcRenderer.on('window:maximized-change', listener)
    return () => ipcRenderer.removeListener('window:maximized-change', listener)
  },
  onFullscreenChange: (callback) => {
    const listener = (_event, value) => callback(Boolean(value))
    ipcRenderer.on('window:fullscreen-change', listener)
    return () => ipcRenderer.removeListener('window:fullscreen-change', listener)
  },
  updateTrayPlayerState: (state) => ipcRenderer.send('tray:player-state', state),
  onTrayPlayerCommand: (callback) => {
    const listener = (_event, command) => callback(command)
    ipcRenderer.on('tray:player-command', listener)
    return () => ipcRenderer.removeListener('tray:player-command', listener)
  },
  // v1.5.3：Linux 托盘样式切换（unified 自绘弹窗 / native 原生菜单）
  tray: {
    setStyle: (style) => ipcRenderer.invoke('tray:set-style', style),
    getStyle: () => ipcRenderer.invoke('tray:get-style'),
  },
  // 迷你窗口（桌面歌词/悬浮窗）状态同步与命令
  updateMiniPlayerState: (state) => ipcRenderer.send('mini:state', state),
  // v1.4.21-pre1：仅进度变化的轻量通道，避免每 250ms 重发整份歌词数组
  updateMiniProgress: (progress, duration) => ipcRenderer.send('mini:progress', progress, duration),
  onMiniPlayerCommand: (callback) => {
    const listener = (_event, cmd) => callback(cmd)
    ipcRenderer.on('mini:player-command', listener)
    return () => ipcRenderer.removeListener('mini:player-command', listener)
  },
  toggleDesktopLyric: () => ipcRenderer.send('mini:toggle-lyric'),
  getDesktopLyricVisible: () => ipcRenderer.invoke('mini:get-lyric-visible'),
  showDesktopLyric: () => ipcRenderer.send('mini:show-lyric'),
  hideDesktopLyric: () => ipcRenderer.send('mini:hide-lyric'),
  onOpenNowPlaying: (callback) => {
    const listener = () => callback()
    ipcRenderer.on('mini:open-now-playing', listener)
    return () => ipcRenderer.removeListener('mini:open-now-playing', listener)
  },
  onDesktopLyricVisible: (callback) => {
    // v1.3.1：载荷由 boolean 变为 { visible, intent, suppressed }，兼容旧 boolean
    const listener = (_event, state) => {
      if (state && typeof state === 'object') callback(state)
      else callback(Boolean(state))
    }
    ipcRenderer.on('mini:lyric-visible', listener)
    return () => ipcRenderer.removeListener('mini:lyric-visible', listener)
  },
  setNowPlayingOpen: (open) => ipcRenderer.send('mini:set-now-playing', Boolean(open)),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  // v1.3.8 枚举系统字体（主进程按平台分发）
  listSystemFonts: () => ipcRenderer.invoke('system-fonts:list'),
  // v1.3.9 全局放大镜取色器（desktopCapturer 抓屏 → 取色窗 → 回传 hex，取消返回 null）
  openColorPicker: (initialHex) => ipcRenderer.invoke('color-picker:open', initialHex),
  getAppVersion: () => ipcRenderer.invoke('app:get-version'),
  // v1.5.3：恢复初始设置（主进程删除配置类文件 + 清 B 站登录 cookie；渲染层另行清理 localStorage）
  resetAll: () => ipcRenderer.invoke('app:reset-data'),
  checkForUpdate: () => ipcRenderer.invoke('updater:check'),
  // v1.5.1：关闭「已有 Rust 版本」的更新提示（持久化到主进程 userData）
  dismissRustPrompt: () => ipcRenderer.invoke('updater:rust-prompt-dismiss'),
  quitAndInstall: () => ipcRenderer.send('updater:quit-and-install'),
  applyRendererUpdate: () => ipcRenderer.send('updater:apply-now'),
  notifyRendererReady: () => ipcRenderer.send('updater:renderer-ready'),
  onUpdaterEvent: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('updater:event', listener)
    return () => ipcRenderer.removeListener('updater:event', listener)
  },
  configureWebdav: (cfg) => ipcRenderer.invoke('webdav:configure', cfg),
  getWebdavConfig: () => ipcRenderer.invoke('webdav:get-config'),
  testWebdav: () => ipcRenderer.invoke('webdav:test'),
  webdavGet: (relPath) => ipcRenderer.invoke('webdav:get', relPath),
  webdavPut: (relPath, content, etag) => ipcRenderer.invoke('webdav:put', relPath, content, etag),
  webdavDelete: (relPath) => ipcRenderer.invoke('webdav:delete', relPath),
  clearWebdav: () => ipcRenderer.invoke('webdav:clear'),
  // v1.4.6 单首 MV 导出（离屏渲染 + ffmpeg 稀疏合成）；ownerTag 用于取消隔离（v1.4.7-pre1）
  exportMvSingle: (payload, ownerTag) =>
    ipcRenderer.invoke('mv:exportSingle', payload, ownerTag),
  cancelMvExport: (ownerTag) =>
    ipcRenderer.invoke('mv:cancel', ownerTag),
  onMvExportProgress: (callback) => {
    const listener = (_event, data) => callback(data)
    ipcRenderer.on('mv:export-progress', listener)
    return () => ipcRenderer.removeListener('mv:export-progress', listener)
  },
  // v1.4.3-pre6 备份：文件对话框读写（主进程搬运 .bmback 文本）
  saveBackupFile: (content) => ipcRenderer.invoke('backup:saveFile', content),
  openBackupFile: () => ipcRenderer.invoke('backup:openFile'),
  deleteBackupFile: (filePath) => ipcRenderer.invoke('backup:deleteFile', filePath),
  // v1.4.15 歌单 M3U 导出/导入：系统「另存为 / 打开」对话框 + 文本搬运
  playlistExportM3u: (payload) => ipcRenderer.invoke('playlist:exportM3u', payload),
  playlistImportM3u: () => ipcRenderer.invoke('playlist:importM3u'),
  localMusicPickDir: () => ipcRenderer.invoke('localMusic:pickDir'),
  localMusicScan: (dirPath) => ipcRenderer.invoke('localMusic:scan', dirPath),
  localMusicCancel: () => ipcRenderer.invoke('localMusic:cancel'),
  localMusicReadTags: (filePath) => ipcRenderer.invoke('localMusic:readTags', filePath),
  localMusicReadTagsFallback: (filePath) => ipcRenderer.invoke('localMusic:readTagsFallback', filePath),
  localMusicCheckExists: (paths) => ipcRenderer.invoke('localMusic:checkExists', paths),
  localMusicAuthorizePaths: (paths) => ipcRenderer.invoke('localMusic:authorizePaths', paths),
  localMusicOnProgress: (cb) => {
    const listener = (_e, p) => cb(p)
    ipcRenderer.on('localMusic:scanProgress', listener)
    return () => ipcRenderer.removeListener('localMusic:scanProgress', listener)
  },
  // v1.4.8-pre1 桌面全局媒体键（globalShortcut）
  setMediaKeysEnabled: (enabled) => ipcRenderer.invoke('mediaKeys:set-enabled', enabled),
  getMediaKeysEnabled: () => ipcRenderer.invoke('mediaKeys:get-enabled'),
  onMediaKeyCommand: (callback) => {
    const listener = (_event, command) => callback(command)
    ipcRenderer.on('mediaKeys:command', listener)
    return () => ipcRenderer.removeListener('mediaKeys:command', listener)
  },
  // v1.4.20 外部 Agent 接入（MCP 本地服务）+ 开机自启（Windows 计划任务）
  mcpConfigure: (enabled) => ipcRenderer.invoke('mcp:configure', enabled),
  mcpStatus: () => ipcRenderer.invoke('mcp:status'),
  mcpPublishTools: (tools) => ipcRenderer.invoke('mcp:publish-tools', tools),
  mcpGetConfig: () => ipcRenderer.invoke('mcp:get-config'),
  mcpRespond: (payload) => ipcRenderer.send('mcp:respond', payload),
  onMcpInvoke: (callback) => {
    const listener = (_event, req) => callback(req)
    ipcRenderer.on('mcp:invoke', listener)
    return () => ipcRenderer.removeListener('mcp:invoke', listener)
  },
  autoStartGet: () => ipcRenderer.invoke('autostart:get'),
  autoStartSet: (enabled) => ipcRenderer.invoke('autostart:set', enabled),
  platform: process.platform,
  persistentStorage,
  aiConfig,
  userProfile,
  // v1.4.13-pre3 主题化图标：切换主题后让主进程换窗口与托盘图标
  applyThemeIcon: (themeId, mode) => ipcRenderer.invoke('theme:apply-icon', themeId, mode),
  // v1.4.13-pre4 WorkBuddy：本地凭据 / 网页登录 / 模型 / chat
  workbuddy: {
    localCredentials: () => ipcRenderer.invoke('wb:local-credentials'),
    savedCredential: () => ipcRenderer.invoke('wb:saved-credential'),
    startLogin: (region) => ipcRenderer.invoke('wb:start-login', region),
    pollLogin: (key) => ipcRenderer.invoke('wb:poll-login', key),
    saveCredential: (cred) => ipcRenderer.invoke('wb:save-credential', cred),
    models: (region, token) => ipcRenderer.invoke('wb:models', region, token),
    chat: (cred, model, messages, temperature) => ipcRenderer.invoke('wb:chat', cred, model, messages, temperature),
    // v1.4.13-pre11 账号池与积分
    accounts: () => ipcRenderer.invoke('wb:accounts'),
    credits: (cred) => ipcRenderer.invoke('wb:credits', cred),
    lastCredits: () => ipcRenderer.invoke('wb:last-credits'),
  },
  // Trae 中国版：本机客户端 / CLI 登录态 / 模型 / chat / 积分（无网页登录，通道与 shim.js 的 traeApi 一致）
  trae: {
    localCredentials: () => ipcRenderer.invoke('trae:local-credentials'),
    savedCredential: () => ipcRenderer.invoke('trae:saved-credential'),
    saveCredential: (cred) => ipcRenderer.invoke('trae:save-credential', cred),
    models: (region, token) => ipcRenderer.invoke('trae:models', region, token),
    chat: (cred, model, messages, temperature) => ipcRenderer.invoke('trae:chat', cred, model, messages, temperature),
    accounts: () => ipcRenderer.invoke('trae:accounts'),
    credits: (cred) => ipcRenderer.invoke('trae:credits', cred),
    lastCredits: () => ipcRenderer.invoke('trae:last-credits'),
  },
  biliApi,
  lyricsApi,
  ffmpegApi,
  // v1.4.13-pre14 原生确认框：交给主进程 dialog.showMessageBox，替代渲染层 window.confirm
  nativeDialog: {
    confirm: (options) => ipcRenderer.invoke('dialog:confirm', options),
  },
})
