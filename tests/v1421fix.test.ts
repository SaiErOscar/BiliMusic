// v1.4.21-pre1：全屏退出 / 卡顿隔离 / OTA 内核优先 / 下载进度 回归
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const np = readFileSync('src/components/NowPlaying.tsx', 'utf8')
const app = readFileSync('src/App.tsx', 'utf8')
const main = readFileSync('src/components/layout/MainLayout.tsx', 'utf8')
const updater = readFileSync('electron/updater.ts', 'utf8')
const settings = readFileSync('src/pages/Settings.tsx', 'utf8')
const mini = readFileSync('electron/miniWindows.ts', 'utf8')
const sy = readFileSync('src/hooks/useMiniWindowSync.ts', 'utf8')

describe('v1.4.21-pre1：退出播放页恢复窗口大小', () => {
  it('收起/Esc/关闭到托盘前退出全屏', () => {
    expect(np).toContain('const handleClose = () => {')
    expect(np).toContain('if (fullscreen) platform.shell?.toggleFullscreen?.()')
    expect(np).toContain("if (e.key === 'Escape') handleClose()")
    expect(np).toContain('onClick={handleClose}')
    // Esc 监听必须随 fullscreen 重新绑定，否则闭包里的 fullscreen 永远是 false
    expect(np).toContain('}, [expanded, close, fullscreen])')
  })
})

describe('v1.4.21-pre1：卡顿底层优化', () => {
  it('高频进度副作用隔离到独立桥接组件，主布局不再订阅', () => {
    expect(app).toContain('function PlaybackSyncBridge()')
    expect(app).toContain('useMiniWindowSync()')
    expect(app).toContain('<PlaybackSyncBridge />')
    expect(main).not.toContain('useMiniWindowSync()')
    expect(main).not.toContain('useMediaSessionRemote()')
  })
  it('进度走轻量 IPC，不重发整份歌词', () => {
    expect(sy).toContain('updateMiniProgress?.(progress, duration)')
    expect(mini).toContain("ipcMain.on('mini:progress'")
    expect(sy).toContain('不进完整状态的依赖')
  })
  it('歌词窗命令回调随 player 更新，静音后可再点取消', () => {
    expect(sy).toContain('}, [player])')
    expect(sy).toMatch(/player\.setIsMuted\(!player\.isMuted\)/)
  })
})

describe('v1.4.21-pre1：OTA 内核更新优先 + 安装包下载进度', () => {
  it('外壳版本更新优先走安装包更新，渲染补丁仅同版本时生效', () => {
    expect(updater).toContain('外壳（内核）更新优先')
    const shellIdx = updater.indexOf('if (semverGt(manifest.shellVersion, appV))')
    const rendererIdx = updater.indexOf('if (rendererUpdateAvailable(manifest, appV))')
    expect(shellIdx).toBeGreaterThan(-1)
    expect(rendererIdx).toBeGreaterThan(shellIdx)
  })
  it('设置页明确显示 GitHub 安装包下载进度', () => {
    expect(settings).toContain('正在从 GitHub 下载安装包')
    expect(settings).toContain('正在下载 GitHub 安装包…')
  })
})
