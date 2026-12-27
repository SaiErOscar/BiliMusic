import { useEffect, useState } from 'react'
import { platform } from '@/platform'

/**
 * 设置页「ffmpeg 管理」入口开关：
 * 仅当主进程报告当前为按需版（managed === true）时返回 true。
 * 含 ffmpeg 的版本（managed === false）、移动端 / 老 preload（无 platform.ffmpeg）都保持 false，不显示入口。
 */
export function useFfmpegManaged(): boolean {
  const [managed, setManaged] = useState(false)

  useEffect(() => {
    let alive = true
    const api = platform.ffmpeg
    if (!api) return
    api.status()
      .then((s) => {
        if (alive) setManaged(s.managed === true)
      })
      .catch(() => {
        if (alive) setManaged(false)
      })
    return () => {
      alive = false
    }
  }, [])

  return managed
}
