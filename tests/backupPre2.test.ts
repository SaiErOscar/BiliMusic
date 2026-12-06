// v1.4.17-pre2 备份导出精细化 + pre3 歌单文件兼容导入 + pre4 WebDAV 就地绑定
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectBackup,
  buildBackupFile,
  decryptBackup,
  applyBackup,
  describeBackupContents,
  normalizeBackupSelection,
  selectionHasSecrets,
  DEFAULT_BACKUP_SELECTION,
  SHAREABLE_BACKUP_SELECTION,
  type BackupPayload,
} from '../src/utils/backup'
import { parseM3u, buildImportedPlaylist } from '../src/services/m3u'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const modal = read('src/components/BackupModal.tsx')
const backupSrc = read('src/utils/backup.ts')

function samplePayload(): BackupPayload {
  return {
    app: 'biliMusic', type: 'backup', formatVersion: 1, exportedAt: '2026-09-28T10:00:00.000Z',
    account: { dedeUserId: '12345', sessdata: 'sd', biliJct: 'jct', username: '小明', avatar: '' },
    playlists: [], playlistTombstones: [],
    favorites: [{ id: 'a', title: '歌A', artist: 'x', coverUrl: '', duration: 1, videoUrl: '', bvid: '', playCount: 0, isLiked: true, likedAt: '2026-01-01T00:00:00.000Z' }],
    favoriteTombstones: [], recent: [], downloads: [], lyricOffsets: { a: 100 },
    settings: { downloadDir: '/tmp/x' } as BackupPayload['settings'], theme: 'dark' as const,
  }
}

describe('导出选择：默认全选，行为与 v1.4.16 一致', () => {
  it('不传选择时等价于全选', () => {
    expect(normalizeBackupSelection(undefined)).toEqual(DEFAULT_BACKUP_SELECTION)
    expect(Object.values(DEFAULT_BACKUP_SELECTION).every(Boolean)).toBe(true)
  })

  it('缺项按「开」补齐，避免老调用方传不完整对象时静默丢数据', () => {
    const sel = normalizeBackupSelection({ account: false })
    expect(sel.account).toBe(false)
    expect(sel.playlists).toBe(true)
    expect(sel.settings).toBe(true)
  })
})

describe('导出选择：不带账号', () => {
  beforeEach(() => localStorage.clear())

  it('关掉账号后负载里没有凭证', async () => {
    const p = await collectBackup({ account: false })
    expect(p.account).toBeNull()
    expect(p.type).toBe('backup')
  })

  it('关掉 AI 相关项后密钥与画像都不进负载', async () => {
    const p = await collectBackup({ aiConfig: false, aiProfile: false, workbuddyCredential: false })
    expect(p.aiConfig).toBeNull()
    expect(p.workbuddyCredential).toBeNull()
    expect(p.userProfileText).toBe('')
    expect(p.playStats).toBeUndefined()
    expect(p.aiLearned).toBeNull()
  })

  it('关掉本地音乐后不带本地索引与目录', async () => {
    const p = await collectBackup({ localMusic: false })
    expect(p.localTracks).toEqual([])
    expect(p.localDirs).toEqual([])
  })

  it('只带可分享项时，备份里查不到任何敏感字段', async () => {
    const p = await collectBackup(SHAREABLE_BACKUP_SELECTION)
    const contents = describeBackupContents(p)
    expect(contents).not.toContain('B 站账号')
    expect(contents).not.toContain('AI 配置')
    expect(contents).not.toContain('WorkBuddy 凭证')
    expect(selectionHasSecrets(SHAREABLE_BACKUP_SELECTION)).toBe(false)
  })

  it('全选时识别得出敏感项', () => {
    expect(selectionHasSecrets(DEFAULT_BACKUP_SELECTION)).toBe(true)
  })
})

describe('导出选择：加解密往返与恢复语义', () => {
  beforeEach(() => localStorage.clear())

  it('不带账号的备份解密后依然没有账号', async () => {
    const p = await collectBackup({ account: false })
    const file = await buildBackupFile(p, 'pw')
    const back = await decryptBackup(file, 'pw')
    expect(back.account).toBeNull()
  })

  it('**关键**：部分备份导入不会清空本机未包含的数据', () => {
    localStorage.setItem('bilimusic_favorites', JSON.stringify([
      { id: 'local-only', title: '本机独有', artist: '', coverUrl: '', duration: 1, videoUrl: '', bvid: '', playCount: 0, isLiked: true, likedAt: '2026-01-03T00:00:00.000Z' },
    ]))
    // 模拟一份「只带歌单、不带我喜欢」的备份
    const partial = samplePayload()
    partial.favorites = []
    partial.favoriteTombstones = []
    applyBackup(partial)
    const favs = JSON.parse(localStorage.getItem('bilimusic_favorites') || '[]')
    expect(favs.map((f: { id: string }) => f.id)).toContain('local-only')
  })

  it('设置被关掉时导出的是默认值而非本机真实设置', async () => {
    localStorage.setItem('bilimusic_settings', JSON.stringify({ downloadDir: '/secret/path' }))
    const p = await collectBackup({ settings: false })
    expect(p.settings.downloadDir).not.toBe('/secret/path')
    expect(p.theme).toBe('system')
  })
})

describe('describeBackupContents：按实际负载判断含什么', () => {
  it('全量负载列出账号、我喜欢、歌词偏移', () => {
    const c = describeBackupContents(samplePayload())
    expect(c).toContain('B 站账号')
    expect(c.some((x) => x.startsWith('我喜欢'))).toBe(true)
    expect(c).toContain('歌词偏移')
  })

  it('空负载不谎报内容', () => {
    const empty = { ...samplePayload(), account: null, favorites: [], lyricOffsets: {} }
    expect(describeBackupContents(empty)).toEqual([])
  })
})

describe('歌单导出文件（M3U）兼容导入', () => {
  it('能解析标准 M3U 并建成歌单骨架', () => {
    const m3u = [
      '#EXTM3U',
      '#PLAYLIST:我的跑步歌单',
      '#EXTINF:213,歌手A - 歌名A',
      'https://www.bilibili.com/video/BV1xx411c7mD',
      '#EXTINF:180,歌手B - 歌名B',
      'https://www.bilibili.com/video/BV1yy411c7mE',
    ].join('\n')
    const parsed = parseM3u(m3u)
    const built = buildImportedPlaylist(parsed, 'fallback.m3u')
    expect(built.name).toBe('我的跑步歌单')
    expect(built.tracks.length).toBe(2)
    expect(built.tracks[0].bvid).toBe('BV1xx411c7mD')
  })

  it('文件名兜底命名（去扩展名）', () => {
    const parsed = parseM3u('#EXTM3U\nhttps://www.bilibili.com/video/BV1xx411c7mD')
    expect(buildImportedPlaylist(parsed, 'C:/x/收藏的歌.m3u').name).toBe('收藏的歌')
  })

  it('空文件不产出曲目（导入侧据此报错而非建空歌单）', () => {
    const built = buildImportedPlaylist(parseM3u('#EXTM3U'), 'x.m3u')
    expect(built.tracks.length).toBe(0)
  })
})

describe('**关键**：原歌单备份格式与路径一处未改', () => {
  it('.bmback 魔数与信封结构保持不变', async () => {
    const file = await buildBackupFile(samplePayload(), 'pw')
    expect(file.startsWith('BiliMusic-Backup/v1\n')).toBe(true)
    const back = await decryptBackup(file, 'pw')
    expect(back.type).toBe('backup')
  })

  it('M3U 导入走独立入口，不经过备份解密/账号比对', () => {
    // 备份导入的入口仍是 startImport；M3U 有自己的一条 importM3u
    expect(modal).toMatch(/const importM3u = useCallback/)
    expect(modal).toMatch(/const startImport = useCallback/)
    // M3U 分支里不得出现口令与账号比对
    const body = modal.slice(modal.indexOf('const importM3u = useCallback'), modal.indexOf('const cancel = ()'))
    expect(body).not.toMatch(/decryptBackup/)
    expect(body).not.toMatch(/restoreBackupAccount/)
  })
})

describe('WebDAV 就地绑定（pre4）', () => {
  it('未绑定时不再隐藏 WebDAV 入口，而是给出绑定路径', () => {
    expect(modal).toMatch(/同步至 WebDAV\{davConfiguredNow \? '' : '（未绑定）'\}/)
    expect(modal).toMatch(/绑定 WebDAV/)
  })

  it('选 WebDAV 但未绑定 → 先进绑定面板', () => {
    const body = modal.slice(modal.indexOf('const startExport'), modal.indexOf('const toPassword'))
    expect(body).toMatch(/if \(target === 'webdav' && !davConfiguredNow\)/)
    expect(body).toMatch(/setPhase\(\{ name: 'webdav' \}\)/)
  })

  it('**关键**：先保存再测试（否则测的是旧配置）', () => {
    const body = modal.slice(modal.indexOf('const saveDav'), modal.indexOf('// ===== 导出 ====='))
    const saveIdx = body.indexOf('configureWebdav')
    const testIdx = body.indexOf('testWebdav')
    expect(saveIdx).toBeGreaterThan(-1)
    expect(testIdx).toBeGreaterThan(saveIdx)
  })

  it('绑定成功后回到导出选择，不用再点一次', () => {
    expect(modal).toMatch(/if \(exportTarget === 'webdav'\) \{\s*\n\s*setPhase\(\{ name: 'export', step: 'select' \}\)/)
  })

  it('备份层本身仍是无状态的哑传输，未掺入选择逻辑', () => {
    expect(backupSrc).not.toMatch(/webdavPut/)
  })
})
