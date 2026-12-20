/**
 * v1.4.21-pre2：起播校验。
 *
 * 背景：v1.4.21-pre1 及更早版本在 swap 里写 `audio.play().catch(warn)` 后无条件
 * `setIsPlaying(true)`。一旦 play() 被拒绝或元素根本没有推进时间，界面会宣布「正在播放」，
 * 而实际无声、进度不动——用户只能看到进度条能拖。本模块把「起播成功」定义为
 * **元素真的开始推进时间**，而不是 play() 这个 Promise 有没有 resolve。
 */

/** 起播校验的最长等待（毫秒）。超过即视为没有起来。 */
export const PLAYBACK_START_TIMEOUT_MS = 4000

/** 单条线路 canplay 探测的最长等待（毫秒）。 */
export const LINE_PROBE_TIMEOUT_MS = 8000

/** 一次换源流程（全部候选线路）的总时限，避免逐条 8s 串起来长时间静默。 */
export const TOTAL_SOURCE_DEADLINE_MS = 30000

/** 起播结果。`ok` 为真只代表时间轴确实动了。 */
export interface PlaybackStartResult {
  ok: boolean
  reason: 'started' | 'timeout' | 'error' | 'rejected' | 'cancelled'
}

/** 只声明本模块用到的那部分 HTMLAudioElement，便于测试用假对象替换。 */
export interface PlaybackProbe {
  currentTime: number
  paused: boolean
  play(): Promise<void> | void
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

/**
 * 调 play() 并等到「真的开始播」：`playing` 事件、或 currentTime 前进、或 play() resolve
 * 且元素已不在暂停态。超时、error、play() 被拒绝都返回 ok=false。
 *
 * 注意 play() resolve 本身**不作为**成功依据——它只表示播放意图被接受。
 */
export function startPlaybackAndVerify(
  audio: PlaybackProbe,
  timeoutMs: number = PLAYBACK_START_TIMEOUT_MS,
  isCancelled: () => boolean = () => false,
): Promise<PlaybackStartResult> {
  if (isCancelled()) return Promise.resolve({ ok: false, reason: 'cancelled' })

  return new Promise<PlaybackStartResult>((resolve) => {
    let settled = false

    const finish = (ok: boolean, reason: PlaybackStartResult['reason']) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      audio.removeEventListener('playing', onPlaying)
      audio.removeEventListener('timeupdate', onTimeUpdate)
      audio.removeEventListener('error', onError)
      resolve({ ok, reason })
    }

    const onPlaying = () => finish(true, 'started')
    const onTimeUpdate = () => { if (audio.currentTime > 0) finish(true, 'started') }
    const onError = () => finish(false, 'error')

    audio.addEventListener('playing', onPlaying)
    audio.addEventListener('timeupdate', onTimeUpdate)
    audio.addEventListener('error', onError)

    // 放在这里而非 let + 后赋值：finish 只在事件回调或下面的 play() 分支里被调用，
    // 那时 timer 已初始化，不存在 TDZ。
    const timer = setTimeout(() => {
      // 超时兜底：没收到事件但元素其实在走，也算起来了（部分环境不发 playing）
      if (!audio.paused && audio.currentTime > 0) finish(true, 'started')
      else finish(false, 'timeout')
    }, timeoutMs)

    let started: Promise<void> | void
    try {
      started = audio.play()
    } catch {
      finish(false, 'rejected')
      return
    }
    Promise.resolve(started).then(() => {
      // resolve 只是「播放意图被接受」；真起来了会有 playing/timeupdate，交给它们判定。
      // 但若元素已经确认在推进（无事件的实现），这里直接收口。
      if (!audio.paused && audio.currentTime > 0) finish(true, 'started')
    }).catch(() => finish(false, 'rejected'))
  })
}
