// @vitest-environment jsdom
/**
 * v1.4.20：内置 Wiki、Wiki 动作、MCP 工具 schema。
 */
import { describe, it, expect } from 'vitest'
import { WIKI_PAGES, listWikiPages, getWikiPage, searchWiki } from '../src/wiki'
import { ASSISTANT_ACTIONS, getAssistantAction } from '../src/services/assistantActions'
import { executeAssistantAction, type ExecuteContext } from '../src/services/assistantExecutor'
import { buildMcpToolSchemas } from '../src/hooks/useMcpBridge'

const ctx = { player: {}, playlists: [], currentTrack: null } as unknown as ExecuteContext

describe('内置 Wiki', () => {
  it('页面齐全、id 唯一、正文非空', () => {
    expect(WIKI_PAGES.length).toBeGreaterThanOrEqual(8)
    const ids = WIKI_PAGES.map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const p of WIKI_PAGES) {
      expect(p.title.length, p.id).toBeGreaterThan(0)
      expect(p.content.length, p.id).toBeGreaterThan(200)
      expect(p.content, p.id).toContain('## ')
    }
  })

  it('页面覆盖用户要求的按钮 / 菜单说明', () => {
    const all = WIKI_PAGES.map((p) => p.content).join('\n')
    expect(all).toContain('左侧栏')
    expect(all).toContain('播放条')
    expect(all).toContain('设置 →')
    expect(all).toContain('MCP 接入')
  })

  it('getWikiPage 大小写不敏感；listWikiPages 给目录', () => {
    expect(getWikiPage('MCP')?.id).toBe('mcp')
    expect(getWikiPage('no-such-page')).toBeUndefined()
    const list = listWikiPages()
    expect(list.map((p) => p.id)).toContain('start')
    expect(list[0].summary.length).toBeGreaterThan(0)
  })

  it('searchWiki 按关键词命中并给摘要', () => {
    const hits = searchWiki('MCP')
    expect(hits.some((h) => h.id === 'mcp')).toBe(true)
    expect(hits[0].excerpt.length).toBeGreaterThan(0)
    expect(searchWiki('绝对不存在的关键词xyzzy')).toEqual([])
    expect(searchWiki('')).toEqual([])
  })
})

describe('Wiki 动作（Agent 按需读取）', () => {
  it('注册表里有 3 个 wiki 动作且均为 safe', () => {
    for (const id of ['wiki.list', 'wiki.read', 'wiki.search']) {
      const a = getAssistantAction(id)
      expect(a, id).toBeTruthy()
      expect(a!.risk).toBe('safe')
      expect(a!.group).toBe('wiki')
    }
    expect(ASSISTANT_ACTIONS.filter((a) => a.group === 'wiki').length).toBe(3)
  })

  it('wiki.list 返回目录', async () => {
    const r = await executeAssistantAction('wiki.list', {}, ctx)
    expect(r.ok).toBe(true)
    expect(r.message).toContain('start')
    expect(r.message).toContain('mcp')
  })

  it('wiki.read 读取指定页；缺参数 / 不存在给出可读错误', async () => {
    const ok = await executeAssistantAction('wiki.read', { page: 'mcp' }, ctx)
    expect(ok.ok).toBe(true)
    expect(ok.message).toContain('MCP 接入')
    expect(ok.message).toContain('ELECTRON_RUN_AS_NODE')

    const missing = await executeAssistantAction('wiki.read', {}, ctx)
    expect(missing.ok).toBe(false)
    const notFound = await executeAssistantAction('wiki.read', { page: 'nope' }, ctx)
    expect(notFound.ok).toBe(false)
    expect(notFound.message).toContain('没有找到')
  })

  it('wiki.search 返回命中行；无结果也明确回话', async () => {
    const hit = await executeAssistantAction('wiki.search', { query: '桌面歌词' }, ctx)
    expect(hit.ok).toBe(true)
    expect(hit.message).toContain('player')
    const none = await executeAssistantAction('wiki.search', { query: 'zzz-not-exist' }, ctx)
    expect(none.ok).toBe(true)
    expect(none.message).toContain('没有在 Wiki 里找到')
  })
})

describe('MCP 工具 schema', () => {
  it('覆盖除高风险项外的全部 ASSISTANT_ACTIONS，名字与 id 一一对应', () => {
    const schemas = buildMcpToolSchemas()
    const visible = ASSISTANT_ACTIONS.filter((a) => a.id !== 'settings.set-downloadDir')
    expect(schemas.length).toBe(visible.length)
    expect(schemas.map((s) => s.name)).toEqual(visible.map((a) => a.id))
    expect(schemas.some((s) => s.name === 'settings.set-downloadDir')).toBe(false)
  })

  it('参数转 JSON Schema：必填、enum、布尔', () => {
    const schemas = buildMcpToolSchemas()
    const read = schemas.find((s) => s.name === 'wiki.read')!
    expect(read.inputSchema).toMatchObject({ type: 'object', required: ['page'] })
    const setRepeat = schemas.find((s) => s.name === 'playback.repeat')!
    const props = setRepeat.inputSchema.properties as Record<string, Record<string, unknown>>
    expect(props.mode.type).toBe('string')
    expect(Array.isArray(props.mode.enum)).toBe(true)
    const mute = schemas.find((s) => s.name === 'playback.volume')!
    const vprops = mute.inputSchema.properties as Record<string, Record<string, unknown>>
    expect(vprops.volume.type).toBe('number')
    const confirm = schemas.find((s) => s.name === 'playlist.delete')!
    expect(confirm.description).toContain('需确认')
  })
})
