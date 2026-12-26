// v1.4.21 回归：自动匹配多源取词分派 + 网易搜索分页参数
import { describe, it, expect, beforeAll, beforeEach } from 'vitest'

type Call = unknown[]

const calls = {
  search: [] as Call[],
  get: [] as Call[],
  searchNetease: [] as Call[],
  getNetease: [] as Call[],
  searchLrclib: [] as Call[],
  getLrclib: [] as Call[],
}

let qqSearchRows: unknown[] = []
let neteaseSearchRows: unknown[] = []
let lrclibSearchRows: unknown[] = []
let qqLyric: unknown = null
let neteaseLyric: unknown = null
let lrclibLyric: unknown = null

beforeAll(() => {
  ;(window as any).electronAPI = {
    lyricsApi: {
      search: async (...args: Call) => { calls.search.push(args); return qqSearchRows },
      get: async (...args: Call) => { calls.get.push(args); return qqLyric },
      searchNetease: async (...args: Call) => { calls.searchNetease.push(args); return neteaseSearchRows },
      getNetease: async (...args: Call) => { calls.getNetease.push(args); return neteaseLyric },
      searchLrclib: async (...args: Call) => { calls.searchLrclib.push(args); return lrclibSearchRows },
      getLrclib: async (...args: Call) => { calls.getLrclib.push(args); return lrclibLyric },
    },
  }
})

beforeEach(() => {
  for (const list of Object.values(calls)) list.length = 0
  qqSearchRows = []
  neteaseSearchRows = []
  lrclibSearchRows = []
  qqLyric = null
  neteaseLyric = null
  lrclibLyric = null
  localStorage.clear()
})

const track = {
  id: 'bv_auto_source_test',
  bvid: 'BV_auto_source_test',
  aid: 1,
  cid: 1,
  title: '晴天',
  artist: '周杰伦',
  coverUrl: '',
  duration: 269,
  videoUrl: '',
  playCount: 0,
  isLiked: false,
}

describe('v1.4.21：自动匹配多源取词按候选来源分派', () => {
  it('QQ 搜不到、网易命中时走网易取词，且首页 offset 为 0', async () => {
    neteaseSearchRows = [{
      name: '晴天',
      id: 186016,
      artists: [{ name: '周杰伦' }],
      album: { name: '叶惠美' },
      duration: 269000,
    }]
    neteaseLyric = { content: '[00:01.00]故事的小黄花' }

    const { getLyricForTrack } = await import('../src/services/lyrics')
    const res = await getLyricForTrack(track as any)

    expect(res).not.toBeNull()
    expect(res!.lines[0].text).toBe('故事的小黄花')
    // 不能再把网易 songId 丢给 QQ 的 OIAPI 取词
    expect(calls.get).toHaveLength(0)
    expect(calls.getNetease).toHaveLength(1)
    expect(calls.getNetease[0][0]).toBe(186016)
    // 自动匹配必须从网易第一页取，offset 不能误传成 10
    expect(calls.searchNetease.length).toBeGreaterThan(0)
    expect(calls.searchNetease.every((args) => args[1] === 0)).toBe(true)
  })

  it('QQ 命中时带 songmid 走官方取词', async () => {
    qqSearchRows = [{
      name: '晴天',
      singer: ['周杰伦'],
      album: '叶惠美',
      mid: 'mid_abc',
      id: '97773',
      album_mid: '',
      duration: 269,
      image: '',
    }]
    qqLyric = { content: '[00:02.00]刮风这天' }

    const { getLyricForTrack } = await import('../src/services/lyrics')
    const res = await getLyricForTrack(track as any)

    expect(res).not.toBeNull()
    expect(res!.lines[0].text).toBe('刮风这天')
    expect(calls.getNetease).toHaveLength(0)
    expect(calls.get).toHaveLength(1)
    expect(calls.get[0][0]).toBe('97773')
    expect(calls.get[0][2]).toBe('mid_abc')
  })
})
