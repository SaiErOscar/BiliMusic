// v1.4.17-pre3/pre4/pre5：Agent 能力边界、受限能力文档、图片输入判定、AI 对话日志
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  AGENT_MAX_ROUNDS,
  AGENT_DENIED_ACTION_IDS,
  buildAgentTools,
  buildAllAgentTools,
  getAgentTool,
  parseAgentDecision,
  runAgent,
  runGuideTool,
  renderAgentToolsForPrompt,
  buildAgentSystemPrompt,
  type AgentMessage,
} from '../src/services/aiAgent'
import {
  RESTRICTED_GUIDES,
  findRestrictedGuides,
  getRestrictedGuide,
  listRestrictedGuides,
  renderRestrictedGuidesForPrompt,
} from '../src/services/restrictedGuides'
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_COUNT,
  buildVisionContent,
  checkVisionCapability,
  validateImages,
  type ImageAttachment,
} from '../src/services/aiVision'
import {
  aiLogStats,
  clearAiLogs,
  isAiLogEnabled,
  logAiCall,
  readAiLogEntries,
  renderAiLogMarkdown,
  renderAllAiLogsMarkdown,
  setAiLogEnabled,
  listAiLogDays,
} from '../src/services/aiLog'
import { ASSISTANT_ACTIONS } from '../src/services/assistantActions'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

describe('Agent 能力范围：除安全受限外，全部能力都可用', () => {
  it('**关键**：动作表里的每个动作 Agent 都能调（无遗漏）', () => {
    const tools = buildAgentTools()
    const ids = new Set(tools.map((t) => t.id))
    const missing = ASSISTANT_ACTIONS.filter((a) => !ids.has(a.id)).map((a) => a.id)
    expect(missing).toEqual([])
  })

  it('工具数 = 动作数（当前未设排除项）', () => {
    expect(AGENT_DENIED_ACTION_IDS.length).toBe(0)
    expect(buildAgentTools().length).toBe(ASSISTANT_ACTIONS.length)
  })

  it('设置类与系统类动作也开放（不再按组收窄）', () => {
    const tools = buildAgentTools()
    const groups = new Set(tools.map((t) => getAgentTool(t.id) && ASSISTANT_ACTIONS.find((a) => a.id === t.id)?.group))
    expect(groups.has('settings')).toBe(true)
    expect(groups.has('system')).toBe(true)
  })

  it('**关键**：账号/备份/登录/更新这些敏感能力根本不在动作表里', () => {
    const ids = ASSISTANT_ACTIONS.map((a) => a.id).join(' ')
    for (const forbidden of ['backup', 'login', 'logout', 'webdav', 'account', 'update', 'ota']) {
      expect(ids.toLowerCase()).not.toContain(forbidden)
    }
  })

  it('内置两个查文档工具，且排在动作工具之前', () => {
    const all = buildAllAgentTools()
    expect(all[0].id).toBe('guide.search')
    expect(all[1].id).toBe('guide.get')
    expect(all.length).toBe(ASSISTANT_ACTIONS.length + 2)
  })
})

describe('Agent 多轮与工具输出', () => {
  it('拿到工具输出后继续下一轮，最后 done', async () => {
    const replies = [
      '{"tool":"playback.next","args":{}}',
      '{"tool":"playlist.list","args":{}}',
      '{"done":true,"reply":"已经跳到下一首，并查了歌单。"}',
    ]
    const seen: AgentMessage[][] = []
    const result = await runAgent({
      request: '下一首，然后看看我的歌单',
      chat: async (messages) => { seen.push([...messages]); return replies[Math.min(seen.length - 1, replies.length - 1)] },
      runTool: async (tool) => ({ ok: true, message: `${tool} 成功` }),
    })
    expect(result.ok).toBe(true)
    expect(result.reply).toContain('已经跳到下一首')
    expect(result.steps.map((s) => s.tool)).toEqual(['playback.next', 'playlist.list'])
    // 第二轮的消息里必须带着上一轮的工具输出——这是「多轮」的实质
    expect(seen[1].some((m) => typeof m.content === 'string' && m.content.includes('playback.next 成功'))).toBe(true)
  })

  it('工具失败不会终止任务，模型可以换条路', async () => {
    let round = 0
    const result = await runAgent({
      request: 'x',
      chat: async () => {
        round += 1
        if (round === 1) return '{"tool":"download.track","args":{"keyword":"a"}}'
        if (round === 2) return '{"tool":"search.video","args":{"query":"a"}}'
        return '{"done":true,"reply":"下载失败了，但我帮你找到了这首歌。"}'
      },
      runTool: async (tool) => (tool === 'download.track' ? { ok: false, message: '未找到' } : { ok: true, message: '找到了' }),
    })
    expect(result.ok).toBe(true)
    expect(result.steps[0].ok).toBe(false)
    expect(result.steps[1].ok).toBe(true)
  })

  it('**关键**：轮数到硬上限就停，并汇报已完成部分', async () => {
    const result = await runAgent({
      request: 'x',
      chat: async () => '{"tool":"playback.next","args":{}}',
      runTool: async () => ({ ok: true, message: 'ok' }),
    })
    expect(result.hitRoundLimit).toBe(true)
    expect(result.steps.length).toBe(AGENT_MAX_ROUNDS)
    expect(result.reply).toContain(`${AGENT_MAX_ROUNDS} 轮上限`)
  })

  it('传入超过上限的轮数会被夹到硬上限', async () => {
    const result = await runAgent({
      request: 'x',
      chat: async () => '{"tool":"playback.next","args":{}}',
      runTool: async () => ({ ok: true, message: 'ok' }),
      maxRounds: 99,
    })
    expect(result.steps.length).toBe(AGENT_MAX_ROUNDS)
  })

  it('连续两次格式不对就收尾，不白烧 token', async () => {
    let calls = 0
    const result = await runAgent({
      request: 'x',
      chat: async () => { calls += 1; return '我不知道该怎么回答' },
      runTool: async () => ({ ok: true, message: '' }),
    })
    expect(result.ok).toBe(false)
    expect(calls).toBe(2)
  })
})

describe('决策解析：容忍模型的常见不听话', () => {
  it('纯 JSON', () => {
    expect(parseAgentDecision('{"tool":"playback.play","args":{}}').kind).toBe('tool')
  })
  it('包了 markdown 代码块', () => {
    const d = parseAgentDecision('```json\n{"done":true,"reply":"好"}\n```')
    expect(d.kind).toBe('done')
  })
  it('JSON 前后有解释文字', () => {
    const d = parseAgentDecision('我来看看：{"tool":"search.video","args":{"query":"周杰伦"}} 就这样')
    expect(d.kind).toBe('tool')
    if (d.kind === 'tool') expect(d.args.query).toBe('周杰伦')
  })
  it('参数里的花括号不会截断 JSON', () => {
    const d = parseAgentDecision('{"tool":"x","args":{"q":"a{b}c"}}')
    expect(d.kind).toBe('tool')
    if (d.kind === 'tool') expect(d.args.q).toBe('a{b}c')
  })
  it('既无 tool 也无 done → invalid', () => {
    expect(parseAgentDecision('{"foo":1}').kind).toBe('invalid')
  })
})

describe('受限能力文档：Agent 能查、能教用户', () => {
  it('文档覆盖用户点名的全部受限能力', () => {
    const ids = RESTRICTED_GUIDES.map((g) => g.id)
    for (const need of ['account-login', 'backup-export', 'backup-import', 'webdav-bind', 'ai-config', 'update']) {
      expect(ids).toContain(need)
    }
  })

  it('每份文档都写全了入口、步骤、风险与原因（不留半截文档）', () => {
    for (const g of RESTRICTED_GUIDES) {
      expect(g.title.length, g.id).toBeGreaterThan(0)
      expect(g.whyRestricted.length, g.id).toBeGreaterThan(0)
      expect(g.entry.length, g.id).toBeGreaterThan(0)
      expect(g.steps.length, g.id).toBeGreaterThanOrEqual(2)
      expect(g.cautions.length, g.id).toBeGreaterThanOrEqual(1)
      expect(g.keywords.length, g.id).toBeGreaterThanOrEqual(2)
    }
  })

  it('按用户说法能定位到对应文档', () => {
    expect(findRestrictedGuides('我想换个账号')[0]?.id).toBe('account-login')
    expect(findRestrictedGuides('怎么导出备份')[0]?.id).toBe('backup-export')
    expect(findRestrictedGuides('webdav 怎么绑定')[0]?.id).toBe('webdav-bind')
  })

  it('guide.get 返回完整步骤', () => {
    const r = runGuideTool('guide.get', { id: 'backup-export' })
    expect(r?.ok).toBe(true)
    expect(r?.message).toContain('入口：')
    expect(r?.message).toContain('步骤：')
  })

  it('guide.search 找不到时列出可用文档，不瞎猜', () => {
    const r = runGuideTool('guide.search', { query: 'zzzzz' })
    expect(r?.ok).toBe(false)
    expect(r?.message).toContain('account-login')
  })

  it('guide.get 传错 id 时不编造', () => {
    const r = runGuideTool('guide.get', { id: 'nope' })
    expect(r?.ok).toBe(false)
  })

  it('提示词里告诉 Agent 受限能力可以查文档', () => {
    const prompt = renderAgentToolsForPrompt()
    expect(prompt).toContain('受限能力')
    expect(prompt).toContain('guide.get')
    expect(renderRestrictedGuidesForPrompt()).toContain('account-login')
  })

  it('系统提示词明确说不能碰账号与备份', () => {
    const p = buildAgentSystemPrompt()
    expect(p).toMatch(/不能.*账号|账号.*不能/)
    expect(p).toContain('备份')
  })

  it('列表接口只给 id 与标题，不塞全文', () => {
    const list = listRestrictedGuides()
    expect(Object.keys(list[0]).sort()).toEqual(['id', 'title'])
  })

  it('getRestrictedGuide 查不到返回 undefined', () => {
    expect(getRestrictedGuide('nope')).toBeUndefined()
  })
})

describe('图片输入：只在模型接受图片时允许', () => {
  it('支持视觉的模型放行', () => {
    for (const m of ['gpt-4o', 'gpt-4o-mini', 'claude-3-5-sonnet', 'gemini-1.5-pro', 'qwen-vl-max', 'glm-4v']) {
      expect(checkVisionCapability(m).supported, m).toBe(true)
    }
  })

  it('**关键**：不支持视觉的模型明确拒绝并给出理由', () => {
    for (const m of ['deepseek-chat', 'deepseek-reasoner', 'gpt-3.5-turbo', 'moonshot-v1-8k']) {
      const r = checkVisionCapability(m)
      expect(r.supported, m).toBe(false)
      expect(r.reason.length, m).toBeGreaterThan(0)
    }
  })

  it('不确定的模型名一律不放行（避免图片被静默忽略）', () => {
    const r = checkVisionCapability('some-unknown-model-x')
    expect(r.supported).toBe(false)
    expect(r.reason).toContain('无法确认')
  })

  it('没选模型时拒绝并提示去配置', () => {
    expect(checkVisionCapability('').supported).toBe(false)
  })

  it('WorkBuddy 来源一律不放行并说明原因', () => {
    const r = checkVisionCapability('anything', 'workbuddy')
    expect(r.supported).toBe(false)
    expect(r.reason).toContain('WorkBuddy')
  })

  it('图片数量与大小限制', () => {
    const mk = (size: number, name = 'a.png'): ImageAttachment => ({ dataUrl: 'data:image/png;base64,xx', name, size })
    expect(validateImages([mk(100)])).toEqual([])
    expect(validateImages([mk(MAX_IMAGE_BYTES + 1)])[0]).toContain('8MB')
    const many = Array.from({ length: MAX_IMAGE_COUNT + 1 }, (_, i) => mk(10, `${i}.png`))
    expect(validateImages(many)[0]).toContain('最多')
    expect(validateImages([{ dataUrl: 'data:text/plain,xx', name: 'x.txt', size: 1 }])[0]).toContain('不是有效的图片')
  })

  it('多模态内容按 OpenAI 兼容格式拼装', () => {
    const parts = buildVisionContent('这是什么', [{ dataUrl: 'data:image/png;base64,xx', name: 'a.png', size: 10 }]) as { type: string }[]
    expect(parts[0].type).toBe('text')
    expect(parts[1].type).toBe('image_url')
  })
})

describe('AI 对话日志', () => {
  beforeEach(() => {
    localStorage.clear()
    clearAiLogs()
    setAiLogEnabled(false)
  })

  it('**关键**：默认关闭，关闭时不写任何东西', () => {
    expect(isAiLogEnabled()).toBe(false)
    logAiCall({ channel: 'chat', title: 'x', input: 'a', output: 'b' })
    expect(aiLogStats().entries).toBe(0)
  })

  it('开启后能记录并按天归档', () => {
    setAiLogEnabled(true)
    logAiCall({ channel: 'chat', title: '意图解析', input: '来点歌', output: '{"intent":"recommend"}' })
    expect(aiLogStats().entries).toBe(1)
    const days = listAiLogDays()
    expect(days.length).toBe(1)
    expect(readAiLogEntries(days[0])[0].title).toBe('意图解析')
  })

  it('**关键**：Agent 的工具调用轨迹也进日志', () => {
    setAiLogEnabled(true)
    logAiCall({
      channel: 'agent',
      title: 'Agent 第 1 轮决策',
      input: '帮我找歌',
      output: '{"tool":"search.video"}',
      toolCalls: [{ name: 'search.video', args: '{"query":"周杰伦"}', result: '找到 3 首' }],
    })
    const md = renderAiLogMarkdown(listAiLogDays()[0])
    expect(md).toContain('Agent 模式')
    expect(md).toContain('search.video')
    expect(md).toContain('找到 3 首')
  })

  it('日志是 Markdown，含汇总与输入输出分块', () => {
    setAiLogEnabled(true)
    logAiCall({ channel: 'recommend', title: '推荐', input: '输入内容', output: '输出内容', ms: 123 })
    const md = renderAiLogMarkdown(listAiLogDays()[0])
    expect(md).toContain('# BiliMusic AI 对话日志')
    expect(md).toContain('## 汇总')
    expect(md).toContain('**输入**')
    expect(md).toContain('**输出**')
    expect(md).toContain('推荐')
  })

  it('失败也记录（用户开日志常是为查失败原因）', () => {
    setAiLogEnabled(true)
    logAiCall({ channel: 'chat', title: 'x', input: 'a', output: '', error: '401 未授权' })
    expect(renderAiLogMarkdown(listAiLogDays()[0])).toContain('401 未授权')
  })

  it('清空后归零，且不影响开关状态', () => {
    setAiLogEnabled(true)
    logAiCall({ channel: 'chat', title: 'x', input: 'a', output: 'b' })
    clearAiLogs()
    expect(aiLogStats().entries).toBe(0)
    expect(isAiLogEnabled()).toBe(true)
  })

  it('导出总 Markdown 含全部日期', () => {
    setAiLogEnabled(true)
    logAiCall({ channel: 'chat', title: 'x', input: 'a', output: 'b' })
    expect(renderAllAiLogsMarkdown()).toContain('BiliMusic AI 对话日志')
  })
})

describe('日志覆盖所有 AI 功能（不只是对话助手）', () => {
  const files = [
    ['src/services/aiChatAssistant.ts', 'chat'],
    ['src/services/aiRecommend.ts', 'recommend'],
    ['src/services/aiPlaylist.ts', 'playlist'],
    ['src/services/aiLyrics.ts', 'lyrics'],
    ['src/services/aiPortrait.ts', 'portrait'],
    ['src/services/aiTrackInsight.ts', 'insight'],
    ['src/services/titleClean.ts', 'title-clean'],
  ] as const

  it('**关键**：每个 AI 调用点都标注了 channel', () => {
    for (const [file, channel] of files) {
      const src = read(file)
      expect(src, file).toContain(`channel: '${channel}'`)
    }
  })

  it('aiChat 是唯一出口，日志挂在这里就能覆盖全部调用方', () => {
    const aiSrc = read('src/services/ai.ts')
    expect(aiSrc).toMatch(/function describeInput/)
    expect(aiSrc).toMatch(/logAiCall\(\{/)
    // 包装层必须同时记成功与失败
    expect(aiSrc).toMatch(/error: err instanceof Error/)
  })
})
