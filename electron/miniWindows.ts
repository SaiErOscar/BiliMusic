import { BrowserWindow, ipcMain, app, screen } from 'electron'
import path from 'path'
import { fileURLToPath } from 'url'
import { collectSystemFonts } from './systemFonts'
import { openPicker } from './colorPicker'
import { extractCoverTextColor, sampleControlColor } from './autoColor'
import {
  DEFAULT_LYRIC_H,
  DEFAULT_LYRIC_W,
  defaultBoundsFor,
  flushLyricWindowState,
  getLyricLayer,
  rememberLyricBounds,
  rememberLyricLayer,
  resolveLyricBounds,
  snapToEdges,
  type LyricLayer,
} from './lyricWindowState'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// ===== 迷你窗口（桌面歌词窗）状态桥接 =====
//
// 主窗口渲染层把完整播放状态（曲目/进度/音量/歌词行/配色）推送到这里，
// 主进程缓存后广播给桌面歌词窗；小窗的按钮/音量/进度命令回传主窗口执行。

export interface MiniLyricLine {
  time: number
  text: string
  /**
   * v1.4.13-pre11：次级文本（译文 / AI 增强），显示在主行下方。
   *
   * 用户要求「桌面歌词中上下显示双语字幕或 AI 增强字幕」，
   * 所以副行随行一起传下去，由歌词窗决定是否显示。
   */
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
  lyricFontSize: number
  lyricFontWeight: number
  lyricFontFamily: string
  repeatMode: 'none' | 'all' | 'one' | 'shuffle'
  fontList: string[]
  /** v1.3.10 自动颜色开关：歌词文字色（封面提色）/ 控件色（窗周围背景采样） */
  autoTextColor: boolean
  autoControlColor: boolean
  /** v1.3.10 自动色算出的实际颜色（与手动色分离；开关开且非空时歌词窗显示之） */
  autoLyricTextColor: string
  autoLyricControlColor: string
  /** v1.4.5 用户主动选「不显示歌词」：歌词窗显示「无歌词」，区别于自动匹配失败 */
  noLyric?: boolean
  /**
   * v1.4.16-pre5：这批歌词属于哪首歌。
   *
   * 歌词窗只认 trackId === 当前曲目 id 的 lyricLines，否则当作没有歌词。
   * 防的是「切歌后异步拉取还没回来，歌词窗仍显示上一首的词」。
   */
  lyricTrackId?: string
  /** v1.4.16-pre5：正在匹配歌词（与播放页 loading 态对应，显示「匹配歌词中…」） */
  lyricLoading?: boolean
  /**
   * v1.4.18-pre3（G）：长句处理策略。
   *
   * auto  = 现在的三档规则（放得下居中 / 单语折两行 / 双语或太长则滚一次）
   * oneline = 永远单行，横向滚一次
   * wrap  = 永远折行（最多两行，超出裁切），不滚动
   */
  lyricLineMode?: 'auto' | 'oneline' | 'wrap'
  /**
   * v1.4.17：桌面歌词窗背景不透明度 0–100（无级）。
   *
   * 0 = 全透明，只剩文字与图标浮在桌面上；100 = 完全实心。
   * 默认 52 与 v1.4.16 控制坞原本的 .52 半透明一致，升级用户观感零变化。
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
  | { type: 'update-lyric-appearance'; lyricTextColor?: string; lyricControlColor?: string; lyricFontSize?: number; lyricFontWeight?: number; lyricFontFamily?: string; autoLyricTextColor?: string; autoLyricControlColor?: string; autoTextColor?: boolean; autoControlColor?: boolean; lyricBgOpacity?: number }
  | { type: 'pick-color'; target: 'text' | 'ctrl'; current?: string }
  // v1.4.18-pre2（B/D）：锁定穿透、切换置顶层级
  | { type: 'toggle-lock' }
  | { type: 'cycle-layer' }
  // v1.4.18-pre3（C/F）：静音、滚轮缩放到指定尺寸
  | { type: 'toggle-mute' }
  | { type: 'zoom'; scale: number }

const defaultState: MiniPlayerState = {
  hasTrack: false,
  title: '',
  artist: '',
  coverUrl: '',
  isPlaying: false,
  volume: 80,
  isMuted: false,
  progress: 0,
  duration: 0,
  lyricLines: [],
  synced: false,
  theme: 'dark',
  lyricTextColor: '#ffffff',
  lyricControlColor: '#ff375f',
  lyricFontSize: 30,
  lyricFontWeight: 820,
  lyricFontFamily: 'system-ui',
  // v1.4.17 背景不透明度默认 52（与旧版控制坞观感一致）
  lyricBgOpacity: 52,
  repeatMode: 'none',
  fontList: [],
  autoTextColor: false,
  autoControlColor: false,
  autoLyricTextColor: '',
  autoLyricControlColor: '',
  noLyric: false,
  // v1.4.16-pre5：曲目归属与加载态，默认空/非加载
  lyricTrackId: '',
  lyricLoading: false,
}

let miniState: MiniPlayerState = { ...defaultState }
// v1.3.9-beta6 系统字体缓存：枚举一次后随 mini:state 通道下发给歌词窗字体下拉
let cachedFontList: string[] = []

// ===== v1.3.10 自动颜色 =====
// 上次已触发封面提色的 key（coverUrl|theme），用于去重：同一封面同一主题不重复下载。
let lastCoverKey = ''
// 控件自动色定时器（每 5 秒采样窗周围背景取对比色）
let controlColorTimer: NodeJS.Timeout | null = null

/**
 * 把自动算出的颜色经外观回流通道持久化到独立的 autoLyric* 字段（不覆盖手动色），
 * 歌词窗按「开关开且自动色就绪」显示自动色、否则显示手动色。关闭开关天然回到开启前的手动色。
 */
function pushAutoColor(patch: { autoLyricTextColor?: string; autoLyricControlColor?: string }) {
  if (!patch.autoLyricTextColor && !patch.autoLyricControlColor) return
  sendMainCommand({ type: 'update-lyric-appearance', ...patch })
}

/** 封面提色 → 文字色：coverUrl/theme 变化且开关开启时异步提取并回流 */
function maybeApplyCoverColor() {
  if (!miniState.autoTextColor || !miniState.hasTrack || !miniState.coverUrl) return
  const key = miniState.coverUrl + '|' + miniState.theme
  if (key === lastCoverKey) return
  lastCoverKey = key
  void extractCoverTextColor(miniState.coverUrl, miniState.theme).then((hex) => {
    if (hex) pushAutoColor({ autoLyricTextColor: hex })
  })
}

function startControlColorTimer() {
  if (controlColorTimer) return
  // 先立即采一次，避免勾选后 5 秒无变化
  void runControlColorSample()
  controlColorTimer = setInterval(() => void runControlColorSample(), 5000)
}

function stopControlColorTimer() {
  if (controlColorTimer) {
    clearInterval(controlColorTimer)
    controlColorTimer = null
  }
}

async function runControlColorSample() {
  // 仅当开关开启且歌词窗实际可见时采样（隐藏/关闭时停表，省资源也避免抓到桌面无关区域）
  if (!miniState.autoControlColor || !isLyricVisible() || !lyricWindow) return
  try {
    const rect = lyricWindow.getBounds()
    const hex = await sampleControlColor(rect, 40)
    if (hex) pushAutoColor({ autoLyricControlColor: hex })
  } catch {
    /* 抓屏失败静默降级，保持当前控件色 */
  }
}

/** mini:state 更新后统一调度：封面提色触发 + 控件色定时器启停 */
function syncAutoColor() {
  maybeApplyCoverColor()
  if (miniState.autoControlColor) startControlColorTimer()
  else stopControlColorTimer()
}
let lyricWindow: BrowserWindow | null = null
let getMainWindow: (() => BrowserWindow | null) | null = null
// v1.4.5-pre2 桌面歌词窗显隐动画：淡出计时窗口内 lyricHiding=true（逻辑上视为已隐藏，
// 托盘/按钮即时更新），到点才真正 win.hide()。单一 pendingHideTimer 兼作快速连切的防抖。
let lyricHiding = false
let pendingHideTimer: ReturnType<typeof setTimeout> | null = null
const HIDE_ANIM_MS = 220 // 须 ≥ CSS .wrap 淡出时长，留缓冲确保动画播完再物理隐藏

// ===== 桌面歌词显示状态机（v1.3.1）=====
// 拆分“用户意图”与“实际可见性”：
//   lyricIntent    用户是否想显示桌面歌词（按钮切换的是它，本次运行内持久）
//   nowPlayingOpen 播放页（NowPlaying）是否打开，由主窗口渲染层上报
//   抑制条件       nowPlayingOpen && 主窗口可见且聚焦（主窗口不在焦点即视为不在播放页）
// 实际可见 = lyricIntent && !抑制
let lyricIntent = false
let nowPlayingOpen = false

/*
 * v1.4.18-pre2（B）：锁定 / 点击穿透。
 *
 * 锁定后窗对鼠标完全透明——鼠标事件穿到下面的窗口去。这是「当歌词用」
 * 与「当浮窗用」的分界：看文档、玩游戏时歌词飘在上面但不挡操作。
 *
 * 解锁靠歌词窗自己的「鼠标移到控制坞就临时恢复可点」这条路（见下方
 * mini:lock-hover），否则锁上之后连解都解不开——那是把自己关在门外。
 */
let lyricLocked = false

/*
 * v1.4.18-pre2（D）：置顶层级。
 *
 * always = 始终置顶（screen-saver 层，压过全屏）
 * normal = 普通窗口（不全屏时仍在上层，进全屏视频就被盖住）
 */
let lyricLayer: LyricLayer = 'always'
// 歌词可见性变化时回推主进程（用于刷新托盘菜单按钮态）
let onLyricVisibleChanged: (() => void) | null = null

/** 主窗口是否处于“正在看播放页”的活动状态（可见、未最小化、有焦点） */
function isMainWindowActive(): boolean {
  const main = getMainWindow?.()
  if (!main || main.isDestroyed()) return false
  return main.isVisible() && !main.isMinimized() && main.isFocused()
}

/** 当前是否应抑制桌面歌词（播放页打开且主窗口聚焦时） */
function isLyricSuppressed(): boolean {
  return nowPlayingOpen && isMainWindowActive()
}

/** 按状态机同步桌面歌词窗的实际可见性（窗口事件 / 渲染层上报变化时调用） */
function applyLyricVisibility() {
  if (lyricIntent && !isLyricSuppressed()) {
    showLyricWindow()
  } else {
    hideLyricWindow()
  }
}

function miniPreloadPath(): string {
  return process.env.VITE_DEV_SERVER_URL
    ? path.join(__dirname, '../electron/mini-preload.cjs')
    : path.join(__dirname, 'mini-preload.cjs')
}

function broadcast() {
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    lyricWindow.webContents.send('mini:state', { ...miniState, fontList: cachedFontList })
  }
}

function sendMainCommand(cmd: MiniCommand) {
  const main = getMainWindow?.()
  if (!main || main.isDestroyed()) return
  if (cmd.type === 'toggle' || cmd.type === 'next' || cmd.type === 'prev') {
    // 播放控制复用 tray 通道（主窗口 PlayerContext 已监听）
    // 注意：tray 命令为 'toggle-play'，mini 命令为 'toggle'，这里做映射避免播放/暂停失效
    main.webContents.send('tray:player-command', cmd.type === 'toggle' ? 'toggle-play' : cmd.type)
  } else if (cmd.type === 'volume' || cmd.type === 'seek' || cmd.type === 'cycle-repeat-mode' || cmd.type === 'update-lyric-appearance') {
    main.webContents.send('mini:player-command', cmd)
  } else if (cmd.type === 'show-window') {
    if (main.isMinimized()) main.restore()
    main.show()
    main.focus()
  }
}

function handleCommand(cmd: MiniCommand) {
  if (!cmd || typeof cmd !== 'object') return
  switch (cmd.type) {
    case 'toggle':
    case 'next':
    case 'prev':
    case 'volume':
    case 'seek':
    case 'cycle-repeat-mode':
      sendMainCommand(cmd)
      break
    case 'show-window':
      sendMainCommand(cmd)
      break
    case 'show-lyric-window':
      lyricIntent = true
      applyLyricVisibility()
      break
    case 'close-lyric-window':
      // 桌面歌词右上角 ✕：视为用户关闭（清除意图，退出播放页也不再恢复）
      lyricIntent = false
      applyLyricVisibility()
      break
    case 'update-lyric-appearance':
      // 外观小面板即时修改：转发主窗口渲染层持久化到 AppSettings，
      // 渲染层经 useMiniWindowSync 推回 mini:state 实现闭环即时生效
      sendMainCommand(cmd)
      break
    case 'toggle-lock': {
      /*
       * v1.4.18-pre2（B）：锁定 = 整窗穿透。
       *
       * 锁定后不能靠点击解锁（鼠标事件根本不进这个窗），所以歌词窗里
       * 必须始终留一条「热区」——见 forwardMouse，光标进入窗口区域时
       * 主进程会临时取消穿透并通知渲染层显示解锁按钮。
       */
      lyricLocked = !lyricLocked
      applyClickThrough()
      break
    }
    case 'toggle-mute': {
      // 直接转发给主窗口执行（播放器状态在渲染层），回流后歌词窗图标自然更新
      sendMainCommand({ type: 'toggle-mute' } as unknown as MiniCommand)
      break
    }
    case 'zoom': {
      /*
       * v1.4.18-pre3（F）：滚轮缩放。
       *
       * 只改窗口尺寸、不改字号——字号是用户的外观设置，缩放窗只是给它更多空间。
       * 宽高按比例走，保持 660:196 的原始比例，否则歌词区会被拉扁。
       */
      if (!lyricWindow || lyricWindow.isDestroyed()) break
      const b = lyricWindow.getBounds()
      const base = 660
      const ratio = 196 / 660
      const scale = Math.min(1.8, Math.max(0.6, Number(cmd.scale) || 1))
      const w = Math.round(base * scale)
      const h = Math.round(w * ratio)
      lyricWindow.setBounds({ x: b.x, y: b.y, width: w, height: h }, false)
      rememberLyricBounds({ x: b.x, y: b.y, width: w, height: h }, lyricLayer)
      break
    }
    case 'cycle-layer': {
      // v1.4.18-pre2（D）：always ⇄ normal 两档循环
      lyricLayer = lyricLayer === 'always' ? 'normal' : 'always'
      rememberLyricLayer(lyricLayer)
      applyLayer()
      break
    }
    case 'pick-color': {
      // v1.3.9-pre3 桌面歌词面板取色：主进程弹自写取色面板窗（data: 窗无法 invoke，改由主进程发起），
      // 携带当前色作初始值。面板确定后选中色转成单字段 update-lyric-appearance 复用既有外观回流闭环，取消则不动。
      const isCtrl = cmd.target === 'ctrl'
      void openPicker(cmd.current).then((hex) => {
        if (!hex) return
        const patch = isCtrl
          ? { type: 'update-lyric-appearance' as const, lyricControlColor: hex }
          : { type: 'update-lyric-appearance' as const, lyricTextColor: hex }
        sendMainCommand(patch)
      })
      break
    }
    case 'show-player': {
      // 弹出主窗口并通知渲染层打开当前歌曲播放页
      const main = getMainWindow?.()
      if (main && !main.isDestroyed()) {
        if (main.isMinimized()) main.restore()
        main.show()
        main.focus()
        main.webContents.send('mini:open-now-playing')
      }
      break
    }
    default:
      break
  }
}

// ===== 桌面歌词窗 =====

function getLyricHtml() {
  return `<!doctype html>
<html>
<head>
<meta charset="UTF-8" />
<style>
  :root {
    color-scheme: dark;
    --lyric-color: #ffffff;
    --ctrl-color: #ff375f;
    /* v1.4.17：背景不透明度由 --bg-opacity（0–100）无级驱动，0 即全透明 */
    --bg-opacity: 52;
    --dock-rgb: 16, 16, 18;
    --dock-bg: rgba(var(--dock-rgb), calc(var(--bg-opacity) / 100));
    --dock-border: rgba(255, 255, 255, .10);
    --track-bg: rgba(255, 255, 255, .18);
    --chip-bg: rgba(255, 255, 255, .10);
    --chip-bg-hover: rgba(255, 255, 255, .22);
  }
  body.light {
    color-scheme: light;
    --dock-rgb: 252, 252, 254;
    --dock-bg: rgba(var(--dock-rgb), calc(var(--bg-opacity) / 100));
    --dock-border: rgba(0, 0, 0, .08);
    --track-bg: rgba(0, 0, 0, .14);
    --chip-bg: rgba(0, 0, 0, .07);
    --chip-bg-hover: rgba(0, 0, 0, .15);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: transparent; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", sans-serif; }
  /*
   * v1.4.17-pre4 修：背景原来只画在底部控制坞上，歌词区背后是全透明的，
   * 于是浅色桌面上歌词几乎只能靠 text-shadow 辨认。
   * 现在改为一层**覆盖整窗**的背景，由 --bg-opacity 统一驱动，
   * 歌词与控制坞共享同一块底——这才是「桌面歌词窗的背景透明度」。
   */
  .bg {
    position: absolute; inset: 0; z-index: 0;
    border-radius: 16px;
    background: rgba(var(--dock-rgb), calc(var(--bg-opacity) / 100));
    backdrop-filter: blur(18px) saturate(1.3);
    transition: background .22s ease;
    pointer-events: none;
    -webkit-app-region: drag;
  }
  .lyric, .dock { position: relative; z-index: 1; }
  .wrap { display: flex; flex-direction: column; height: 100%; padding: 4px 12px 8px; position: relative; -webkit-app-region: drag; opacity: 0; transform: translateY(10px); transition: opacity .2s ease, transform .2s ease; will-change: opacity, transform; }
  .wrap.shown { opacity: 1; transform: translateY(0); }
  .wrap button, .wrap input, #appearPanel { -webkit-app-region: no-drag; }
  /* 顶部两个独立圆钮：沿用「单一独立 class 定位 + no-drag」的既有可靠结构 */
  .close {
    position: absolute; top: 5px; right: 7px; z-index: 10;
    width: 22px; height: 22px; border-radius: 50%;
    border: none; background: var(--chip-bg); color: var(--lyric-color);
    cursor: pointer; display: grid; place-items: center;
    -webkit-app-region: no-drag; transition: background .18s, transform .12s; opacity: .62;
  }
  .close svg { width: 11px; height: 11px; }
  .close:hover { background: var(--chip-bg-hover); opacity: 1; }
  .close:active { transform: scale(.9); }
  .gear {
    position: absolute; top: 5px; right: 33px; z-index: 10;
    width: 22px; height: 22px; border-radius: 50%;
    border: none; background: var(--chip-bg); color: var(--lyric-color);
    cursor: pointer; display: grid; place-items: center;
    -webkit-app-region: no-drag; transition: background .18s, transform .12s; opacity: .62;
  }
  .gear svg { width: 12px; height: 12px; }
  .gear:hover { background: var(--chip-bg-hover); opacity: 1; }
  .gear:active { transform: scale(.9); }
  .gear.on { opacity: 1; background: color-mix(in srgb, var(--ctrl-color) 30%, transparent); color: var(--ctrl-color); }
  /*
   * v1.4.18-pre2（B）：锁定态视觉。
   *
   * 锁定后整窗穿透，只有光标靠近时才临时可点。这时候必须让用户
   * **看得出来**它是锁着的，否则会以为窗坏了（点不动、也关不掉）。
   */
  body.locked .lyric { opacity: .55; }
  body.locked .progress, body.locked .controls > .btn, body.locked .vol { opacity: .35; pointer-events: none; }
  /* 悬停临时可点时，解锁按钮必须最亮，否则用户找不到出口 */
  body.locked.hover .gear, body.locked.hover #lockBtn { opacity: 1; }
  body.locked.hover #lockBtn { background: color-mix(in srgb, var(--ctrl-color) 40%, transparent); color: #fff; }
  /* 歌词区：裁切 + 弹性收缩，保证任何情况下都不压到下方控制区。
     此前 .lyric 只有 place-items:center，超长歌词会溢出并盖住按钮。 */
  .lyric { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; position: relative; overflow: hidden; min-height: 0; width: 100%; }
  .line-wrap { max-width: 100%; width: 100%; overflow: hidden; }
  /* 阴影保持 v1.4.16-pre5 的减淡口径（贴字描边 + 极淡扩散），不得回退成大扩散 */
  .line { font-family: var(--lyric-font-family, -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", sans-serif); font-size: var(--lyric-font-size, 30px); font-weight: var(--lyric-font-weight, 820); text-align: center; line-height: 1.35; color: var(--lyric-color); text-shadow: 0 1px 2px rgba(0,0,0,.28), 0 0 10px rgba(0,0,0,.14); opacity: 0; transform: translateY(8px); transition: opacity .45s ease, transform .45s ease; max-width: 100%; }
  .line.show { opacity: 1; transform: translateY(0); }
  /* 单语两行：放不下就折行，不滚动 */
  .line.wrap { white-space: normal; overflow-wrap: anywhere; }
  /* 双语/超长：单行 + 横向缓慢滚动一次（不循环）。
     will-change 让 GPU 接管，滚动才稳；动画由 JS 设 --scroll-x / --scroll-ms 驱动。 */
  .line.scroll { white-space: nowrap; display: inline-block; will-change: transform; }
  .line.scroll.run { animation: lyric-scroll var(--scroll-ms, 2000ms) ease-in-out 1 forwards; }
  @keyframes lyric-scroll {
    from { transform: translateX(0); }
    to { transform: translateX(calc(-1 * var(--scroll-x, 0px))); }
  }
  /* 副行（译文 / AI 增强）：主行下方，字号略小、透明度略低 */
  .sub { font-family: var(--lyric-font-family, -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", sans-serif); font-size: calc(var(--lyric-font-size, 30px) * .62); font-weight: calc(var(--lyric-font-weight, 820) * .85); line-height: 1.3; text-align: center; color: var(--lyric-color); opacity: .72; text-shadow: 0 1px 2px rgba(0,0,0,.24), 0 0 8px rgba(0,0,0,.12); margin-top: 2px; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* 占位态（未在播放 / 无歌词 / 匹配中）：跟随字号变量，仅作视觉降级 */
  .line.idle { opacity: .45; font-size: calc(var(--lyric-font-size, 30px) * .72); font-weight: var(--lyric-font-weight, 820); }
  /*
  /* 进度条：平时 3px 细线，悬停加粗并露出拖拽圆点 */
  .progress { display: flex; align-items: center; gap: 8px; height: 15px; cursor: pointer; }
  .p-track { position: relative; flex: 1; height: 3px; border-radius: 2px; background: var(--track-bg); transition: height .16s ease; }
  .progress:hover .p-track, .progress.seeking .p-track { height: 5px; }
  .p-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: inherit; background: var(--ctrl-color); width: 0; }
  .p-thumb { position: absolute; top: 50%; left: 0; width: 9px; height: 9px; margin-left: -4.5px; border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.4); transform: translateY(-50%) scale(0); transition: transform .16s ease; pointer-events: none; }
  .progress:hover .p-thumb, .progress.seeking .p-thumb { transform: translateY(-50%) scale(1); }
  .time { font-size: 10px; line-height: 1; color: var(--lyric-color); opacity: .62; font-variant-numeric: tabular-nums; white-space: nowrap; letter-spacing: .02em; }
  .controls { display: flex; align-items: center; justify-content: center; gap: 9px; height: 32px; }
  .btn {
    width: 30px; height: 30px; border-radius: 50%; border: none;
    background: transparent; color: var(--ctrl-color); cursor: pointer;
    display: grid; place-items: center;
    transition: background .16s, transform .12s, opacity .16s;
  }
  .btn svg { width: 15px; height: 15px; }
  .btn:hover { background: color-mix(in srgb, var(--ctrl-color) 18%, transparent); }
  .btn:active { transform: scale(.9); }
  .btn:disabled { opacity: .32; cursor: default; background: transparent; }
  .btn.play { width: 34px; height: 34px; background: var(--ctrl-color); color: #fff; }
  .btn.play svg { width: 16px; height: 16px; }
  .btn.play:hover { filter: brightness(1.08); }
  .btn.play:disabled { background: var(--ctrl-color); opacity: .32; filter: none; }
  #repeat { position: relative; }
  #repeat.off { opacity: .45; background: transparent; }
  #repeatBadge { position: absolute; top: -2px; right: -2px; min-width: 11px; height: 11px; border-radius: 6px; background: rgba(0,0,0,.78); color: #fff; font-size: 8px; font-weight: 700; line-height: 11px; text-align: center; padding: 0 2px; }
  body.light #repeatBadge { background: rgba(0,0,0,.62); }
  .vol { display: flex; align-items: center; gap: 5px; color: var(--lyric-color); opacity: .72; }
  .vol svg { width: 14px; height: 14px; flex: none; }
  .vol input { width: 78px; accent-color: var(--ctrl-color); cursor: pointer; }
  /* v1.4.18-pre3（C）：静音按钮。此前 isMuted 已下发但界面没有入口。 */
  .mute {
    width: 20px; height: 20px; border-radius: 50%; border: none; padding: 0;
    background: transparent; color: var(--lyric-color); opacity: .8;
    cursor: pointer; display: grid; place-items: center; flex: none;
    transition: opacity .16s, background .16s;
  }
  .mute:hover { opacity: 1; background: rgba(255,255,255,.14); }
  .mute.on { color: var(--ctrl-color); opacity: 1; }
  .mute.muted { color: #ff5b5b; opacity: 1; }
  /* 外观设置面板 */
  #appearPanel {
    display: none; position: absolute; left: 50%; transform: translateX(-50%); top: 4px;
    z-index: 20; padding: 7px 12px; border-radius: 12px;
    background: rgba(20, 20, 22, .94); backdrop-filter: blur(10px);
    border: 1px solid rgba(255, 255, 255, .12); color: #eee;
    font-size: 11px; line-height: 1.3; min-width: 240px;
  }
  body.light #appearPanel { background: rgba(250, 250, 252, .97); border-color: rgba(0, 0, 0, .1); color: #333; }
  body.light #appearPanel select { color-scheme: light; background: #ffffff; color: #333; border-color: rgba(0,0,0,.15); }
  body.light #appearPanel select option { background: #ffffff; color: #333; }
  #appearPanel.open { display: block; }
  #appearPanel .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 3px 0; }
  #appearPanel .row label { opacity: .8; white-space: nowrap; }
  /* 自动颜色：色块容器 + 行内「自动」开关；自动开启时色块置灰不可手动改，开关仍可关 */
  #appearPanel .ap-right { display: flex; align-items: center; gap: 8px; }
  #appearPanel .ap-auto { display: flex; align-items: center; gap: 3px; font-size: 11px; opacity: .75; cursor: pointer; white-space: nowrap; }
  #appearPanel .ap-auto input { accent-color: var(--ctrl-color); cursor: pointer; width: 13px; height: 13px; }
  #appearPanel .ap-right.dim { opacity: .45; }
  #appearPanel .ap-right.dim input[type="color"] { cursor: not-allowed; pointer-events: none; }
  #appearPanel input[type="color"] { width: 34px; height: 22px; border: none; border-radius: 5px; background: none; cursor: pointer; padding: 0; }
  #appearPanel input[type="range"] { width: 96px; accent-color: var(--ctrl-color); cursor: pointer; }
  /* 原生 select 展开列表配色由 color-scheme 决定，不跟 CSS 背景色，故显式指定 */
  #appearPanel select { color-scheme: dark; width: 132px; max-width: 132px; font-size: 12px; padding: 2px 4px; border-radius: 6px; background: #2a2a2e; color: #eee; border: 1px solid rgba(255,255,255,.18); cursor: pointer; }
  #appearPanel select option { background: #2a2a2e; color: #eee; }
  #appearPanel .val { width: 34px; text-align: right; opacity: .7; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="bg" aria-hidden="true"></div>
    <button class="gear" id="layerBtn" title="置顶层级：始终置顶" style="right:59px"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 9 5-9 5-9-5 9-5Z"/></svg></button>
    <button class="gear" id="lockBtn" title="锁定（点击穿透，不挡操作）" style="right:85px"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></button>
    <button class="gear" id="appearBtn" title="外观设置"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button>
    <button class="close" id="closeBtn" title="关闭桌面歌词"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
    <div id="appearPanel">
      <div class="row"><label>文字颜色</label><span class="ap-right" id="apTextRight"><label class="ap-auto">自动<input type="checkbox" id="apAutoText" /></label><input type="color" id="apTextColor" value="#ffffff" /></span></div>
      <div class="row"><label>按钮颜色</label><span class="ap-right" id="apCtrlRight"><label class="ap-auto">自动<input type="checkbox" id="apAutoCtrl" /></label><input type="color" id="apCtrlColor" value="#ff375f" /></span></div>
      <div class="row"><label>字号 <span class="val" id="apFontSizeVal">30</span></label><input type="range" id="apFontSize" min="18" max="60" step="1" value="30" /></div>
      <div class="row"><label>粗细 <span class="val" id="apFontWeightVal">820</span></label><input type="range" id="apFontWeight" min="400" max="900" step="20" value="820" /></div>
      <div class="row"><label>字体</label><select id="apFontFamily"><option value="system-ui">默认（跟随系统）</option></select></div>
      <div class="row"><label>背景透明度 <span class="val" id="apBgOpacityVal">52%</span></label><input type="range" id="apBgOpacity" min="0" max="100" step="1" value="52" /></div>
    </div>
    <div class="lyric">
      <div class="line-wrap"><div id="line" class="line idle">未在播放</div></div>
      <div class="line-wrap"><div id="sub" class="sub" style="display:none"></div></div>
    </div>
    <div class="dock">
      <div class="progress" id="progress" title="点击或拖动跳转">
        <span class="time" id="timeCur">0:00</span>
        <div class="p-track"><div class="p-fill" id="pFill"></div><div class="p-thumb" id="pThumb"></div></div>
        <span class="time" id="timeDur">0:00</span>
      </div>
      <div class="controls">
        <button class="btn" id="prev" title="上一首"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 5v14a1 1 0 0 1-1.55.83L7 13.24V19a1 1 0 0 1-2 0V5a1 1 0 0 1 2 0v5.76l10.45-6.6A1 1 0 0 1 19 5z"/></svg></button>
        <button class="btn play" id="play" title="播放/暂停"></button>
        <button class="btn" id="next" title="下一首"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 19V5a1 1 0 0 1 1.55-.83L17 10.76V5a1 1 0 0 1 2 0v14a1 1 0 0 1-2 0v-5.76L6.55 19.83A1 1 0 0 1 5 19z"/></svg></button>
        <button class="btn off" id="repeat" title="播放顺序：顺序播放"><svg id="repeatIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg><span id="repeatBadge" style="display:none">1</span></button>
        <button class="btn" id="openPlayer" title="打开播放器"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg></button>
        <span class="vol">
          <button class="mute" id="muteBtn" title="静音"><svg id="muteIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg></button>
          <input type="range" id="volume" min="0" max="100" value="80" />
        </span>
      </div>
    </div>
  </div>
  <script>
    const { onState, sendCommand, onVisibility, onLock, onLockHover, onLayer } = window.miniAPI
    // v1.4.5-pre2 显隐动画：主进程下发 show/hide，切换 .wrap.shown 触发 CSS 淡入/淡出
    if (onVisibility) onVisibility((v) => {
      const w = document.querySelector('.wrap')
      if (w) w.classList.toggle('shown', Boolean(v && v.show))
    })
    if (onLock) onLock((v) => {
      locked = Boolean(v && v.locked)
      document.body.classList.toggle('locked', locked)
      const btn = document.getElementById('lockBtn')
      if (btn) btn.classList.toggle('on', locked)
      if (btn) btn.title = locked ? '已锁定（鼠标移入可解锁）' : '锁定（点击穿透，不挡操作）'
    })
    if (onLockHover) onLockHover((v) => {
      document.body.classList.toggle('hover', Boolean(v && v.hovering))
    })
    if (onLayer) onLayer((v) => {
      layerMode = v && v.layer === 'normal' ? 'normal' : 'always'
      const btn = document.getElementById('layerBtn')
      if (btn) {
        btn.classList.toggle('on', layerMode === 'always')
        btn.title = layerMode === 'always' ? '置顶层级：始终置顶（点击改为不压全屏）' : '置顶层级：不压全屏（点击改为始终置顶）'
      }
    })
    let state = { hasTrack:false, title:'', artist:'', coverUrl:'', isPlaying:false, volume:80, isMuted:false, progress:0, duration:0, lyricLines:[], synced:false, theme:'dark', lyricTextColor:'#ffffff', lyricControlColor:'#ff375f', lyricFontSize:30, lyricFontWeight:820, lyricFontFamily:'system-ui', lyricBgOpacity:52, lyricLineMode:'auto', repeatMode:'none', autoTextColor:false, autoControlColor:false, autoLyricTextColor:'', autoLyricControlColor:'', noLyric:false }
    const $ = (id) => document.getElementById(id)
    const volInput = $('volume')
    let lyricTimer = null
    /* v1.4.18-pre2（B/D）：锁定态与置顶层级 */
    let locked = false
    let layerMode = 'always'
    // v1.3.10 有效色：开关开且自动色就绪→显示自动色，否则回落到手动色（state.lyric*Color 永不被自动色覆盖，
    // 所以关闭开关天然回到开启前的手动色）。手动色与自动色是两份数据，互不污染。
    function effTextColor() {
      return (state.autoTextColor && state.autoLyricTextColor) ? state.autoLyricTextColor : (state.lyricTextColor || '#ffffff')
    }
    function effCtrlColor() {
      return (state.autoControlColor && state.autoLyricControlColor) ? state.autoLyricControlColor : (state.lyricControlColor || '#ff375f')
    }
    // v1.3.9-beta8 外观面板「待回流保护」：松手后 250ms 进度回流会先于命令往返完成，用旧 state 值
    // 覆盖 CSS 与控件，导致歌词闪回、滑块弹回、改动看似丢失。记录期望快照 apPending，state 未追上
    // 前一律不覆盖（2s 超时兜底，防命令未绕回时永久失同步）。声明置于脚本最前：render 可能在任意
    // 时刻被调用，若晚于 let 声明会触发 TDZ（v1.3.9-beta6 正是栽在这里，把整个歌词窗炸了）。
    let apEditing = false
    let apPending = null
    function awaitingSettle() {
      if (apEditing) return true
      if (!apPending) return false
      // v1.3.9-beta9 修正：不能在此用 state===apPending 判定"已达成"并解除保护——onState 里刚
      // Object.assign(state, apPending) 使二者必然相等，保护会在下一次 render 被自己误解除，
      // 紧随其后的第二条旧回流照样把滑块打回（真机实测复现）。释放只交给 onState 真值到达或 2s 超时。
      if (Date.now() - apPending.at > 2000) { apPending = null; return false }
      return true
    }

    function activeIndex(t) {
      const lines = state.lyricLines || []
      let lo = 0, hi = lines.length - 1, res = -1
      while (lo <= hi) { const mid = (lo+hi)>>1; if (lines[mid].time <= t) { res = mid; lo = mid+1 } else { hi = mid-1 } }
      return res
    }

    /**
     * v1.4.16-pre6：无逐行时间轴（纯文本歌词）时的当前行。
     *
     * 这类歌词每行 time 都是 -1（lyrics.ts 的 plainToLines）。二分查找用
     * lines[mid].time <= t 会把所有 -1 都算作「已过」，返回最后一行——
     * 于是整首歌只显示最后一句，且永远不动。
     *
     * 这里按「总时长 / 行数」平均分配：无时间轴时至少能顺序滚过全文，
     * 比钉死在最后一行有用得多。
     */
    function activeIndexUnsynced() {
      const lines = state.lyricLines || []
      if (!lines.length) return 0
      const total = Number(state.duration) || 0
      const pos = Number(state.progress) || 0
      if (total <= 0) return 0
      const ratio = Math.min(0.9999, Math.max(0, pos / total))
      return Math.min(lines.length - 1, Math.floor(ratio * lines.length))
    }

    /*
     * v1.4.16-pre5 歌词布局：改为**真实测量**，不再用字符宽度估算。
     *
     * 旧实现按「中文 1em / 拉丁 0.55em」估算宽度来判定 plain / wrap / scroll。
     * 问题：浏览器真实折行由字体度量、字距、连字共同决定，估算必然有偏差。
     * 于是出现「估算说放得下 → 设 plain → 实际溢出 → 下一帧估算又说放不下」的
     * 自我振荡：较长英文与中文混排时，歌词在「单行」和「双行」之间反复横跳。
     *
     * 现在只在**换句时**判定一次，且判定依据是真实渲染结果：
     * 先按单行排，量 scrollWidth 是否超过容器 clientWidth；超了就按规则处理。
     * 判定结果记在本行上，进度推送不再重算——这是消除横跳的根本。
     */
    const SCROLL_PX_PER_SEC = 45, SCROLL_MIN_MS = 900, SCROLL_MAX_MS = 9000

    /** 量一段文本在「单行不换行」时的真实渲染宽度（px） */
    function measureNowrapWidth(el, text) {
      // 用一个隐藏的量具量：直接改 el 会触发可见的重排抖动
      let ruler = document.getElementById('lyric-ruler')
      if (!ruler) {
        ruler = document.createElement('span')
        ruler.id = 'lyric-ruler'
        ruler.setAttribute('aria-hidden', 'true')
        ruler.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;pointer-events:none;'
        document.body.appendChild(ruler)
      }
      const cs = getComputedStyle(el)
      ruler.style.fontFamily = cs.fontFamily
      ruler.style.fontSize = cs.fontSize
      ruler.style.fontWeight = cs.fontWeight
      ruler.style.letterSpacing = cs.letterSpacing
      ruler.textContent = text || ''
      return ruler.getBoundingClientRect().width
    }

    /**
     * 由真实宽度与可用宽度决定布局，并算出滚动参数。
     *
     * v1.4.18-pre3（G）：多一个 mode 参数，把「长句怎么处理」变成用户可选项。
     * 默认仍是 auto（v1.4.16-pre5 定下的三档规则），不传就完全等价于旧行为。
     */
    function planLayoutByWidth(width, availableWidth, hasSub, lineSeconds, mode) {
      const policy = mode === 'oneline' || mode === 'wrap' ? mode : 'auto'
      if (width <= availableWidth) return { mode: 'plain', distance: 0, ms: 0 }
      // 强制折行：不做滚动，交给 CSS 折成两行后裁切
      if (policy === 'wrap') return { mode: 'wrap', distance: 0, ms: 0 }
      // 强制单行滚动：跳过折行判定，直接算滚动
      if (policy !== 'oneline') {
        // 非双语时允许折成两行；双语时副行已占一行，主行必须保持单行
        if (!hasSub && width <= availableWidth * 2) return { mode: 'wrap', distance: 0, ms: 0 }
      }
      const distance = Math.max(0, Math.round(width - availableWidth))
      let ms = (distance / SCROLL_PX_PER_SEC) * 1000
      if (lineSeconds > 0) ms = Math.min(ms, lineSeconds * 1000 * 0.8)
      ms = Math.round(Math.min(SCROLL_MAX_MS, Math.max(SCROLL_MIN_MS, ms)))
      return { mode: 'scroll', distance, ms }
    }

    /**
     * 当前这句的演唱时长（秒）。未知返回 0，调用方按纯距离算滚动时长。
     *
     * v1.4.16-pre6：无时间轴歌词的 time 全是 -1，相减得 0，滚动时长只能按距离算。
     * 这类歌词改用「总时长 / 行数」估算每句时长，滚动才能跟得上节奏。
     */
    function lineDuration(idx) {
      const lines = state.lyricLines || []
      if (idx < 0 || idx >= lines.length) return 0
      if (!state.synced) {
        const total = Number(state.duration) || 0
        return total > 0 && lines.length > 0 ? total / lines.length : 0
      }
      const next = lines[idx + 1]
      if (!next || typeof next.time !== 'number') return 0
      return Math.max(0, next.time - lines[idx].time)
    }

    /** 上一句是第几行——用来判断「是否换了一句」，避免每次进度推送都重启动画 */
    let lastRenderedIdx = -2
    /**
     * 当前这一行已判定的布局结果（换句时才重算）。
     *
     * 这是消除「单行/双行横跳」的关键：旧实现每次进度推送（约 250ms 一次）
     * 都重新判定一次布局，任何测量抖动都会让 class 来回切换，视觉上就是横跳。
     * 现在一句只判一次，进度推送只复用结论。
     */
    let currentPlan = null
    let currentPlanIdx = -2
    /** 当前这批歌词属于哪首歌：换歌时必须丢弃布局缓存，否则会沿用上一首的判定 */
    let currentLyricTrackId = undefined

    /**
     * 换句时判定本行布局，并把结论记下来。
     *
     * 判定顺序很重要：先量「单行时有多宽」，再据此决定要不要折行/滚动。
     * 直接读 el.scrollWidth 会把「已经折行后的高度」算进来，量到的不是单行宽度。
     */
    function decidePlan(el, text, hasSub, lineSeconds) {
      const avail = el.parentElement ? el.parentElement.clientWidth : 0
      const width = measureNowrapWidth(el, text)
      return planLayoutByWidth(width, avail || 1, hasSub, lineSeconds, state.lyricLineMode)
    }

    function applyPlan(el, plan) {
      el.classList.remove('wrap', 'scroll', 'run')
      el.style.removeProperty('--scroll-x')
      el.style.removeProperty('--scroll-ms')
      if (plan.mode === 'wrap') { el.classList.add('wrap'); return }
      if (plan.mode !== 'scroll') return
      /*
       * 用户口径（v1.4.16-pre5）：**滚动时只显示一行**。
       * .scroll 已是 white-space:nowrap（天然单行），这里再显式钉住行数，
       * 防止长英文按单词折行导致「看着像两行却在滚」。
       */
      el.classList.add('scroll')
      el.style.setProperty('--scroll-x', plan.distance + 'px')
      el.style.setProperty('--scroll-ms', plan.ms + 'ms')
      // 只滚一次：加 .run 触发动画，animation-fill-mode: forwards 让它停在末尾不回弹
      void el.offsetWidth
      el.classList.add('run')
    }

    function renderLyric() {
      const line = $('line')
      const subEl = $('sub')
      const hideSub = () => { if (subEl) { subEl.style.display = 'none'; subEl.textContent = '' } }
      /*
       * v1.4.16-pre6：进入 idle 分支时必须把上一次的布局 class 与滚动变量清掉。
       *
       * 旧实现只改 className，它能清掉 wrap/scroll，
       * 但 CSS 自定义属性 --scroll-x / --scroll-ms 与 .run 留下的 transform 不会自己消失，
       * 于是「暂无歌词」这类占位文字可能带着上一句的位移量停在半截。
       */
      const idle = (text) => {
        line.className = 'line idle'
        line.style.removeProperty('--scroll-x')
        line.style.removeProperty('--scroll-ms')
        line.textContent = text
        hideSub()
      }
      if (!state.hasTrack) {
        idle('未在播放'); return
      }
      // v1.4.5：用户主动选「不显示歌词」→ 显示「无歌词」（区别于自动匹配失败时的标题回落）
      if (state.noLyric) {
        idle('无歌词'); return
      }
      /*
       * v1.4.16-pre5：先确认「这批歌词属于当前这首歌」。
       *
       * 旧实现不校验归属，切歌后异步拉取还没回来时，歌词窗仍拿着上一首的
       * lyricLines 照常渲染——于是「歌换了、词还是旧的」。播放页有 loading 态，
       * 所以两边表现不一致。这里补两道判断，与播放页口径对齐。
       */
      if (state.lyricLoading) {
        idle('匹配歌词中…'); return
      }
      if (!state.lyricLines || state.lyricLines.length === 0) {
        // 有曲目但没拿到歌词：明确说「暂无歌词」，不再回落到歌名（歌名不是歌词）
        idle('暂无歌词'); return
      }
      /*
       * 归属校验（pre5 建，pre6 收紧）。
       *
       * lyricTrackId 与当前曲目对不上 → 这批词是上一首的，丢弃布局缓存重来。
       * 下发前已清空过一次，这里是第二道闸，任何遗漏路径都不会串词。
       *
       * pre6 修：不再回落到 state.title 判归属。title 在两首歌之间可能相同
       * （同名单曲、live/伴奏版同名），会让「归属没变」误判，从而沿用上一首的
       * wrap/scroll 结论。只用 lyricTrackId；为空就当作未知，宁可多重置一次。
       */
      const trackKey = state.lyricTrackId || ''
      if (currentLyricTrackId !== trackKey) {
        currentLyricTrackId = trackKey
        currentPlan = null
        currentPlanIdx = -2
        lastRenderedIdx = -2
      }

      const idx = state.synced
        ? activeIndex(state.progress || 0)
        : activeIndexUnsynced()
      const cur = idx >= 0 ? state.lyricLines[idx] : state.lyricLines[0]
      const text = cur ? cur.text : ''
      const sub = cur && cur.sub ? String(cur.sub).trim() : ''
      const changed = idx !== lastRenderedIdx
      lastRenderedIdx = idx

      line.textContent = text || '♪'
      /*
       * 先归位再加布局 class：applyPlan 会按需补 wrap/scroll，
       * 若在这里写死 className 会把上一步加的 class 全冲掉（滚动就永远不生效）。
       * 注意用 'line' 而非 'line show'——show 统一在布局之后补，
       * 否则 .run 动画与 .show 的 transform 过渡会互相覆盖。
       */
      line.className = 'line'

      /*
       * 只在「换句」时重新判定布局，且副行是否出现也算一次变化。
       *
       * 旧实现在每次进度推送时都重算，测量抖动直接表现为单行/双行横跳；
       * 现在同一句只判一次，后续推送复用 currentPlan。
       */
      const subChanged = Boolean(sub) !== Boolean(currentPlan && currentPlan.hasSub)
      /*
       * 字号/字体变化也必须重算：同一个字串在 30px 放得下、45px 就放不下，
       * 沿用旧判定会让「调大字号后歌词被裁掉」。
       */
      const styleKey = (Number(state.lyricFontSize) || 30) + '|' + (state.lyricFontFamily || '') + '|' + (state.lyricLineMode || 'auto')
      const styleChanged = currentPlan && currentPlan.styleKey !== styleKey
      if (changed || !currentPlan || currentPlanIdx !== idx || subChanged || styleChanged) {
        currentPlan = decidePlan(line, text || '♪', Boolean(sub), lineDuration(idx))
        currentPlan.hasSub = Boolean(sub)
        currentPlan.styleKey = styleKey
        currentPlanIdx = idx
        applyPlan(line, currentPlan)
      }
      line.classList.add('show')

      if (subEl) {
        if (sub) { subEl.textContent = sub; subEl.style.display = '' }
        else { subEl.style.display = 'none'; subEl.textContent = '' }
      }

      /*
       * v1.4.16-pre6 修：这个定时器原本会在 200ms 后把 .show 补回去，
       * 但它用的是闭包里的 line 引用，而 if 分支只判了 hasTrack/lyricLines——
       * 切到「无歌词」分支后仍可能给 idle 元素加 .show，让占位文字亮起来。
       * 现在同时要求「当前仍处于有歌词状态」，与 renderLyric 的分支判断一致。
       */
      if (lyricTimer) clearTimeout(lyricTimer)
      lyricTimer = setTimeout(() => {
        if (!state.hasTrack || state.noLyric || state.lyricLoading) return
        if (!state.lyricLines || !state.lyricLines.length) return
        line.classList.add('show')
      }, 200)
    }

    /* ===== v1.4.17-pre1 进度条（此前 MiniCommand.seek 与渲染层处理分支都在，但窗里没有任何 UI 能发出它）===== */
    const SVG_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.14-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>'
    const SVG_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1.3"/><rect x="14" y="4" width="4" height="16" rx="1.3"/></svg>'

    /** 秒 → m:ss */
    function fmtTime(sec) {
      const s = Math.max(0, Math.floor(Number(sec) || 0))
      const m = Math.floor(s / 60)
      const r = s % 60
      return m + ':' + (r < 10 ? '0' + r : String(r))
    }

    let seeking = false
    let seekRatio = 0
    const progressEl = $('progress')

    /** 指针横坐标 → 0..1 的比例（相对轨道实际宽度） */
    function ratioFromEvent(e) {
      const track = progressEl.querySelector('.p-track')
      if (!track) return 0
      const rect = track.getBoundingClientRect()
      if (!rect.width) return 0
      return Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
    }

    function renderProgress() {
      const dur = Number(state.duration) || 0
      // 拖动中显示拖动位置，不被 250ms 一次的进度回流打断
      const cur = seeking ? seekRatio * dur : (Number(state.progress) || 0)
      const ratio = dur > 0 ? Math.min(1, Math.max(0, cur / dur)) : 0
      const pct = (ratio * 100) + '%'
      $('pFill').style.width = pct
      $('pThumb').style.left = pct
      $('timeCur').textContent = fmtTime(cur)
      $('timeDur').textContent = fmtTime(dur)
    }

    progressEl.addEventListener('pointerdown', (e) => {
      if (!state.hasTrack || !(Number(state.duration) > 0)) return
      seeking = true
      seekRatio = ratioFromEvent(e)
      progressEl.classList.add('seeking')
      if (progressEl.setPointerCapture) { try { progressEl.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ } }
      renderProgress()
      e.preventDefault()
    })
    progressEl.addEventListener('pointermove', (e) => {
      if (!seeking) return
      seekRatio = ratioFromEvent(e)
      renderProgress()
    })
    function endSeek(commit) {
      if (!seeking) return
      seeking = false
      progressEl.classList.remove('seeking')
      if (commit) {
        const dur = Number(state.duration) || 0
        if (dur > 0) sendCommand({ type: 'seek', value: seekRatio * dur })
      }
      renderProgress()
    }
    progressEl.addEventListener('pointerup', () => endSeek(true))
    progressEl.addEventListener('pointercancel', () => endSeek(false))

    function render() {
      if (!state) return
      document.body.classList.toggle('light', (state.theme || 'dark') === 'light')
      // 应用用户自定义配色
      const root = document.documentElement
      // v1.3.9-beta8 拖动预览 + 松手待回流期间都跳过 state 覆盖，避免歌词闪回旧样式
      if (!awaitingSettle()) {
        root.style.setProperty('--lyric-color', effTextColor())
        root.style.setProperty('--ctrl-color', effCtrlColor())
        root.style.setProperty('--lyric-font-size', (state.lyricFontSize || 30) + 'px')
        root.style.setProperty('--lyric-font-weight', String(state.lyricFontWeight || 820))
        if (state.lyricFontFamily) root.style.setProperty('--lyric-font-family', state.lyricFontFamily)
        // v1.4.17 背景不透明度：0 是合法值，必须用 isFinite 判断而不是 truthy
        root.style.setProperty('--bg-opacity', String(Number.isFinite(state.lyricBgOpacity) ? state.lyricBgOpacity : 52))
      }
      // 面板控件值跟随状态（用户未在拖动时才回写，避免输入中被重置）
      syncPanelInputs()
      $('play').innerHTML = state.isPlaying ? SVG_PAUSE : SVG_PLAY
      $('play').title = state.isPlaying ? '暂停' : '播放'
      $('play').disabled = $('prev').disabled = $('next').disabled = !state.hasTrack
      if (volInput.value !== String(state.volume)) volInput.value = state.volume
      renderMute()
      renderProgress()
      renderRepeatBtn()
      renderLyric()
      tryFillFonts()  // v1.3.9-beta7 移到歌词渲染之后：解耦，字体问题不再拖垮歌词
    }

    /*
     * v1.4.18-pre3（C）：静音按钮。
     *
     * isMuted 从 v1.3 起就在 state 里下发，但界面上一直没有入口——
     * 只能去主窗口点。这里补上，图标随「静音 / 音量大小」变化。
     */
    const SVG_VOL_HIGH = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>'
    const SVG_VOL_LOW = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>'
    const SVG_VOL_MUTE = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/>'
    function renderMute() {
      const icon = $('muteIcon')
      const btn = $('muteBtn')
      if (!icon || !btn) return
      const muted = Boolean(state.isMuted) || Number(state.volume) === 0
      icon.innerHTML = muted ? SVG_VOL_MUTE : (Number(state.volume) >= 50 ? SVG_VOL_HIGH : SVG_VOL_LOW)
      btn.classList.toggle('muted', muted)
      btn.title = muted ? '取消静音' : '静音'
    }

    // 播放顺序按钮：四态循环切换 none → all → one → shuffle → none（v1.3.2 / v1.3.4 换 lucide 风格 SVG 跟随主题色）
    // SVG path 与主窗口 lucide-react 的 ArrowRight / Repeat / Repeat1 / Shuffle 保持一致
    const SVG_REPEAT = '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>'
    const SVG_REPEAT1 = SVG_REPEAT + '<path d="M11 10h1v4"/>'
    const SVG_SHUFFLE = '<path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.8-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/>'
    const REPEAT_META = {
      none:    { icon: SVG_REPEAT, badge: false, title: '播放顺序：顺序播放（点击切换为列表循环）' },
      all:     { icon: SVG_REPEAT, badge: false, title: '播放顺序：列表循环（点击切换为单曲循环）' },
      one:     { icon: SVG_REPEAT1, badge: true, title: '播放顺序：单曲循环（点击切换为随机播放）' },
      shuffle: { icon: SVG_SHUFFLE, badge: false, title: '播放顺序：随机播放（点击切换为顺序播放）' },
    }
    function renderRepeatBtn() {
      const m = REPEAT_META[state.repeatMode] || REPEAT_META.none
      const icon = $('repeatIcon')
      icon.innerHTML = m.icon
      const badge = $('repeatBadge')
      badge.style.display = m.badge ? 'block' : 'none'
      $('repeat').title = m.title
      $('repeat').classList.toggle('off', state.repeatMode === 'none')
    }

    onState((next) => {
      state = next || state
      // v1.3.9-beta9 回流合并：主窗口尚未持久化完成时推回的仍是旧外观值，直接赋值会把用户
      // 刚改好的字号/粗细打回（滑块弹回根因）。期望值未达成前用 apPending 覆盖之；一旦主窗口
      // 真值到达（与期望一致）或超过 2s 即释放，不影响设置页后续正常回流。
      if (apPending) {
        const same = Number(state.lyricFontSize) === apPending.lyricFontSize
          && Number(state.lyricFontWeight) === apPending.lyricFontWeight
          && state.lyricTextColor === apPending.lyricTextColor
          && state.lyricControlColor === apPending.lyricControlColor
          && state.lyricFontFamily === apPending.lyricFontFamily
          && Number(state.lyricBgOpacity) === Number(apPending.lyricBgOpacity)
        if (same || Date.now() - apPending.at > 2000) apPending = null
        else Object.assign(state, apPending)
      }
      render()
    })
    $('play').onclick = () => sendCommand({ type: 'toggle' })
    $('next').onclick = () => sendCommand({ type: 'next' })
    $('prev').onclick = () => sendCommand({ type: 'prev' })
    $('closeBtn').onclick = () => sendCommand({ type: 'close-lyric-window' })
    // v1.3.9-beta4 真因：beta3 gear handler 写在第437行(所有面板初始化之后)，若其间任一句运行时抛错则脚本中断、
    // addEventListener 根本没注册→:active(CSS)有动画但无反应。close 在363行早于该段故正常。修复：handler 紧跟 close 注册，
    // 用与 close 完全相同的 onclick，元素现取不依赖后置 apPanel 变量，彻底排除注册时机/抛错中断/作用域三因素。
    $('appearBtn').onclick = () => {
      const panel = document.getElementById('appearPanel')
      const open = panel.classList.toggle('open')
      document.getElementById('appearBtn').classList.toggle('on', open)
    }
    $('repeat').onclick = () => sendCommand({ type: 'cycle-repeat-mode' })
    $('openPlayer').onclick = () => sendCommand({ type: 'show-player' })
    $('lockBtn').onclick = () => sendCommand({ type: 'toggle-lock' })
    /*
     * v1.4.18-pre3（F）：Ctrl + 滚轮缩放整窗。
     *
     * 不加 Ctrl 会与「滚动歌词」抢手感，且普通滚轮在窗上本来没用途。
     * 节流 120ms：一次滚动会连发很多 wheel 事件，逐个发命令会把主进程刷爆。
     */
    let zoomScale = 1
    let zoomTimer = null
    document.querySelector('.wrap').addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      zoomScale = Math.min(1.8, Math.max(0.6, zoomScale + (e.deltaY < 0 ? 0.06 : -0.06)))
      if (zoomTimer) clearTimeout(zoomTimer)
      zoomTimer = setTimeout(() => { sendCommand({ type: 'zoom', scale: zoomScale }) }, 120)
    }, { passive: false })
    $('layerBtn').onclick = () => sendCommand({ type: 'cycle-layer' })
    volInput.addEventListener('input', () => sendCommand({ type: 'volume', value: Number(volInput.value) }))
    /*
     * 静音：本地先乐观切换图标（等回流再确认），并让主窗口去改真正的静音态。
     * 音量不归零——取消静音时要回到原音量，把 volume 设 0 会丢掉这个值。
     */
    $('muteBtn').onclick = () => {
      state.isMuted = !state.isMuted
      renderMute()
      sendCommand({ type: 'toggle-mute' })
    }

    // ===== v1.3.6 外观设置小面板 =====
    const apPanel = $('appearPanel')
    const apTextColor = $('apTextColor'), apCtrlColor = $('apCtrlColor')
    const apFontSize = $('apFontSize'), apFontWeight = $('apFontWeight')
    const apFontFamily = $('apFontFamily')
    const apBgOpacity = $('apBgOpacity')
    const apAutoText = $('apAutoText'), apAutoCtrl = $('apAutoCtrl')
    const apTextRight = $('apTextRight'), apCtrlRight = $('apCtrlRight')
    let fontsFilled = false  // v1.3.9-beta7 提前声明：beta6 把它放在 forEach 之后，歌词窗脚本一旦在 forEach 处加载异常，fontsFilled 永不初始化，render→tryFillFonts 触发 TDZ 崩溃，拖垮整个 render（歌词卡在未在播放、颜色/字体全失效）

    function syncPanelInputs() {
      // 自动开关：不受待回流保护约束，实时跟随 state（开关可即时点）
      if (apAutoText.checked !== Boolean(state.autoTextColor)) apAutoText.checked = Boolean(state.autoTextColor)
      if (apAutoCtrl.checked !== Boolean(state.autoControlColor)) apAutoCtrl.checked = Boolean(state.autoControlColor)
      // 色块：自动开启时显示当前生效的自动色并置灰；关闭时显示手动色可编辑
      apTextRight.classList.toggle('dim', Boolean(state.autoTextColor))
      apCtrlRight.classList.toggle('dim', Boolean(state.autoControlColor))
      if (apEditing) return
      if (awaitingSettle()) return
      const showText = effTextColor()
      const showCtrl = effCtrlColor()
      if (apTextColor.value !== showText) apTextColor.value = showText
      if (apCtrlColor.value !== showCtrl) apCtrlColor.value = showCtrl
      if (Number(apFontSize.value) !== (state.lyricFontSize || 30)) apFontSize.value = state.lyricFontSize || 30
      if (Number(apFontWeight.value) !== (state.lyricFontWeight || 820)) apFontWeight.value = state.lyricFontWeight || 820
      $('apFontSizeVal').textContent = String(state.lyricFontSize || 30)
      $('apFontWeightVal').textContent = String(state.lyricFontWeight || 820)
      const fam = state.lyricFontFamily || 'system-ui'
      if (apFontFamily.value !== fam) apFontFamily.value = fam
      const bg = Number.isFinite(state.lyricBgOpacity) ? state.lyricBgOpacity : 52
      if (Number(apBgOpacity.value) !== bg) apBgOpacity.value = bg
      $('apBgOpacityVal').textContent = bg + '%'
    }

    // 即时预览：直接改 CSS var（不等主进程回流），同时节流发送持久化命令
    // 统一构造外观快照：色块在自动模式下显示的是自动色（仅预览），绝不能当手动色发回。
    // 故：自动开→沿用 state 手动色（不变）；自动关→读色块当前值作手动色。两处（节流+松手flush）共用，避免重复。
    function buildAppearanceSnap() {
      return {
        lyricTextColor: apAutoText.checked ? (state.lyricTextColor || '#ffffff') : apTextColor.value,
        lyricControlColor: apAutoCtrl.checked ? (state.lyricControlColor || '#ff375f') : apCtrlColor.value,
        lyricFontSize: Number(apFontSize.value), lyricFontWeight: Number(apFontWeight.value),
        lyricFontFamily: apFontFamily.value,
        // v1.4.17：背景不透明度随外观快照一起回流持久化
        lyricBgOpacity: Number(apBgOpacity.value),
      }
    }
    let apTimer = null
    function pushAppearance() {
      // v1.3.9-beta6 真因：原节流到点才读 DOM，但拖完松手后 250ms 进度回流会先把滑块重置回旧 state 值，
      // 到点读到的是被重置的旧值→永远发旧值（字号/粗细改不动）。改为调用时捕获快照值。
      const snap = buildAppearanceSnap()
      // v1.3.9-beta9 本地乐观更新：beta8 的 apPending 要等命令绕回主窗口再推回来才算 settled，
      // 命令一旦丢失或主窗口节流，2s 超时后回流仍用旧值覆盖 → 滑块照样弹回。
      // 改为立即写进本地 state，控件与 CSS 天然一致；apPending 只用于在回流里挡住旧的覆盖值。
      apPending = { ...snap, at: Date.now() }
      Object.assign(state, snap)
      if (apTimer) clearTimeout(apTimer)
      apTimer = setTimeout(() => {
        sendCommand({ type: 'update-lyric-appearance', ...snap })
      }, 300)
    }
    function applyAppearance() {
      const root = document.documentElement
      root.style.setProperty('--lyric-color', apTextColor.value)
      root.style.setProperty('--ctrl-color', apCtrlColor.value)
      root.style.setProperty('--lyric-font-size', apFontSize.value + 'px')
      root.style.setProperty('--lyric-font-weight', apFontWeight.value)
      if (apFontFamily.value) root.style.setProperty('--lyric-font-family', apFontFamily.value)
      // v1.4.17 背景透明度即时预览：拖到 0 就立刻全透明，不必等回流
      root.style.setProperty('--bg-opacity', apBgOpacity.value)
      $('apFontSizeVal').textContent = apFontSize.value
      $('apFontWeightVal').textContent = apFontWeight.value
      $('apBgOpacityVal').textContent = apBgOpacity.value + '%'
      pushAppearance()
    }
    // v1.3.9-beta9 真因(ASI 陷阱)：上一行 "})" 无分号 + 行首 "[" 会被解析为成员访问
    // forEach(...)[apFontSize, apFontWeight] → undefined[HTMLInputElement] 抛错，中断脚本后半段，
    // 导致字号/粗细的 input/change 监听从 v1.3.5 起从未绑上（滑块靠原生行为可拖，松手后被回流
    // 重置回 state 值 = 用户看到的"弹回、无反应"）。改用命名数组 + 显式分号，不再出现行首 "["。
    // v1.3.9-pre3 色块即取色入口（与设置页一致）：
    // Windows → 拦截原生调色板，点色块弹自写取色面板窗（携带当前色作初始值），面板确定后主进程转
    //   单字段 update-lyric-appearance 回流写 state→syncPanelInputs 回写色块 + applyAppearance 刷新 CSS 变量；
    // 非 Windows → 保留原生 input[type=color]（即时预览 + 节流持久化）。
    const isWin = /windows/i.test(navigator.userAgent)
    const colorInputs = [apTextColor, apCtrlColor]
    if (isWin) {
      apTextColor.addEventListener('click', (e) => { e.preventDefault(); sendCommand({ type: 'pick-color', target: 'text', current: apTextColor.value }) })
      apCtrlColor.addEventListener('click', (e) => { e.preventDefault(); sendCommand({ type: 'pick-color', target: 'ctrl', current: apCtrlColor.value }) })
    } else {
      colorInputs.forEach((el) => {
        el.addEventListener('input', () => { apEditing = true; applyAppearance() })
        el.addEventListener('change', () => { apEditing = false; applyAppearance() })
      })
    }
    // v1.3.10 自动开关：切换时本地乐观更新 state.auto*Color 标志 + 立即刷新生效色，
    // 并只发开关字段（不动手动色）；回流持久化后主进程自动色链路据此启停。
    apAutoText.addEventListener('change', () => {
      state.autoTextColor = apAutoText.checked
      document.documentElement.style.setProperty('--lyric-color', effTextColor())
      apTextRight.classList.toggle('dim', state.autoTextColor)
      sendCommand({ type: 'update-lyric-appearance', autoTextColor: state.autoTextColor })
    })
    apAutoCtrl.addEventListener('change', () => {
      state.autoControlColor = apAutoCtrl.checked
      document.documentElement.style.setProperty('--ctrl-color', effCtrlColor())
      apCtrlRight.classList.toggle('dim', state.autoControlColor)
      sendCommand({ type: 'update-lyric-appearance', autoControlColor: state.autoControlColor })
    })
    const rangeInputs = [apFontSize, apFontWeight, apBgOpacity]
    rangeInputs.forEach((el) => {
      el.addEventListener('pointerdown', () => { apEditing = true })
      el.addEventListener('input', applyAppearance)
      // v1.3.9-beta9 松手：先 applyAppearance 用最终值刷新 apPending 与 CSS（否则 apPending 停在
      // 最后一次 input 的中间值，真值回流到达时判不等、保护无法按时释放），再立即 flush 发送缩短往返。
      el.addEventListener('change', () => {
        apEditing = false
        applyAppearance()
        if (apTimer) { clearTimeout(apTimer); apTimer = null }
        sendCommand({ type: 'update-lyric-appearance', ...buildAppearanceSnap() })
      })
    })
    // v1.3.8 字体下拉：选中即时预览 + 持久化
    apFontFamily.addEventListener('change', () => { applyAppearance() })
    // v1.3.9-beta6 真因：字体走独立 request-fonts/mini:fonts 通道在 data: 窗里始终收不到；
    // 改随已验证通畅的 mini:state 通道下发 fontList，render 里一次性填充。
    function tryFillFonts() {
      try {
        if (fontsFilled) return
        const list = state.fontList
        if (!Array.isArray(list) || !list.length) return
        const want = state.lyricFontFamily || 'system-ui'
        const items = ['system-ui', ...list.filter((f) => f !== 'system-ui')]; if (want !== 'system-ui' && items.indexOf(want) < 0) items.push(want)
        apFontFamily.innerHTML = items.map((f) => {
          const label = f === 'system-ui' ? '默认（跟随系统）' : f
          return '<option value="' + f + '">' + label + '</option>'
        }).join('')
        apFontFamily.value = want
        fontsFilled = true
      } catch (e) { /* 字体填充失败不得影响歌词渲染主循环 */ }
    }
    // 面板内点击不冒泡到窗口拖拽层
    apPanel.onclick = (e) => e.stopPropagation()
    render()
  </script>
</body>
</html>`
}

/**
 * v1.4.18-pre2（B）：把「锁定」落到窗口上。
 *
 * 锁定 = setIgnoreMouseEvents(true, { forward: true })。
 * forward 必须开：不开的话连 mousemove 都收不到，就没法做「光标靠近
 * 控制坞就临时解除穿透」——用户会被锁在外面，只能去任务栏杀进程。
 */
function applyClickThrough(): void {
  if (!lyricWindow || lyricWindow.isDestroyed()) return
  try {
    if (lyricLocked) {
      lyricWindow.setIgnoreMouseEvents(true, { forward: true })
    } else {
      lyricWindow.setIgnoreMouseEvents(false)
    }
  } catch {
    /* 平台不支持穿透时退化为不穿透，不影响其它功能 */
  }
  // 通知渲染层切换锁定态 UI（解锁按钮 / 锁定提示）
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    lyricWindow.webContents.send('mini:lock', { locked: lyricLocked })
  }
}

/** v1.4.19-pre3：当前是否处于锁定穿透态（供托盘与主窗口查询） */
export function isLyricLocked(): boolean {
  return lyricLocked
}

/**
 * v1.4.19-pre3：强制解锁。
 *
 * 穿透锁死的最后一道出口：托盘菜单直接调它。
 * 即使光标轮询、失焦解除都失效，用户也能从这里把锁解开，
 * 不必去任务管理器杀进程。
 */
export function unlockLyricWindow(): void {
  if (!lyricLocked) return
  lyricLocked = false
  hoverFailStreak = 0
  applyClickThrough()
  // 解锁后把窗拉到前台，让用户立刻看到「它回来了」
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    try {
      lyricWindow.setAlwaysOnTop(true, 'screen-saver')
      lyricWindow.showInactive()
    } catch { /* 忽略 */ }
  }
}

/**
 * v1.4.18-pre2（D）：把层级落到窗口上。
 *
 * screen-saver 档能压过全屏；normal 档交给系统正常排序。
 * 注意 normal 不是「沉底」——只是想让它别压全屏视频。
 */
function applyLayer(): void {
  if (!lyricWindow || lyricWindow.isDestroyed()) return
  try {
    if (lyricLayer === 'always') {
      lyricWindow.setAlwaysOnTop(true, 'screen-saver')
    } else {
      lyricWindow.setAlwaysOnTop(false)
    }
  } catch {
    /* 层级设置失败不影响窗口可用性 */
  }
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    lyricWindow.webContents.send('mini:layer', { layer: lyricLayer })
  }
}

/**
 * v1.4.18-pre2（B）：锁定态下的「逃生热区」。
 *
 * 做法：穿透开着时，主进程按光标位置判断。光标落在窗口范围内就临时
 * 取消穿透（此时用户能点到解锁按钮），离开窗口再恢复穿透。
 *
 * 只在锁定态生效，平时完全不动——不锁定就没有这个问题。
 * 用 getCursorScreenPoint 而不是监听 DOM mousemove：穿透后 DOM 收不到事件。
 */
let hoverTimer: ReturnType<typeof setInterval> | null = null
let hoveringWindow = false
/*
 * v1.4.19-pre3：轮询失败计数。
 *
 * 原实现的 catch 只是「跳过这一拍」，但若轮询持续失败（取光标抛错、
 * 窗口句柄异常等），穿透就一直开着——用户点不动、也解锁不了，
 * 只能去任务管理器杀进程。这条兜底：连续失败到阈值就自动解锁，
 * 把「打不开」降级成「锁被解开了」，后者是可用状态。
 */
let hoverFailStreak = 0
const HOVER_FAIL_UNLOCK = 10 // 约 1.6 秒（160ms × 10）

function startHoverWatch(): void {
  if (hoverTimer) return
  hoverTimer = setInterval(() => {
    if (!lyricLocked || !lyricWindow || lyricWindow.isDestroyed()) {
      if (hoveringWindow) {
        hoveringWindow = false
        if (lyricWindow && !lyricWindow.isDestroyed()) {
          lyricWindow.setIgnoreMouseEvents(true, { forward: true })
          lyricWindow.webContents.send('mini:lock-hover', { hovering: false })
        }
      }
      return
    }
    try {
      const pt = screen.getCursorScreenPoint()
      const b = lyricWindow.getBounds()
      const inside = pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height
      if (inside === hoveringWindow) return
      hoveringWindow = inside
      if (inside) {
        // 光标进来：临时可点，让用户能按解锁
        lyricWindow.setIgnoreMouseEvents(false)
        lyricWindow.webContents.send('mini:lock-hover', { hovering: true })
      } else {
        lyricWindow.setIgnoreMouseEvents(true, { forward: true })
        lyricWindow.webContents.send('mini:lock-hover', { hovering: false })
      }
      // 这一拍成功：清掉失败计数
      hoverFailStreak = 0
    } catch {
      /*
       * v1.4.19-pre3：连续失败到阈值就自动解锁。
       *
       * 不这么做的话，一旦取光标持续抛错，穿透会一直开着，
       * 用户既点不到窗、也点不到解锁按钮——把自己锁在门外。
       */
      hoverFailStreak += 1
      if (hoverFailStreak >= HOVER_FAIL_UNLOCK) {
        hoverFailStreak = 0
        lyricLocked = false
        try {
          lyricWindow.setIgnoreMouseEvents(false)
          lyricWindow.webContents.send('mini:lock', { locked: false })
        } catch {
          /* 窗口可能已经没了，忽略 */
        }
        console.warn('[lyric] 穿透轮询连续失败，已自动解锁以免锁死')
      }
    }
  }, 160)
}

function stopHoverWatch(): void {
  if (hoverTimer) {
    clearInterval(hoverTimer)
    hoverTimer = null
  }
  hoveringWindow = false
}

/**
 * v1.4.18-pre1（A）：显示前把窗拉回一个可见位置。
 *
 * 拔掉副屏、改分辨率、从扩展坞断开——这些都会让上次的坐标落在屏幕外。
 * 每次显示都重新解析一次，用户就不用去任务管理器里救窗。
 */
function applySavedBounds(win: BrowserWindow): void {
  if (!win || win.isDestroyed()) return
  try {
    const resolved = resolveLyricBounds()
    const cur = win.getBounds()
    // 已经在可见位置就不动，避免每次显示都重置用户刚拖好的位置
    if (cur.x === resolved.bounds.x && cur.y === resolved.bounds.y
      && cur.width === resolved.bounds.width && cur.height === resolved.bounds.height) return
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea
      const ox = Math.min(cur.x + cur.width, a.x + a.width) - Math.max(cur.x, a.x)
      const oy = Math.min(cur.y + cur.height, a.y + a.height) - Math.max(cur.y, a.y)
      return ox >= 40 && oy >= 20
    })
    if (!visible) win.setBounds(resolved.bounds, false)
  } catch {
    /* 解析失败保持现状，不影响显示 */
  }
}

function createLyricWindow() {
  if (lyricWindow && !lyricWindow.isDestroyed()) return lyricWindow
  /*
   * v1.4.18-pre1（A + E）：
   *
   * 此前这里是写死的「主屏底部居中」，且每次新建都回到那个位置
   * ——关掉再开就跳回右下角，是长期抱怨点。
   * 现在位置/尺寸/所属屏从 lyricWindowState 读，按屏分桶保存；
   * 越界（拔屏、改分辨率）时自动回落到该屏默认位，不会把窗弄丢。
   */
  const resolved = resolveLyricBounds()
  const layer = resolved.layer
  /*
   * 尺寸来源：状态里记的（用户滚轮缩放过就用缩放后的），否则默认 660×196。
   *
   * 默认值的来历：620→660 是因为控制坞多了两个时间标签；170→196 是因为
   * 控制坞多了进度条行。改动这两个数字要同步 lyricWindowState 的默认值。
   */
  const { width: WIN_W, height: WIN_H } = resolved.bounds
  lyricWindow = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    x: resolved.bounds.x,
    y: resolved.bounds.y,
    minWidth: 320,
    minHeight: 120,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    // A 项：允许调尺寸（F 项的滚轮缩放也走这里）
    resizable: true,
    // D 项：层级由状态决定，'normal' 时不压全屏
    alwaysOnTop: layer === 'always',
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: miniPreloadPath(),
    },
  })
  if (layer === 'always') lyricWindow.setAlwaysOnTop(true, 'screen-saver')
  lyricWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(getLyricHtml())}`)

  /*
   * A + E：拖动/缩放后记住落点。
   *
   * - moved：用户拖完松手。拖动**过程中**不吸附也不写盘——
   *   中途吸附会把窗从光标下拽走，写盘则是纯浪费。
   * - moved 里做边缘吸附（E），吸附结果直接 setBounds，
   *   用户会看到窗「咔」地贴边，这是他要的行为。
   */
  lyricWindow.on('moved', () => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return
    const raw = lyricWindow.getBounds()
    const snapped = snapToEdges(raw)
    if (snapped.x !== raw.x || snapped.y !== raw.y) {
      lyricWindow.setBounds(snapped, false)
    }
    rememberLyricBounds(snapped, layer)
  })
  lyricWindow.on('resized', () => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return
    rememberLyricBounds(lyricWindow.getBounds(), layer)
  })
  lyricWindow.on('closed', () => {
    // 关闭前把待写的状态落盘，避免防抖窗口内丢位置
    flushLyricWindowState()
    stopHoverWatch()
    lyricWindow = null
  })
  startHoverWatch()
  return lyricWindow
}

export function showLyricWindow() {
  const win = createLyricWindow()
  if (!win) return
  // 取消待执行的淡出隐藏，回到"可见"意图
  if (pendingHideTimer) { clearTimeout(pendingHideTimer); pendingHideTimer = null }
  lyricHiding = false
  /*
   * v1.4.18-pre2（D）：层级跟随状态，不再无条件钉死在 screen-saver。
   * 'normal' 档要让用户能把窗压到全屏视频之下。
   */
  if (getLyricLayer() === 'always') win.setAlwaysOnTop(true, 'screen-saver')
  else win.setAlwaysOnTop(false)
  // 每次显示前重新校验落点：这期间可能拔了屏或改了分辨率
  applySavedBounds(win)
  win.showInactive()
  // v1.4.5-pre2 淡入：向歌词窗下发显示信号触发 .wrap CSS 过渡。
  // 首帧新建窗 webContents 尚未加载完，此时 send 会丢，故挂 did-finish-load 补发；复用窗直接发。
  const pushShow = () => {
    if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.webContents.send('mini:visibility', { show: true })
  }
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', pushShow)
  else pushShow()
  // v1.3.9-beta6 枚举系统字体缓存后随 mini:state 下发给歌词窗字体下拉（data: 窗独立通道收不到，改走已验证通畅的 state 通道）
  if (!cachedFontList.length) {
    collectSystemFonts().then((list) => { cachedFontList = list; broadcast() }).catch(() => { /* 枚举失败保留默认项 */ })
  }
  broadcast()
  notifyLyricVisible()
}

export function hideLyricWindow() {
  if (!lyricWindow || lyricWindow.isDestroyed()) { notifyLyricVisible(); return }
  // v1.4.5-pre2 淡出：先通知歌词窗播放 CSS 过渡，置 lyricHiding（逻辑上立即视为隐藏，
  // 使 isLyricVisible/tray/按钮同步更新），动画播完 HIDE_ANIM_MS 后再真正 win.hide()。
  lyricWindow.webContents.send('mini:visibility', { show: false })
  lyricHiding = true
  if (pendingHideTimer) clearTimeout(pendingHideTimer)
  pendingHideTimer = setTimeout(() => {
    pendingHideTimer = null
    if (lyricHiding && lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.hide()
  }, HIDE_ANIM_MS)
  notifyLyricVisible()
}

export function isLyricVisible() {
  // 淡出计时窗口内 lyricHiding=true 视为已隐藏，保证托盘文案/按钮态与实际意图一致
  return Boolean(lyricWindow && !lyricWindow.isDestroyed() && lyricWindow.isVisible() && !lyricHiding)
}

function notifyLyricVisible() {
  // 先刷新托盘按钮可见状态（不依赖主窗口是否存在）
  onLyricVisibleChanged?.()
  const main = getMainWindow?.()
  if (!main || main.isDestroyed()) return
  // 同时下发意图与抑制状态：渲染层按钮文字跟随“用户意图”，
  // 播放页可据 suppressed 判断是否需要提示“退出后即出现”
  main.webContents.send('mini:lyric-visible', {
    visible: isLyricVisible(),
    intent: lyricIntent,
    suppressed: isLyricSuppressed(),
    // v1.4.19-pre3：锁定态一并下发，托盘据此显示解锁入口
    locked: lyricLocked,
  })
}

/** 切换桌面歌词（切换的是用户意图，是否立即显示由状态机决定） */
export function toggleLyricWindow() {
  lyricIntent = !lyricIntent
  applyLyricVisibility()
}

/** 退出清理：销毁桌面歌词窗（destroy 绕过一切 close 拦截） */
export function destroyLyricWindow() {
  // 退出清理不等动画：取消淡出计时并直接销毁
  if (pendingHideTimer) { clearTimeout(pendingHideTimer); pendingHideTimer = null }
  lyricHiding = false
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    lyricWindow.destroy()
    console.log('[quit] 桌面歌词窗已销毁')
  }
  lyricWindow = null
}

/** 主窗口焦点/显隐变化时重新计算桌面歌词可见性 */
export function onMainWindowActivityChanged() {
  applyLyricVisibility()
}

export function registerMiniWindowHandlers(opts: { getMainWindow: () => BrowserWindow | null; onLyricVisibleChange?: () => void }) {
  getMainWindow = opts.getMainWindow
  onLyricVisibleChanged = opts.onLyricVisibleChange ?? null

  /*
   * v1.4.18-pre1（E）：显示器拔插 / 分辨率变化后把歌词窗拉回可见区域。
   *
   * 不挂这个监听的话，拔掉副屏后窗会留在已经不存在的坐标上——
   * 用户既看不到也拖不回来（窗在屏幕外，鼠标够不着）。
   */
  const onDisplaysChanged = () => {
    if (lyricWindow && !lyricWindow.isDestroyed()) applySavedBounds(lyricWindow)
  }
  screen.on('display-removed', onDisplaysChanged)
  screen.on('display-added', onDisplaysChanged)
  screen.on('display-metrics-changed', onDisplaysChanged)

  // 主窗口渲染层 → 主进程：推送完整播放状态
  // 入站状态不包含 fontList：字体列表是主进程自己枚举并缓存（cachedFontList），
  // 广播时才合并进去（见下方 broadcast）。要求渲染层回传它是错的——
  // 它既不知道系统字体，也没有理由知道。
  ipcMain.on('mini:state', (_event, state: Omit<MiniPlayerState, 'fontList'>) => {
    if (!state || typeof state !== 'object') return
    miniState = {
      hasTrack: Boolean(state.hasTrack),
      title: String(state.title || ''),
      artist: String(state.artist || ''),
      coverUrl: String(state.coverUrl || ''),
      isPlaying: Boolean(state.isPlaying),
      volume: Number.isFinite(state.volume) ? state.volume : miniState.volume,
      isMuted: Boolean(state.isMuted),
      progress: Number.isFinite(state.progress) ? state.progress : 0,
      duration: Number.isFinite(state.duration) ? state.duration : 0,
      lyricLines: Array.isArray(state.lyricLines) ? state.lyricLines : [],
      synced: Boolean(state.synced),
      // v1.4.16-pre5：归属与加载态必须跟着 lyricLines 一起走，不能沿用上一次的值
      lyricTrackId: typeof state.lyricTrackId === 'string' ? state.lyricTrackId : '',
      lyricLoading: Boolean(state.lyricLoading),
      theme: state.theme === 'light' ? 'light' : 'dark',
      lyricTextColor: typeof state.lyricTextColor === 'string' && state.lyricTextColor ? state.lyricTextColor : miniState.lyricTextColor,
      lyricControlColor: typeof state.lyricControlColor === 'string' && state.lyricControlColor ? state.lyricControlColor : miniState.lyricControlColor,
      lyricFontSize: Number.isFinite(state.lyricFontSize) ? state.lyricFontSize : miniState.lyricFontSize,
      lyricFontWeight: Number.isFinite(state.lyricFontWeight) ? state.lyricFontWeight : miniState.lyricFontWeight,
      lyricFontFamily: typeof state.lyricFontFamily === 'string' && state.lyricFontFamily ? state.lyricFontFamily : miniState.lyricFontFamily,
      // v1.4.17 背景不透明度：0 是合法值（全透明），不能用 truthy 判断
      lyricBgOpacity: Number.isFinite(state.lyricBgOpacity) ? Number(state.lyricBgOpacity) : miniState.lyricBgOpacity,
      // v1.4.18-pre3（G）：长句策略，非法值一律回落到 auto
      lyricLineMode: (state.lyricLineMode === 'oneline' || state.lyricLineMode === 'wrap') ? state.lyricLineMode : (state.lyricLineMode === 'auto' ? 'auto' : miniState.lyricLineMode),
    repeatMode: (state.repeatMode === 'none' || state.repeatMode === 'all' || state.repeatMode === 'one' || state.repeatMode === 'shuffle') ? state.repeatMode : miniState.repeatMode,
      autoTextColor: Boolean(state.autoTextColor),
      autoControlColor: Boolean(state.autoControlColor),
      autoLyricTextColor: typeof state.autoLyricTextColor === 'string' ? state.autoLyricTextColor : miniState.autoLyricTextColor,
      autoLyricControlColor: typeof state.autoLyricControlColor === 'string' ? state.autoLyricControlColor : miniState.autoLyricControlColor,
      noLyric: Boolean(state.noLyric),
      // 字体列表不由渲染层提供：保留主进程已缓存的那份，广播时会再合并 cachedFontList
      fontList: miniState.fontList,
    }
    broadcast()
    syncAutoColor()
  })

  // v1.4.21-pre1：仅进度变化的轻量通道。每 250ms 的 timeupdate 只更新数值并广播，
  // 不再重新构造/序列化整份状态（含歌词数组），显著降低长期播放的 IPC 开销。
  ipcMain.on('mini:progress', (_event, progress: number, duration: number) => {
    if (Number.isFinite(progress)) miniState.progress = progress
    if (Number.isFinite(duration)) miniState.duration = duration
    broadcast()
  })
  // 小窗 → 主进程：播放命令 / 音量 / 进度 / 显示控制
  ipcMain.on('mini:command', (_event, cmd: MiniCommand) => {
    handleCommand(cmd)
  })

  // 主窗口请求打开/关闭桌面歌词
  ipcMain.on('mini:toggle-lyric', () => toggleLyricWindow())

  // 主窗口查询桌面歌词状态（visible=实际可见 / intent=用户意图 / suppressed=播放页抑制中）
  ipcMain.handle('mini:get-lyric-visible', () => ({
    visible: isLyricVisible(),
    intent: lyricIntent,
    suppressed: isLyricSuppressed(),
    locked: lyricLocked,
  }))

  // 主窗口显式打开/关闭桌面歌词（同时修改用户意图）
  ipcMain.on('mini:show-lyric', () => {
    lyricIntent = true
    applyLyricVisibility()
  })
  ipcMain.on('mini:hide-lyric', () => {
    lyricIntent = false
    applyLyricVisibility()
  })

  // 主窗口渲染层上报播放页（NowPlaying）开关状态，用于计算抑制
  ipcMain.on('mini:set-now-playing', (_event, open: unknown) => {
    nowPlayingOpen = Boolean(open)
    applyLyricVisibility()
  })
}
