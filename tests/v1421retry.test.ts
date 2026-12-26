// v1.4.21 回归：起播失败清本曲缓存以便真正重取 playurl；校验回调不覆盖暂停/切歌
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import {
  cacheAudioSource,
  getCachedAudioSource,
  deleteCachedAudioSource,
} from '../src/services/bilibiliApi'

const ctx = readFileSync('src/contexts/PlayerContext.tsx', 'utf8')

describe('v1.4.21-pre2：起播失败重试与竞态', () => {
  it('deleteCachedAudioSource 只清指定曲目的缓存', () => {
    cacheAudioSource('BV_retry_a', { audioUrl: 'https://a', audioUrlCandidates: ['https://a'] } as never)
    cacheAudioSource('BV_retry_b', { audioUrl: 'https://b', audioUrlCandidates: ['https://b'] } as never)
    deleteCachedAudioSource('BV_retry_a')
    expect(getCachedAudioSource('BV_retry_a')).toBeNull()
    expect(getCachedAudioSource('BV_retry_b')).not.toBeNull()
  })

  it('全部线路起播失败后清理本曲缓存，下次重试重新取 playurl', () => {
    expect(ctx).toContain('deleteCachedAudioSource(currentTrack.bvid || currentTrack.id)')
    expect(ctx).toContain("showToast('无法播放：' + msg)")
  })

  it('togglePlay / 系统媒体播放的校验回调在暂停或切歌后作废', () => {
    expect(ctx).toContain('!shouldAutoplayRef.current || currentTrackRef.current?.id !== trackId')
  })
})
