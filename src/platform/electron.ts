/**
 * Electron 平台实现：把 window.electronAPI 的对应方法逐字段包装成平台无关的 Platform。
 *
 * 无业务逻辑，纯转发。每个 capability 用 getter 在访问时动态读取 window.electronAPI，
 * 与现状 `if (window.electronAPI?.xxx)` 的运行时能力探测语义完全等价：
 * electronAPI 缺失（如 SSR）或某子能力不存在时，对应字段返回 undefined，调用方走降级分支。
 */

import type { Platform } from './types'

function api() {
  return typeof window !== 'undefined' ? window.electronAPI : undefined
}

export const electronPlatform: Platform = {
  get download() {
    return api()?.biliApi
  },
  get auth() {
    return api()?.biliApi
  },
  get biliRequest() {
    return api()?.biliApi
  },
  get favorites() {
    return api()?.biliApi
  },
  get lyrics() {
    return api()?.lyricsApi
  },
  get storage() {
    const a = api()
    return a?.webdavGet || a?.webdavPut || a?.webdavDelete
      ? { webdavGet: a.webdavGet, webdavPut: a.webdavPut, webdavDelete: a.webdavDelete }
      : undefined
  },
  get runtime() {
    const a = api()
    return a
      ? { platform: a.platform, persistentStorage: a.persistentStorage, notifyRendererReady: a.notifyRendererReady }
      : undefined
  },
  /** v1.4.13-pre4 WorkBuddy 国内/国际版 */
  get workbuddy() {
    const a = api()
    return a?.workbuddy ? a.workbuddy : undefined
  },
  /** Trae 中国版（本机客户端 / CLI 登录态）；老 preload 或移动端缺失即 undefined */
  get trae() {
    const a = api()
    return a?.trae ? a.trae : undefined
  },
  /** v1.4.13-pre14 原生确认框：缺失（老 preload / 非桌面）时调用方降级 window.confirm */
  get nativeDialog() {
    const confirm = api()?.nativeDialog?.confirm
    return confirm ? { confirm } : undefined
  },
  /** v1.4.13-pre1 用户画像：外部文件编辑 + 学习记录 */
  get userProfile() {
    const a = api()
    return a?.userProfile
      ? {
          read: a.userProfile.read,
          open: a.userProfile.open,
          reveal: a.userProfile.reveal,
          getLearned: a.userProfile.getLearned,
          applyLearned: a.userProfile.applyLearned,
          clearLearned: a.userProfile.clearLearned,
          record: a.userProfile.record,
          recordPlaylist: a.userProfile.recordPlaylist,
          writeText: a.userProfile.writeText,
          setLearned: a.userProfile.setLearned,
        }
      : undefined
  },
  /** v1.4.11-pre3 AI 底座：Provider 配置读写（密钥在主进程 safeStorage 加密落盘） */
  get aiConfig() {
    const a = api()
    return a?.aiConfig ? { get: a.aiConfig.get, set: a.aiConfig.set } : undefined
  },
  /** v1.4.4-pre1：系统字体枚举（UI 层 FontSelect 用，非 Electron 走内置保底列表） */
  get fonts() {
    const a = api()
    return a ? { listSystemFonts: a.listSystemFonts } : undefined
  },
  /** v1.4.4-pre1：桌面壳（窗口控制/最大化/全屏/标题栏按钮/外部链接），手机端无此能力 */
  get shell() {
    const a = api()
    if (!a) return undefined
    return {
      minimize: a.minimize,
      maximize: a.maximize,
      close: a.close,
      isMaximized: a.isMaximized,
      onMaximizedChange: a.onMaximizedChange,
      toggleFullscreen: a.toggleFullscreen,
      isFullscreen: a.isFullscreen,
      onFullscreenChange: a.onFullscreenChange,
      setWindowButtonVisibility: a.setWindowButtonVisibility,
      openExternal: a.openExternal,
    }
  },
  /** v1.4.4-pre1：托盘（播放状态推送与菜单命令订阅），手机端无此能力；v1.5.2 增 Linux Rust 版样式切换 */
  get tray() {
    const a = api()
    return a
      ? {
          updateTrayPlayerState: a.updateTrayPlayerState,
          onTrayPlayerCommand: a.onTrayPlayerCommand,
          setStyle: a.tray?.setStyle,
        }
      : undefined
  },
  /** v1.4.4-pre2：桌面歌词/迷你窗（状态推送、命令订阅、歌词可见态、播放页开关），手机端无此能力 */
  get miniWindow() {
    const a = api()
    if (!a) return undefined
    return {
      updateMiniPlayerState: a.updateMiniPlayerState,
      updateMiniProgress: a.updateMiniProgress,
      onMiniPlayerCommand: a.onMiniPlayerCommand,
      toggleDesktopLyric: a.toggleDesktopLyric,
      getDesktopLyricVisible: a.getDesktopLyricVisible,
      onDesktopLyricVisible: a.onDesktopLyricVisible,
      setNowPlayingOpen: a.setNowPlayingOpen,
      onOpenNowPlaying: a.onOpenNowPlaying,
    }
  },
  /** v1.4.4-pre2：全局取色器（仅 Windows 暴露），缺失时 ColorField 回退原生 input[type=color] */
  get colorPicker() {
    const a = api()
    return a ? { openColorPicker: a.openColorPicker } : undefined
  },
  /** v1.4.4-pre2：更新（版本号/检查/事件订阅/重启安装/应用界面更新），鸿蒙端不提供 */
  get updater() {
    const a = api()
    if (!a) return undefined
    return {
      getAppVersion: a.getAppVersion,
      checkForUpdate: a.checkForUpdate,
      dismissRustPrompt: a.dismissRustPrompt,
      quitAndInstall: a.quitAndInstall,
      applyRendererUpdate: a.applyRendererUpdate,
      onUpdaterEvent: a.onUpdaterEvent,
    }
  },
  /** v1.4.4-pre3：本地备份文件对话框（导出/读取/删除 .bmback），手机端无此能力 */
  get backup() {
    const a = api()
    if (!a) return undefined
    return {
      saveBackupFile: a.saveBackupFile,
      openBackupFile: a.openBackupFile,
      deleteBackupFile: a.deleteBackupFile,
    }
  },
  /** v1.4.4-pre3：WebDAV 连接配置（读取/保存/测试），缺失时 Settings 的 WebDAV 段降级 */
  get webdavConfig() {
    const a = api()
    if (!a) return undefined
    return {
      getWebdavConfig: a.getWebdavConfig,
      configureWebdav: a.configureWebdav,
      testWebdav: a.testWebdav,
    }
  },
  /** v1.4.15：歌单 M3U 导出/导入（系统文件对话框），缺失时歌单页隐藏入口 */
  get playlistFile() {
    const a = api()
    const exportM3u = a?.playlistExportM3u
    const importM3u = a?.playlistImportM3u
    return exportM3u && importM3u ? { playlistExportM3u: exportM3u, playlistImportM3u: importM3u } : undefined
  },
  /** v1.4.15-pre5：本地音乐（扫描/读标签/失效检查），缺失时本地音乐入口整块隐藏 */
  get localMusic() {
    const a = api()
    const scan = a?.localMusicScan
    const pickDir = a?.localMusicPickDir
    return scan && pickDir
      ? {
          localMusicPickDir: pickDir,
          localMusicScan: scan,
          localMusicCancel: a.localMusicCancel,
          localMusicReadTags: a.localMusicReadTags,
          localMusicReadTagsFallback: a.localMusicReadTagsFallback,
          localMusicCheckExists: a.localMusicCheckExists,
          localMusicAuthorizePaths: a.localMusicAuthorizePaths,
          localMusicOnProgress: a.localMusicOnProgress,
        }
      : undefined
  },
  /** v1.4.6：MV 导出（离屏渲染 + ffmpeg 稀疏合成），桌面端专属 */
  /** v1.4.8-pre1：桌面全局媒体键（globalShortcut），仅 Electron 提供，移动端无 */
  get mediaKeys() {
    const a = api()
    const setEnabled = a?.setMediaKeysEnabled
    if (!setEnabled) return undefined
    return {
      setEnabled,
      getEnabled: a?.getMediaKeysEnabled ?? (async () => false),
      onCommand: a?.onMediaKeyCommand ?? (() => () => {}),
    }
  },
  get mvExport() {
    const a = api()
    return a?.exportMvSingle || a?.onMvExportProgress
      ? {
          exportMvSingle: a.exportMvSingle,
          cancelMvExport: a.cancelMvExport,
          onMvExportProgress: a.onMvExportProgress,
        }
      : undefined
  },
  /** v1.4.20：外部 Agent 接入（MCP 本地服务） */
  get mcp() {
    const a = api()
    if (!a?.mcpConfigure || !a.mcpStatus || !a.mcpPublishTools || !a.mcpGetConfig || !a.mcpRespond || !a.onMcpInvoke) {
      return undefined
    }
    return {
      configure: a.mcpConfigure,
      status: a.mcpStatus,
      publishTools: a.mcpPublishTools,
      getConfig: a.mcpGetConfig,
      respond: a.mcpRespond,
      onInvoke: a.onMcpInvoke,
    }
  },
  /** v1.4.20：开机自启（Windows 计划任务） */
  get autoStart() {
    const a = api()
    if (!a?.autoStartGet || !a.autoStartSet) return undefined
    return { get: a.autoStartGet, set: a.autoStartSet }
  },
  /** v1.4.22+：按需版 ffmpeg 管理（状态/下载/检测 PATH/重置/进度），老 preload 或移动端缺失即 undefined */
  get ffmpeg() {
    const a = api()?.ffmpegApi
    if (!a || !a.status || !a.download || !a.detectPath || !a.reset || !a.onProgress) return undefined
    return {
      status: a.status,
      download: a.download,
      detectPath: a.detectPath,
      reset: a.reset,
      onProgress: a.onProgress,
    }
  },
  /** v1.5.1：从旧 Electron 版完全迁移（仅 Rust 版 shim 暴露；Electron 版自身与移动端缺失即 undefined） */
  get migration() {
    const m = api()?.migration
    if (!m || !m.detect || !m.migrate || !m.dismiss || !m.uninstallElectron) return undefined
    return m
  },
  /** v1.5.3：恢复初始设置（清理主进程本机数据）；老 preload 或非桌面端缺失即 undefined，调用方只清 localStorage */
  get resetAll() {
    const fn = api()?.resetAll
    return fn ? () => fn() : undefined
  },
}
