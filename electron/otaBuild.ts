/**
 * v1.4.20 修订：读取渲染层 index.html 里的构建时间戳。
 *
 * 用于「同版本号重发」：版本相等时比较包内渲染层与 OTA 缓存谁更新，
 * 避免旧 OTA asar 永久覆盖新安装包里的渲染层（1.4.20 重发时用户看到旧界面的根因）。
 * 纯函数、不依赖 Electron，便于单测。
 */
export function extractRendererBuildTime(html: string): number {
  const m = /<meta\s+name="bilimusic-build"\s+content="([^"]+)"/.exec(String(html || ''))
  if (!m) return 0
  const t = Date.parse(m[1])
  return Number.isFinite(t) ? t : 0
}
