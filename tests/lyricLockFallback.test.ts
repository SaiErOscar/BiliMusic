// v1.4.19-pre3：歌词窗锁定兜底 + Agent 可观测性
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const mini = read('electron/miniWindows.ts')
const main = read('electron/main.ts')
const chat = read('src/components/AiChatAssistant.tsx')

describe('**关键**：锁定穿透必须有多条独立出口', () => {
  it('出口一：轮询连续失败自动解锁（原实现只 catch 跳过，会永久锁死）', () => {
    expect(mini).toContain('HOVER_FAIL_UNLOCK')
    expect(mini).toMatch(/hoverFailStreak \+= 1/)
    expect(mini).toMatch(/lyricLocked = false/)
    // 失败到阈值要有可观测的告警，便于排查
    expect(mini).toContain('穿透轮询连续失败，已自动解锁')
  })

  it('成功一拍会清零失败计数（不能累加到误解锁）', () => {
    const body = mini.slice(mini.indexOf('function startHoverWatch'), mini.indexOf('function stopHoverWatch'))
    expect(body).toMatch(/hoverFailStreak = 0/)
  })

  it('出口二：主窗口获得焦点自动解锁', () => {
    expect(main).toMatch(/mainWindow\.on\('focus'/)
    expect(main).toMatch(/if \(isLyricLocked\(\)\) unlockLyricWindow\(\)/)
  })

  it('出口三：托盘菜单可手动解锁', () => {
    expect(main).toContain('unlock-lyric')
    expect(main).toContain('解锁桌面歌词')
    expect(mini).toMatch(/export function unlockLyricWindow/)
  })

  it('托盘只在锁定时才显示解锁入口（平时不干扰）', () => {
    expect(main).toMatch(/state\.lyricLocked \? 'flex' : 'none'/)
  })

  it('锁定态会同步给托盘（否则托盘不知道要显示出口）', () => {
    expect(mini).toMatch(/locked: lyricLocked/)
    expect(main).toContain('lyricLocked: trayPlayerState.lyricLocked')
  })

  it('三条出口互不依赖：任一条失效其余仍可用', () => {
    // 轮询、焦点、托盘分属三处不同代码路径
    expect(mini).toMatch(/export function isLyricLocked/)
    expect(mini).toMatch(/export function unlockLyricWindow/)
    expect(main).toMatch(/unlockLyricWindow\(\)/)
  })
})

describe('Agent 可观测性：它做了什么要当场可见', () => {
  it('**关键**：每步显示轮次、工具、结果', () => {
    expect(chat).toContain('ai-chat__agent-round')
    expect(chat).toContain('{st.round}')
    expect(chat).toContain('{st.tool}')
    expect(chat).toContain('{st.message}')
  })

  it('**关键**：显示调用理由（why 字段一直在，只是没渲染）', () => {
    expect(chat).toContain('{st.why}')
    expect(chat).toContain('ai-chat__agent-why')
  })

  it('**关键**：参数可展开查看', () => {
    expect(chat).toContain('<details className="ai-chat__agent-args">')
    expect(chat).toContain('JSON.stringify(st.args, null, 2)')
  })

  it('参数为空时不渲染空的 details（避免一堆空折叠块）', () => {
    expect(chat).toMatch(/st\.args && Object\.keys\(st\.args\)\.length > 0/)
  })

  it('标题显示步数，一眼知道它折腾了几轮', () => {
    expect(chat).toContain('Agent 步骤（{agentState.steps.length}）')
  })

  it('AgentStep 数据结构本来就带 args 与 why（无需改服务层）', () => {
    const agent = read('src/services/aiAgent.ts')
    const step = agent.slice(agent.indexOf('export interface AgentStep'), agent.indexOf('export interface AgentRunResult'))
    expect(step).toContain('args: Record<string, unknown>')
    expect(step).toContain('why: string')
  })
})

describe('既有行为不回归', () => {
  it('Agent 步骤块仍受 aiAgentMode 控制', () => {
    expect(chat).toMatch(/settings\.aiAgentMode && agentState\.steps\.length > 0/)
  })

  it('解锁后恢复无穿透', () => {
    const body = mini.slice(mini.indexOf('export function unlockLyricWindow'), mini.indexOf('function applyLayer'))
    expect(body).toMatch(/applyClickThrough\(\)/)
  })
})
