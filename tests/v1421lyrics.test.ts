// v1.4.21-pre1：歌词多源与缓存回归
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const lyricsSrc = readFileSync('src/services/lyrics.ts', 'utf8')
const apiSrc = readFileSync('electron/lyricsApi.ts', 'utf8')
const preloadSrc = readFileSync('electron/preload.cjs', 'utf8')

describe('v1.4.21-pre1：歌词多源自动匹配', () => {
  it('自动匹配按 QQ → 网易 → LRCLIB 多源补搜，不再只走单源', () => {
    expect(lyricsSrc).toContain('const searchers = [oiSearch, neteaseSearch, lrclibSearch]')
    expect(lyricsSrc).toContain('outer: for (const search of searchers)')
  })

  it('缓存 key 升级到 v3，作废旧版单源造成的 miss 缓存', () => {
    expect(lyricsSrc).toContain("const CACHE_KEY = 'bilimusic_lyrics_v3'")
    expect(lyricsSrc).not.toContain("const CACHE_KEY = 'bilimusic_lyrics_v2'")
  })

  it('取词把 QQ songmid 传给主进程，走官方接口', () => {
    expect(lyricsSrc).toContain('oiGetLyric(candidate.songId, candidate.mid)')
    expect(lyricsSrc).toContain("api.get(id, 'lrc', candidateMid || undefined)")
    // preload 是渲染层到主进程的桥：漏传第三个参数会让官方取词永远走不到
    expect(preloadSrc).toContain("get: (id, format, mid) =>")
    expect(preloadSrc).toContain("ipcRenderer.invoke('lyrics:get', id, format, mid)")
  })

  it('自动匹配按候选来源分派取词（网易/LRCLIB 不再误发 QQ 接口）', () => {
    expect(lyricsSrc).toContain('const { content, translation } = await getLyricContent(candidate)')
    expect(lyricsSrc).not.toContain('const { content, translation } = await oiGetLyric(candidate.songId, candidate.mid)')
  })

  it('主进程优先 QQ 官方搜索/取词，OIAPI 兜底并兼容 data.items', () => {
    expect(apiSrc).toContain("const QQ_SEARCH = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp'")
    expect(apiSrc).toContain("const QQ_LYRIC = 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg'")
    expect(apiSrc).toContain('json?.data?.items')
    expect(apiSrc).toContain("json.message.includes('[')")
  })

  it('网络超时从 9s 提升到 12s（OIAPI 实测约 9s）', () => {
    expect(apiSrc).toContain('setTimeout(() => ctrl.abort(), 12000)')
  })
})
