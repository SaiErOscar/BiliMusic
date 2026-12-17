/**
 * v1.4.20：外部 Agent 接入的渲染层桥。
 *
 * - 挂载后把 ASSISTANT_ACTIONS 转成 MCP 工具 schema 发布给主进程；
 * - 订阅主进程转发的 mcp:invoke，用真实播放器上下文执行 assistantExecutor，再把结果回传；
 * - 同步 settings.mcpEnabled 到主进程（开启则启动本地服务，关闭则停掉）。
 *
 * 只读也走同一执行器：wiki.list / wiki.read / wiki.search 也在动作表里，
 * 所以外部 Agent 与内置 Agent 看到的是同一套能力、同一套安全分级。
 */
import { useEffect, useRef } from 'react'
import { usePlayer, usePlayerProgress } from '@/contexts/PlayerContext'
import { useAppSettings } from '@/hooks/useAppSettings'
import { buildExecuteContext } from '@/components/assistantActionFlow'
import { executeAssistantAction } from '@/services/assistantExecutor'
import { ASSISTANT_ACTIONS, type ActionParam } from '@/services/assistantActions'
import { loadPlaylists } from '@/utils/storage'
import { platform } from '@/platform'

function paramSchema(p: ActionParam): Record<string, unknown> {
  const base: Record<string, unknown> = { description: p.desc }
  if (p.type === 'number') base.type = 'number'
  else if (p.type === 'boolean') base.type = 'boolean'
  else if (p.type === 'enum' && p.options?.length) {
    base.type = 'string'
    base.enum = p.options.map((o) => o.value)
    base.description = `${p.desc}（可选：${p.options.map((o) => `${o.value}=${o.label}`).join('、')}）`
  } else base.type = 'string'
  return base
}

/** 不向外部 Agent 暴露的动作：下载目录可写到任意路径，风险超出「控制播放器」范围 */
export const MCP_HIDDEN_ACTIONS = new Set(['settings.set-downloadDir'])

export function buildMcpToolSchemas() {
  return ASSISTANT_ACTIONS.filter((a) => !MCP_HIDDEN_ACTIONS.has(a.id)).map((a) => ({
    name: a.id,
    description: `${a.label}${a.risk === 'confirm' ? '〔需确认：需用户在设置里允许外部 Agent 执行需确认操作〕' : ''}${a.aliases.length ? `。别名：${a.aliases.join('、')}` : ''}`,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(a.params.map((p) => [p.name, paramSchema(p)])),
      required: a.params.filter((p) => p.required).map((p) => p.name),
    },
  }))
}

export function useMcpBridge(): void {
  const player = usePlayer()
  const progress = usePlayerProgress()
  const { settings } = useAppSettings()
  const playerRef = useRef(player)
  const progressRef = useRef(progress)
  const allowConfirmRef = useRef(settings.mcpAllowConfirm)
  playerRef.current = player
  progressRef.current = progress
  allowConfirmRef.current = settings.mcpAllowConfirm

  useEffect(() => {
    const mcp = platform.mcp
    if (!mcp) return
    void mcp.publishTools(buildMcpToolSchemas())
    const off = mcp.onInvoke(async (req) => {
      try {
        const p = playerRef.current
        const track = p.currentTrack
        const ctx = buildExecuteContext(
          p,
          progressRef.current,
          loadPlaylists().map((x) => ({ id: x.id, name: x.name })),
          track ? { title: track.title, artist: track.artist, bvid: track.bvid } : null,
        )
        const result = await executeAssistantAction(req.tool, req.args || {}, ctx, { confirmed: allowConfirmRef.current })
        mcp.respond({ id: req.id, ...result })
      } catch (err) {
        mcp.respond({
          id: req.id,
          ok: false,
          message: '执行失败：' + (err instanceof Error ? err.message : String(err)),
          error: 'invoke-exception',
        })
      }
    })
    return () => { off() }
  }, [])

  useEffect(() => {
    const mcp = platform.mcp
    if (!mcp) return
    void mcp.configure(settings.mcpEnabled)
  }, [settings.mcpEnabled])
}

/** 挂在 Provider 内的空组件：只管桥接，不渲染任何 DOM */
export function McpBridge() {
  useMcpBridge()
  return null
}
