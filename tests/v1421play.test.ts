// v1.4.21-pre1：音频线路回退（BV1rNeY6mErA 30280 坏流）与歌词多源回归
import { describe, it, expect } from 'vitest'
import { getAudioUrlCandidates, getBestAudioUrl, type PlayUrlData } from '../src/services/bilibiliApi'

const stream = (id: number, bw: number, base: string, backs: string[] = []) => ({
  id, quality: id, bandwidth: bw, mimeType: 'audio/mp4', codecid: 2, baseUrl: base, backupUrl: backs,
})

const playData: PlayUrlData = {
  quality: 80, format: 'flv',
  dash: {
    video: [],
    audio: [
      stream(30216, 66192, 'https://a/30216-main', ['https://a/30216-b0']),
      stream(30280, 118862, 'https://a/30280-main', ['https://a/30280-b0', 'https://a/30280-b1']),
      stream(30232, 92082, 'https://a/30232-main', ['https://a/30232-b0']),
    ],
  },
}

describe('v1.4.21-pre1：音频线路自动回退', () => {
  it('无损偏好：30280 的主节点与 backup0 之后仍能拿到 backup1 与 30216', () => {
    const c = getAudioUrlCandidates(playData, 'lossless')
    expect(c.length).toBeGreaterThanOrEqual(7)
    expect(c[0]).toBe('https://a/30280-main')
    expect(c[1]).toBe('https://a/30280-b0')
    expect(c).toContain('https://a/30280-b1')
    expect(c).toContain('https://a/30216-main')
    expect(c).toContain('https://a/30232-main')
  })

  it('标准/高品质偏好按对应流优先，主备都展开', () => {
    const high = getAudioUrlCandidates(playData, 'high')
    expect(high[0]).toBe('https://a/30232-main')
    const std = getAudioUrlCandidates(playData, 'standard')
    expect(std[0]).toBe('https://a/30216-main')
  })

  it('去重且无音频流时返回空数组', () => {
    const dup = getAudioUrlCandidates({ ...playData, dash: { video: [], audio: [stream(30216, 1, 'https://x', ['https://x'])] } })
    expect(dup).toEqual(['https://x'])
    expect(getAudioUrlCandidates({ ...playData, dash: { video: [], audio: [] } })).toEqual([])
  })

  it('getBestAudioUrl 仍返回单条（下载/MV 导出用），行为不变', () => {
    expect(getBestAudioUrl(playData, 'lossless')).toBe('https://a/30280-main')
    expect(getBestAudioUrl(playData, 'standard')).toBe('https://a/30216-main')
  })
})
