(function () {
  if (window.electronAPI) return;
  var TAURI = window.__TAURI__ || {};
  var core = TAURI.core || {};
  function rawInvoke(cmd, args) {
    if (core.invoke) return core.invoke(cmd, args || {});
    if (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke) {
      return window.__TAURI_INTERNALS__.invoke(cmd, args || {});
    }
    return Promise.reject(new Error('Tauri IPC 不可用'));
  }
  function call(channel, args) {
    return rawInvoke('ipc_call', { channel: channel, args: args || [] }).catch(function (e) {
      var msg = typeof e === 'string' ? e : (e && e.message) || JSON.stringify(e);
      throw new Error(msg);
    });
  }
  function send(channel, args) {
    call(channel, args || []).catch(function () {});
  }
  function listen(event, cb) {
    var disposed = false;
    var unlisten = null;
    var ev = TAURI.event || (window.__TAURI__ && window.__TAURI__.event);
    if (!ev || !ev.listen) return function () {};
    ev.listen(event, function (e) { cb(e.payload); }).then(function (u) {
      if (disposed) { try { u(); } catch (e) {} } else { unlisten = u; }
    }).catch(function () {});
    return function () {
      disposed = true;
      if (unlisten) { try { unlisten(); } catch (e) {} unlisten = null; }
    };
  }

  var biliApi = {
    downloadAudio: function (audioUrl, filename, customDir, options) { return call('bili:downloadAudio', [audioUrl, filename, customDir, options]); },
    downloadVideo: function (videoUrl, audioUrl, filename, customDir, options) { return call('bili:downloadVideo', [videoUrl, audioUrl, filename, customDir, options]); },
    openDownloadDir: function (dirPath) { return call('bili:openDownloadDir', [dirPath]); },
    pathExists: function (filePath) { return call('bili:pathExists', [filePath]); },
    openRecordFile: function (filePath) { return call('bili:openRecordFile', [filePath]); },
    showRecordInFolder: function (filePath) { return call('bili:showRecordInFolder', [filePath]); },
    getDefaultDownloadDir: function () { return call('bili:getDefaultDownloadDir', []); },
    selectDownloadFolder: function () { return call('bili:selectDownloadFolder', []); },
    onDownloadProgress: function (cb) { return listen('bili:download-progress', cb); },
    qrGenerate: function () { return call('bili:qrGenerate', []); },
    qrPoll: function (qrcodeKey) { return call('bili:qrPoll', [qrcodeKey]); },
    getCookies: function () { return call('bili:getCookies', []); },
    setCookies: function (payload) { return call('bili:setCookies', [payload]); },
    dealFavorite: function (rid, addMediaIds, delMediaIds) { return call('bili:dealFavorite', [rid, addMediaIds, delMediaIds]); },
    fetchBiliJson: function (path, params) { return call('bili:fetchBiliJson', [path, params]); },
    openLoginWindow: function () { return call('bili:openLoginWindow', []); },
    logout: function () { return call('bili:logout', []); }
  };

  var lyricsApi = {
    search: function (keyword, page, limit) { return call('lyrics:search', [keyword, page, limit]); },
    get: function (id, format, mid) { return call('lyrics:get', [id, format, mid]); },
    searchNetease: function (keyword, offset, limit) { return call('lyrics:search-netease', [keyword, offset, limit]); },
    getNetease: function (id) { return call('lyrics:get-netease', [id]); },
    searchLrclib: function (keyword) { return call('lyrics:search-lrclib', [keyword]); },
    getLrclib: function (id) { return call('lyrics:get-lrclib', [id]); },
    readLocal: function (audioPath) { return call('lyrics:read-local', [audioPath]); },
    pickLocal: function () { return call('lyrics:pick-local', []); }
  };

  var persistentStorage = {
    getItem: function (key) { return call('persistent-storage:get', [key]); },
    setItem: function (key, value) { return call('persistent-storage:set', [key, value]); },
    removeItem: function (key) { return call('persistent-storage:remove', [key]); }
  };

  var aiConfig = {
    get: function () { return call('ai:get-config', []); },
    set: function (config) { return call('ai:set-config', [config]); }
  };

  var userProfile = {
    read: function () { return call('profile:read', []); },
    open: function () { return call('profile:open', []); },
    reveal: function () { return call('profile:reveal', []); },
    getLearned: function () { return call('profile:get-learned', []); },
    applyLearned: function () { return call('profile:apply-learned', []); },
    clearLearned: function () { return call('profile:clear-learned', []); },
    record: function (kind, key) { return call('profile:record', [kind, key]); },
    recordPlaylist: function (tracks) { return call('profile:record-playlist', [tracks]); },
    writeText: function (text) { return call('profile:write-text', [text]); },
    setLearned: function (signals) { return call('profile:set-learned', [signals]); }
  };

  var ffmpegApi = {
    status: function () { return call('ffmpeg:status', []); },
    download: function () { return call('ffmpeg:download', []); },
    detectPath: function () { return call('ffmpeg:detect-path', []); },
    reset: function () { return call('ffmpeg:reset', []); },
    onProgress: function (cb) { return listen('ffmpeg:progress', cb); }
  };

  var mvExportApi = {
    exportMvSingle: function (payload, ownerTag) { return call('mv:exportSingle', [payload, ownerTag]); },
    cancelMvExport: function (ownerTag) { return call('mv:cancel', [ownerTag]); },
    onMvExportProgress: function (cb) { return listen('mv:export-progress', cb); }
  };

  var workbuddyApi = {
    localCredentials: function () { return call('wb:local-credentials', []); },
    savedCredential: function () { return call('wb:saved-credential', []); },
    startLogin: function (region) { return call('wb:start-login', [region]); },
    pollLogin: function (key) { return call('wb:poll-login', [key]); },
    saveCredential: function (cred) { return call('wb:save-credential', [cred]); },
    models: function (region, token) { return call('wb:models', [region, token]); },
    chat: function (cred, model, messages, temperature) { return call('wb:chat', [cred, model, messages, temperature]); },
    accounts: function () { return call('wb:accounts', []); },
    credits: function (cred) { return call('wb:credits', [cred]); },
    lastCredits: function () { return call('wb:last-credits', []); }
  };

  var traeApi = {
    localCredentials: function () { return call('trae:local-credentials', []); },
    savedCredential: function () { return call('trae:saved-credential', []); },
    saveCredential: function (cred) { return call('trae:save-credential', [cred]); },
    models: function (region, token) { return call('trae:models', [region, token]); },
    chat: function (cred, model, messages, temperature) { return call('trae:chat', [cred, model, messages, temperature]); },
    accounts: function () { return call('trae:accounts', []); },
    credits: function (cred) { return call('trae:credits', [cred]); },
    lastCredits: function () { return call('trae:last-credits', []); }
  };

  var migrationApi = {
    detect: function () { return call('migration:detect', []); },
    migrate: function () { return call('migration:migrate', []); },
    dismiss: function () { return call('migration:dismiss', []); },
    uninstallElectron: function () { return call('migration:uninstall-electron', []); }
  };

  // Rust 版已支持 Windows + Linux：按实际 WebView UA 判定平台，不能写死 win32
  // （否则 Linux 下下载路径分隔符、系统取色器入口等平台分支全部按 Windows 走）
  function detectPlatform() {
    var ua = ''
    try {
      ua = ((typeof navigator !== 'undefined' && (navigator.userAgent || navigator.platform)) || '').toLowerCase()
    } catch (e) { /* ignore */ }
    if (ua.indexOf('windows') >= 0 || ua.indexOf('win32') >= 0 || ua.indexOf('win64') >= 0) return 'win32'
    if (ua.indexOf('mac os') >= 0 || ua.indexOf('macintosh') >= 0) return 'darwin'
    if (ua.indexOf('linux') >= 0 || ua.indexOf('x11') >= 0) return 'linux'
    return 'win32'
  }

  var api = {
    minimize: function () { send('window:minimize', []); },
    maximize: function () { send('window:maximize', []); },
    close: function () { send('window:close', []); },
    isMaximized: function () { return call('window:isMaximized', []); },
    toggleFullscreen: function () { send('window:toggle-fullscreen', []); },
    isFullscreen: function () { return call('window:isFullscreen', []); },
    setWindowButtonVisibility: function (visible) { send('window:set-button-visibility', [!!visible]); },
    onMaximizedChange: function (cb) { return listen('window:maximized-change', cb); },
    onFullscreenChange: function (cb) { return listen('window:fullscreen-change', cb); },
    updateTrayPlayerState: function (state) { send('tray:player-state', [state]); },
    onTrayPlayerCommand: function (cb) { return listen('tray:player-command', cb); },
    updateMiniPlayerState: function (state) { send('mini:state', [state]); },
    updateMiniProgress: function (progress, duration) { send('mini:progress', [progress, duration]); },
    onMiniPlayerCommand: function (cb) { return listen('mini:player-command', cb); },
    toggleDesktopLyric: function () { send('mini:toggle-lyric', []); },
    getDesktopLyricVisible: function () { return call('mini:get-lyric-visible', []); },
    showDesktopLyric: function () { send('mini:show-lyric', []); },
    hideDesktopLyric: function () { send('mini:hide-lyric', []); },
    onOpenNowPlaying: function (cb) { return listen('mini:open-now-playing', cb); },
    onDesktopLyricVisible: function (cb) { return listen('mini:lyric-visible', cb); },
    setNowPlayingOpen: function (open) { send('mini:set-now-playing', [!!open]); },
    openExternal: function (url) { return call('shell:open-external', [url]); },
    listSystemFonts: function () { return call('system-fonts:list', []); },
    openColorPicker: function (initialHex) { return call('color-picker:open', [initialHex]); },
    getAppVersion: function () { return call('app:get-version', []); },
    checkForUpdate: function () { return call('updater:check', []); },
    quitAndInstall: function () { send('updater:quit-and-install', []); },
    applyRendererUpdate: function () { send('updater:apply-now', []); },
    notifyRendererReady: function () { send('updater:renderer-ready', []); },
    onUpdaterEvent: function (cb) { return listen('updater:event', cb); },
    configureWebdav: function (cfg) { return call('webdav:configure', [cfg]); },
    getWebdavConfig: function () { return call('webdav:get-config', []); },
    testWebdav: function () { return call('webdav:test', []); },
    webdavGet: function (relPath) { return call('webdav:get', [relPath]); },
    webdavPut: function (relPath, content, etag) { return call('webdav:put', [relPath, content, etag]); },
    webdavDelete: function (relPath) { return call('webdav:delete', [relPath]); },
    clearWebdav: function () { return call('webdav:clear', []); },
    saveBackupFile: function (content) { return call('backup:saveFile', [content]); },
    openBackupFile: function () { return call('backup:openFile', []); },
    deleteBackupFile: function (filePath) { return call('backup:deleteFile', [filePath]); },
    playlistExportM3u: function (payload) { return call('playlist:exportM3u', [payload]); },
    playlistImportM3u: function () { return call('playlist:importM3u', []); },
    localMusicPickDir: function () { return call('localMusic:pickDir', []); },
    localMusicScan: function (dirPath) { return call('localMusic:scan', [dirPath]); },
    localMusicCancel: function () { return call('localMusic:cancel', []); },
    localMusicReadTags: function (filePath) { return call('localMusic:readTags', [filePath]); },
    localMusicReadTagsFallback: function (filePath) { return call('localMusic:readTagsFallback', [filePath]); },
    localMusicCheckExists: function (paths) { return call('localMusic:checkExists', [paths]); },
    localMusicAuthorizePaths: function (paths) { return call('localMusic:authorizePaths', [paths]); },
    localMusicOnProgress: function (cb) { return listen('localMusic:scanProgress', cb); },
    setMediaKeysEnabled: function (enabled) { return call('mediaKeys:set-enabled', [enabled]); },
    getMediaKeysEnabled: function () { return call('mediaKeys:get-enabled', []); },
    onMediaKeyCommand: function (cb) { return listen('mediaKeys:command', cb); },
    mcpConfigure: function (enabled) { return call('mcp:configure', [enabled]); },
    mcpStatus: function () { return call('mcp:status', []); },
    mcpPublishTools: function (tools) { return call('mcp:publish-tools', [tools]); },
    mcpGetConfig: function () { return call('mcp:get-config', []); },
    mcpRespond: function (payload) { send('mcp:respond', [payload]); },
    onMcpInvoke: function (cb) { return listen('mcp:invoke', cb); },
    autoStartGet: function () { return call('autostart:get', []); },
    autoStartSet: function (enabled) { return call('autostart:set', [enabled]); },
    platform: detectPlatform(),
    persistentStorage: persistentStorage,
    aiConfig: aiConfig,
    userProfile: userProfile,
    ffmpegApi: ffmpegApi,
    applyThemeIcon: function (themeId, mode) { return call('theme:apply-icon', [themeId, mode]); },
    biliApi: biliApi,
    lyricsApi: lyricsApi,
    workbuddy: workbuddyApi,
    trae: traeApi,
    migration: migrationApi,
    exportMvSingle: mvExportApi.exportMvSingle,
    cancelMvExport: mvExportApi.cancelMvExport,
    onMvExportProgress: mvExportApi.onMvExportProgress,
    nativeDialog: {
      confirm: function (options) { return call('dialog:confirm', [options]); }
    }
  };

  // 未实现的扩展能力先不暴露（渲染层按能力探测自然隐藏入口）
  // mvExport / mcp 等后续实现后再挂上。
  try {
    Object.defineProperty(window, 'electronAPI', { value: api, configurable: true, writable: false });
  } catch (e) {
    window.electronAPI = api;
  }
})();
