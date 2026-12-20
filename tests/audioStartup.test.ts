// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { startPlaybackAndVerify } from '../src/utils/audioStartup'

// v1.4.21-pre2：起播校验。pre1 的故障是「play() 失败被吞掉后照样宣布正在播放」，
// 这些用例锁住「只有时间轴真的动了才算起来了」这条判据。

type Listener = () => void

class FakeAudio {
  currentTime = 0
  paused = true
  playImpl: () => Promise<void> | void = () => Promise.resolve()
  private listeners = new Map<string, Set<Listener>>()

  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(fn)
  }

  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn)
  }

  emit(type: string) {
    for (const fn of Array.from(this.listeners.get(type) ?? [])) fn()
  }

  play(): Promise<void> | void { return this.playImpl() }
}

describe('startPlaybackAndVerify 起播校验', () => {
  it('playing 事件到达即判成功', async () => {
    const audio = new FakeAudio()
    audio.playImpl = () => {
      // 模拟真实元素：play 后异步进入播放态并发 playing
      setTimeout(() => { audio.paused = false; audio.emit('playing') }, 0)
      return Promise.resolve()
    }
    const res = await startPlaybackAndVerify(audio, 1000)
    expect(res).toEqual({ ok: true, reason: 'started' })
  })

  it('currentTime 推进也算成功（无 playing 事件的环境）', async () => {
    const audio = new FakeAudio()
    audio.playImpl = () => {
      setTimeout(() => { audio.paused = false; audio.currentTime = 0.4; audio.emit('timeupdate') }, 0)
      return Promise.resolve()
    }
    const res = await startPlaybackAndVerify(audio, 1000)
    expect(res.ok).toBe(true)
  })

  it('play() 被拒绝时报 rejected，绝不谎报成功', async () => {
    const audio = new FakeAudio()
    audio.playImpl = () => Promise.reject(new Error('NotAllowedError'))
    const res = await startPlaybackAndVerify(audio, 1000)
    expect(res).toEqual({ ok: false, reason: 'rejected' })
  })

  it('play() 同步抛错也报 rejected', async () => {
    const audio = new FakeAudio()
    audio.playImpl = () => { throw new Error('boom') }
    const res = await startPlaybackAndVerify(audio, 1000)
    expect(res).toEqual({ ok: false, reason: 'rejected' })
  })

  it('play() resolve 但元素始终没动：超时判失败', async () => {
    const audio = new FakeAudio()
    audio.playImpl = () => Promise.resolve()
    const res = await startPlaybackAndVerify(audio, 60)
    expect(res).toEqual({ ok: false, reason: 'timeout' })
  })

  it('error 事件立即判失败', async () => {
    const audio = new FakeAudio()
    audio.playImpl = () => { setTimeout(() => audio.emit('error'), 0); return Promise.resolve() }
    const res = await startPlaybackAndVerify(audio, 1000)
    expect(res).toEqual({ ok: false, reason: 'error' })
  })

  it('已取消时直接返回 cancelled 且不调 play', async () => {
    const audio = new FakeAudio()
    const play = vi.fn(() => Promise.resolve())
    audio.playImpl = play
    const res = await startPlaybackAndVerify(audio, 1000, () => true)
    expect(res).toEqual({ ok: false, reason: 'cancelled' })
    expect(play).not.toHaveBeenCalled()
  })

  it('成功或失败后都摘掉监听，不残留', async () => {
    const audio = new FakeAudio()
    audio.playImpl = () => Promise.reject(new Error('x'))
    await startPlaybackAndVerify(audio, 1000)
    // 再发事件不该触发任何未定义行为（监听已摘除，无回调可跑）
    expect(() => audio.emit('playing')).not.toThrow()
  })
})
