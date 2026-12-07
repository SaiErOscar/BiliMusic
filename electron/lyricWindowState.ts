/**
 * v1.4.18-pre1：桌面歌词窗的窗口状态（位置 / 尺寸 / 屏 / 置顶层级）。
 *
 * 用户规划项：
 * - A 位置与尺寸记忆：关掉再开回到原处，换屏后越界自动拉回可见区域
 * - E 多显示器：记住每块屏各自的落点，拖到边缘自动吸附
 *
 * 设计取舍：
 * - **按屏保存**：同一套落点在不同分辨率/排布的屏幕上没有可比性，
 *   只存一份「全局最后一次」会在双屏之间来回跳。这里按 displayId 分桶。
 * - **越界自愈**：显示器拔掉或分辨率变了，旧坐标可能完全在屏幕外。
 *   读回时校验与任一块屏有交集，没有就回落到该屏默认位（底部居中）。
 * - **写入节流**：拖动时 move 事件很密集，每帧写盘没有意义。
 *   内存里立即更新，落盘用 400ms 防抖。
 * - **读失败不抛**：状态文件坏了就当没有，用默认值——歌词窗不能因为
 *   一个损坏的配置文件就打不开。
 */
import { app, screen } from 'electron'
import path from 'node:path'
import fs from 'node:fs'

/** 置顶层级（v1.4.18-pre2 的 D 项会用到，这里先留出字段） */
export type LyricLayer = 'always' | 'normal'

export interface LyricWindowState {
  x: number
  y: number
  width: number
  height: number
  /** 所属显示器 id（Electron 的 display.id，字符串化后存储） */
  displayId: string
  /** 置顶层级 */
  layer: LyricLayer
}

/** 歌词窗默认尺寸（与 v1.4.17 一致，变更需同步注释） */
export const DEFAULT_LYRIC_W = 660
export const DEFAULT_LYRIC_H = 196
/** 距屏幕底边的默认留白 */
const BOTTOM_GAP = 60

const STATE_FILE = 'lyric-window.json'

/** 内存态：按 displayId 分桶 */
let cache: Record<string, LyricWindowState> | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null

function statePath(): string {
  return path.join(app.getPath('userData'), STATE_FILE)
}

function load(): Record<string, LyricWindowState> {
  if (cache) return cache
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(), 'utf8')) as Record<string, LyricWindowState>
    cache = raw && typeof raw === 'object' ? raw : {}
  } catch {
    cache = {}
  }
  return cache
}

function flush(): void {
  if (!cache) return
  try {
    fs.writeFileSync(statePath(), JSON.stringify(cache, null, 2), 'utf8')
  } catch {
    /* 写失败不影响本次会话的位置记忆 */
  }
}

/** 防抖落盘：拖动过程中不写盘 */
function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    flush()
  }, 400)
}

/** 立即落盘（退出/隐藏时用，避免防抖窗口内丢状态） */
export function flushLyricWindowState(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  flush()
}

/** 某块屏的默认落点：水平居中、距底边留白 */
export function defaultBoundsFor(display: Electron.Display, width = DEFAULT_LYRIC_W, height = DEFAULT_LYRIC_H): {
  x: number; y: number; width: number; height: number
} {
  const { workArea } = display
  return {
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + workArea.height - height - BOTTOM_GAP,
    width,
    height,
  }
}

/** 判断一个矩形是否与某块屏的 workArea 有足够交集（至少能看见一条边） */
function isVisibleOn(rect: { x: number; y: number; width: number; height: number }, display: Electron.Display): boolean {
  const a = display.workArea
  const overlapX = Math.min(rect.x + rect.width, a.x + a.width) - Math.max(rect.x, a.x)
  const overlapY = Math.min(rect.y + rect.height, a.y + a.height) - Math.max(rect.y, a.y)
  // 至少要露出 40px 宽、20px 高，否则用户抓不到
  return overlapX >= 40 && overlapY >= 20
}

/**
 * 解析「这次该用哪个落点」。
 *
 * 顺序：
 * 1. 偏好屏（用户上次用的那块）有记录且仍然可见 → 用它
 * 2. 该屏没记录 → 用该屏默认位
 * 3. 偏好屏已经不存在（拔掉了）→ 回落到主屏默认位
 *
 * 任何情况都不返回「屏幕外的坐标」——那是能把窗弄丢的 bug。
 */
export function resolveLyricBounds(preferredDisplayId?: string): {
  bounds: { x: number; y: number; width: number; height: number }
  displayId: string
  layer: LyricLayer
} {
  const displays = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay()
  const store = load()

  const pick = (id?: string): Electron.Display | undefined =>
    id ? displays.find((d) => String(d.id) === id) : undefined

  const target = pick(preferredDisplayId) || primary
  const saved = store[String(target.id)]

  if (saved) {
    const rect = { x: saved.x, y: saved.y, width: saved.width, height: saved.height }
    if (isVisibleOn(rect, target)) {
      return { bounds: rect, displayId: String(target.id), layer: saved.layer === 'normal' ? 'normal' : 'always' }
    }
  }

  return {
    bounds: defaultBoundsFor(target, saved?.width || DEFAULT_LYRIC_W, saved?.height || DEFAULT_LYRIC_H),
    displayId: String(target.id),
    layer: saved?.layer === 'normal' ? 'normal' : 'always',
  }
}

/** 记下当前落点（拖动/缩放后调用；内部防抖落盘） */
export function rememberLyricBounds(bounds: { x: number; y: number; width: number; height: number }, layer: LyricLayer = 'always'): void {
  const store = load()
  // 落在哪块屏：取交集面积最大的那块，没交集就当主屏
  const displays = screen.getAllDisplays()
  let best: Electron.Display | undefined
  let bestArea = 0
  for (const d of displays) {
    const a = d.workArea
    const ox = Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x)
    const oy = Math.min(bounds.y + bounds.height, a.y + a.height) - Math.max(bounds.y, a.y)
    const area = Math.max(0, ox) * Math.max(0, oy)
    if (area > bestArea) {
      bestArea = area
      best = d
    }
  }
  const display = best || screen.getPrimaryDisplay()
  store[String(display.id)] = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
    displayId: String(display.id),
    layer,
  }
  cache = store
  scheduleSave()
}

/** 只更新置顶层级，不动位置 */
export function rememberLyricLayer(layer: LyricLayer): void {
  const store = load()
  for (const key of Object.keys(store)) store[key] = { ...store[key], layer }
  cache = store
  scheduleSave()
}

/** 读某个落点的置顶层级（供窗口创建时直接用） */
export function getLyricLayer(): LyricLayer {
  const store = load()
  const primaryId = String(screen.getPrimaryDisplay().id)
  const entry = store[primaryId] || Object.values(store)[0]
  return entry?.layer === 'normal' ? 'normal' : 'always'
}

/**
 * 吸附：把落点贴到屏幕工作区边缘（阈值 px 内才吸）。
 *
 * 只吸水平方向的两侧与竖直方向的上缘/下缘——中间位置不吸，
 * 否则用户微调时会被反复拽回，比不吸更烦。
 */
export function snapToEdges(bounds: { x: number; y: number; width: number; height: number }, threshold = 18): {
  x: number; y: number; width: number; height: number
} {
  const displays = screen.getAllDisplays()
  // 找落点中心所在的那块屏
  const cx = bounds.x + bounds.width / 2
  const cy = bounds.y + bounds.height / 2
  const display = displays.find((d) => {
    const a = d.workArea
    return cx >= a.x && cx <= a.x + a.width && cy >= a.y && cy <= a.y + a.height
  }) || screen.getPrimaryDisplay()

  const a = display.workArea
  let x = bounds.x
  let y = bounds.y

  if (Math.abs(x - a.x) <= threshold) x = a.x
  else if (Math.abs(x + bounds.width - (a.x + a.width)) <= threshold) x = a.x + a.width - bounds.width
  if (Math.abs(y - a.y) <= threshold) y = a.y
  else if (Math.abs(y + bounds.height - (a.y + a.height)) <= threshold) y = a.y + a.height - bounds.height

  // 吸附后仍确保完全在屏内
  x = Math.min(Math.max(x, a.x), a.x + a.width - bounds.width)
  y = Math.min(Math.max(y, a.y), a.y + a.height - bounds.height)
  return { ...bounds, x, y }
}
