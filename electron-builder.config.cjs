/**
 * electron-builder 打包配置（v1.4.22+ 双变体）
 *
 * 环境变量 BILIMUSIC_FFMPEG_MODE 决定变体（默认 bundled）：
 *   - bundled ：内置 ffmpeg-static，输出 release/，产物命名与历史版本完全一致
 *   - ondemand：不打包 ffmpeg-static（files 与 asarUnpack 均移除），输出 release-ondemand/，
 *               artifactName 在 ${arch} 后追加 -ondemand
 *
 * 用法（必须显式 --config）：
 *   npx electron-builder --config electron-builder.config.cjs
 *   BILIMUSIC_FFMPEG_MODE=ondemand npx electron-builder --config electron-builder.config.cjs
 *
 * 注意：electron-builder 26 的自动发现只认 electron-builder.{yml,yaml,json,json5,toml,js,cjs,ts}，
 * 且 package.json 的 build 字段优先于配置文件。因此本配置文件名带 .config 后缀时不会被自动发现，
 * 必须在命令行显式传 --config（package.json 的 electron:build 与 CI 均已这样调用）。
 *
 * electron-builder 读取 .cjs 配置时会把上下文对象作为参数传入（见 app-builder-lib/out/util/config/load.js），
 * 所以这里只在参数为字符串时才当作模式名，其余情况一律回落到环境变量。
 */
const MODES = ['bundled', 'ondemand']

function resolveMode(modeArg) {
  const raw = typeof modeArg === 'string' ? modeArg : process.env.BILIMUSIC_FFMPEG_MODE || 'bundled'
  const mode = String(raw).trim().toLowerCase()
  return MODES.includes(mode) ? mode : 'bundled'
}

function buildConfig(modeArg) {
  const mode = resolveMode(modeArg)
  const ondemand = mode === 'ondemand'
  // 按需版排除 ffmpeg-static；其余条目与内置版保持一致。
  // 注意：electron-builder 会把全部生产依赖自动收进包内，只删掉 files/asarUnpack 里的
  // 正条目并不能排除它——必须给 files 加 `!` 开头的排除项（getNodeModuleFileMatcher 只收集
  // 否定模式），且匹配对象是含 node_modules 的模块路径，所以用 `**/` 前缀。
  const ffmpegStaticFiles = ondemand
    ? ['!**/node_modules/ffmpeg-static/**']
    : ['node_modules/ffmpeg-static/**']
  const ffmpegStaticUnpack = ondemand ? [] : ['node_modules/ffmpeg-static/**']
  const suffix = ondemand ? '-ondemand' : ''

  return {
    appId: 'com.saieroscar.bilimusic',
    productName: 'BiliMusic',
    copyright: 'Copyright © 2026 SaiErOscar',
    asar: true,
    electronLanguages: ['zh-CN', 'en-US'],
    publish: [
      {
        provider: 'github',
        owner: 'SaiErOscar',
        repo: 'BiliMusic',
      },
    ],
    directories: {
      output: ondemand ? 'release-ondemand' : 'release',
    },
    files: [
      'dist/**/*',
      'dist-electron/**/*',
      ...ffmpegStaticFiles,
      'node_modules/fluent-ffmpeg/**',
      '!node_modules/@capacitor/**',
      '!node_modules/@capacitor/android/capacitor/build/**',
    ],
    win: {
      target: 'nsis',
      icon: 'electron/icon.png',
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowElevation: true,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: 'BiliMusic',
      runAfterFinish: true,
      deleteAppDataOnUninstall: false,
      uninstallDisplayName: 'BiliMusic ${version}',
      artifactName: '${productName}-Setup-${version}-${arch}' + suffix + '.${ext}',
      installerIcon: 'build/installerIcon.ico',
      uninstallerIcon: 'build/uninstallerIcon.ico',
      installerSidebar: 'build/installerSidebar.bmp',
      include: 'build/installer.nsh',
    },
    mac: {
      target: ['dmg', 'zip'],
      icon: 'electron/icon.png',
      category: 'public.app-category.music',
      artifactName: '${productName}-${version}-${arch}' + suffix + '.${ext}',
    },
    dmg: {
      title: '${productName} ${version}',
    },
    linux: {
      target: ['AppImage', 'deb'],
      icon: 'electron/icon.png',
      category: 'AudioVideo',
      maintainer: 'SaiErOscar',
      synopsis: '基于 Bilibili 的桌面音乐播放器',
      // v1.5.3：可执行文件名 / desktop 文件名固定为 bilimusic（保持历史安装路径 /opt/BiliMusic/bilimusic 与
      // bilimusic.desktop 不变，Wayland app_id 由 main.ts 的 app.setDesktopName('bilimusic.desktop') 对齐）；
      // 桌面项显示名与 StartupWMClass 与 Rust 版区分开：Rust 版实测 WM_CLASS = ("bilimusic", "bilimusic")，
      // Electron 版 main.ts 用 app.setName('BiliMusic Electron') 得到 WM_CLASS class = "BiliMusic Electron"，
      // 两边 StartupWMClass 不再相同，GNOME 就不会把 Electron 窗口认成 BiliMusic (Rust)。
      executableName: 'bilimusic',
      desktop: {
        entry: {
          Name: 'BiliMusic (Electron)',
          StartupWMClass: 'BiliMusic Electron',
        },
      },
      artifactName: '${productName}-${version}-${arch}' + suffix + '.${ext}',
    },
    asarUnpack: [
      ...ffmpegStaticUnpack,
      'node_modules/fluent-ffmpeg/**',
      '!node_modules/@capacitor/**',
      '!node_modules/@capacitor/android/capacitor/build/**',
    ],
    extraResources: [
      {
        from: 'electron/icons',
        to: 'icons',
      },
      {
        from: 'electron/app.ico',
        to: 'app.ico',
      },
      {
        from: 'mcp',
        to: 'mcp',
      },
    ],
  }
}

module.exports = buildConfig
module.exports.buildConfig = buildConfig
module.exports.resolveMode = resolveMode
