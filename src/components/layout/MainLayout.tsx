import { Suspense, useEffect } from 'react'
import { Outlet } from 'react-router-dom'
import TitleBar from './TitleBar'
import Sidebar from './Sidebar'
import PlayerBar from './PlayerBar'
import NowPlaying from '@/components/NowPlaying'
import { useAppFonts } from '@/hooks/useAppFonts'
import { useNowPlaying } from '@/contexts/NowPlayingContext'
import { platform } from '@/platform'

export default function MainLayout() {
  // v1.4.21-pre1：迷你窗/媒体通知同步已移到 App 的 PlaybackSyncBridge，
  // 避免每 250ms 的进度更新让整个主布局重渲染。
  // v1.3.8 主窗口字体 CSS 变量（标题栏+播放条 / 播放页歌词）
  useAppFonts()
  const { expanded, open } = useNowPlaying()

  // v1.3.1：向主进程上报播放页开关状态，桌面歌词的隐藏/恢复
  // 统一由主进程状态机决定（意图与抑制分离），渲染层不再直接控制显隐
  useEffect(() => {
    platform.miniWindow?.setNowPlayingOpen?.(expanded)
  }, [expanded])

  // 桌面歌词「打开播放器」→ 弹出主窗口并打开当前歌曲播放页
  useEffect(() => {
    return platform.miniWindow?.onOpenNowPlaying?.(() => open())
  }, [open])

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        width: '100vw',
      }}
    >
      <TitleBar />

      <div
        style={{
          display: 'flex',
          flex: 1,
          overflow: 'hidden',
        }}
      >
        <Sidebar />

        <main
          style={{
            flex: 1,
            overflowY: 'auto',
            overflowX: 'hidden',
            background: 'var(--color-background)',
            padding: 'var(--space-lg) var(--space-xl)',
          }}
        >
          <Suspense fallback={<div style={{ minHeight: '40vh' }} />}>
            <Outlet />
          </Suspense>
        </main>
      </div>

      <PlayerBar />

      <NowPlaying />
    </div>
  )
}