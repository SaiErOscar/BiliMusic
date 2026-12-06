/**
 * v1.4.17-pre3/pre4：AI 设置抽屉的「Agent」与「开发」两个分区。
 *
 * 单独成组件的原因：这两个分区要管二次确认的本地状态（useState），
 * 而 AiSettingsSheet 本体被测试以普通函数方式直接调用（不经 React 渲染器），
 * 任何 hook 都会抛 Invalid hook call。把状态留在子组件里，
 * 父组件继续做纯渲染，两边都不用为对方让步。
 *
 * 两个开关的共同口径：
 * - **默认关闭**，关闭时不产生任何额外请求或写盘
 * - **开启必须过一次显式确认**，确认文案由用户给定
 * - 关闭不需要确认（关闭永远比开启安全）
 */
import { useState } from 'react'
import { ActionButton } from '@/components/AppleMusicPage'
import { loadAppSettings, updateAppSettings } from '@/utils/storage'
import { AGENT_MAX_ROUNDS, buildAgentTools } from '@/services/aiAgent'
import {
  aiLogStats,
  clearAiLogs,
  isAiLogEnabled,
  renderAllAiLogsMarkdown,
  setAiLogEnabled,
} from '@/services/aiLog'
import { platform } from '@/platform'

/** 二次确认卡片：两个开关共用 */
function DangerConfirm({ title, body, confirmText, onConfirm, onCancel }: {
  title: string
  body: string
  confirmText: string
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <div className="ai-confirm" role="alertdialog" aria-modal="true">
      <div className="ai-confirm__title">{title}</div>
      <div className="ai-confirm__body">{body}</div>
      <div className="ai-confirm__actions">
        <button type="button" className="ai-confirm__btn" onClick={onCancel}>取消</button>
        <button type="button" className="ai-confirm__btn ai-confirm__btn--danger" onClick={onConfirm}>{confirmText}</button>
      </div>
    </div>
  )
}

/**
 * Agent 分区。
 *
 * 用户口径：「默认关闭，开启需用户二次确认『开启此功能会大幅增加token消耗，是否继续』。」
 * 那句提示是**原话**，不改写——它要让人一眼看懂代价。
 */
export function AgentSettingsSection() {
  const [confirming, setConfirming] = useState(false)
  const enabled = Boolean(loadAppSettings().aiAgentMode)
  const tools = buildAgentTools()

  return (
    <>
      <div className="ai-sheet__field">
        <span className="ai-sheet__label">Agent 模式</span>
        <div className="ai-sheet__row">
          <button
            type="button"
            className={'settings-toggle' + (enabled ? ' is-on' : '')}
            role="switch"
            aria-checked={enabled}
            aria-label="Agent 模式"
            onClick={() => {
              if (enabled) {
                // 关闭永远安全，不需要确认
                updateAppSettings({ aiAgentMode: false })
                return
              }
              setConfirming(true)
            }}
          >
            <span />
          </button>
          <span className="ai-sheet__hint">{enabled ? '已开启' : '已关闭'}</span>
        </div>
        <span className="ai-sheet__hint">
          开启后，AI 可以连续多轮自己决定调用工具，不再是一问一答。
          最多 {AGENT_MAX_ROUNDS} 轮，到上限即停。
        </span>
      </div>

      {confirming && (
        <DangerConfirm
          title="开启 Agent 模式"
          body={'开启此功能会大幅增加token消耗，是否继续'}
          confirmText="仍要开启"
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            updateAppSettings({ aiAgentMode: true })
            setConfirming(false)
          }}
        />
      )}

      <div className="ai-sheet__field">
        <span className="ai-sheet__label">Agent 可用工具（{tools.length} 个）</span>
        <span className="ai-sheet__hint">
          只有这些功能对 Agent 开放。涉及账号、备份、登录状态与本机文件的能力一律不在清单内。
        </span>
        <div className="ai-agent-tools">
          {tools.map((t) => (
            <span key={t.id} className={'ai-agent-tool' + (t.risk === 'confirm' ? ' risky' : '')}>
              {t.label}
            </span>
          ))}
        </div>
        <span className="ai-sheet__hint">
          标红的动作不可逆（如导出 MV 会起长任务），Agent 执行前会先向你说明。
        </span>
      </div>
    </>
  )
}

/**
 * 开发分区：AI 对话日志。
 *
 * 用户口径：「AI 板块增加『开发人员功能——记录 AI 对话日志』，开启需二次确认，
 * 以 Markdown 格式编写日志，记录所有 AI 功能的输入输出日志，包含 Agent 模式。」
 */
export function DevSettingsSection() {
  const [confirming, setConfirming] = useState(false)
  const [message, setMessage] = useState('')
  const enabled = isAiLogEnabled()
  const stats = aiLogStats()

  const exportLogs = async () => {
    const md = renderAllAiLogsMarkdown()
    const cap = platform.backup?.saveBackupFile
    if (!cap) {
      setMessage('当前平台不支持导出文件')
      return
    }
    // 借备份的「另存为」通道写 .md：它已经是通用的文本落盘能力
    try {
      const r = await (platform as unknown as { backup?: { saveBackupFile?: (c: string) => Promise<{ ok?: boolean; canceled?: boolean; path?: string; message?: string }> } }).backup?.saveBackupFile?.(md)
      if (r?.canceled) return
      if (!r?.ok) { setMessage(r?.message || '写入失败'); return }
      setMessage('已导出到：' + (r.path || '所选位置'))
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <>
      <div className="ai-sheet__field">
        <span className="ai-sheet__label">记录 AI 对话日志（开发人员功能）</span>
        <div className="ai-sheet__row">
          <button
            type="button"
            className={'settings-toggle' + (enabled ? ' is-on' : '')}
            role="switch"
            aria-checked={enabled}
            aria-label="记录 AI 对话日志"
            onClick={() => {
              if (enabled) {
                setAiLogEnabled(false)
                updateAppSettings({ aiLogEnabled: false })
                return
              }
              setConfirming(true)
            }}
          >
            <span />
          </button>
          <span className="ai-sheet__hint">{enabled ? '记录中' : '未记录'}</span>
        </div>
        <span className="ai-sheet__hint">
          以 Markdown 记录全部 AI 功能的输入与输出，包含 Agent 模式的工具调用轨迹。
          只存在本机，不会上传；关闭后已有的日志仍保留，可随时导出或清空。
        </span>
      </div>

      {confirming && (
        <DangerConfirm
          title="开启 AI 对话日志"
          body="日志会完整记录你的提问与模型的回答，其中可能包含听歌画像、歌词、搜索词等个人内容。这些内容只保存在本机，不会上传到任何地方。是否继续？"
          confirmText="仍要开启"
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setAiLogEnabled(true)
            updateAppSettings({ aiLogEnabled: true })
            setConfirming(false)
          }}
        />
      )}

      <div className="ai-sheet__field">
        <span className="ai-sheet__label">日志管理</span>
        <span className="ai-sheet__hint">
          已记录 {stats.days} 天、{stats.entries} 条。
        </span>
        <div className="ai-sheet__row" style={{ flexWrap: 'wrap' }}>
          <ActionButton onClick={() => { void exportLogs() }} disabled={stats.entries === 0}>
            导出为 Markdown
          </ActionButton>
          <ActionButton
            onClick={() => {
              clearAiLogs()
              setMessage('已清空全部日志')
            }}
            disabled={stats.entries === 0}
          >
            清空日志
          </ActionButton>
        </div>
        <span className="ai-sheet__hint">
          {message || '日志按天分文件，最多保留 30 天；单日超出上限时丢最早的记录。'}
        </span>
      </div>
    </>
  )
}

export default function AiAgentPanel({ tab }: { tab: 'agent' | 'dev' }) {
  return tab === 'agent' ? <AgentSettingsSection /> : <DevSettingsSection />
}
