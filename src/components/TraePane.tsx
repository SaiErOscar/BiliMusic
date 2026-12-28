/**
 * Trae 中国版分页面板。
 *
 * 只接入中国版个人账号：凭据来自本机 Trae CN 客户端 storage.json 或 ~/.trae-cn/trae-jwt-token，
 * 由主进程 electron/trae.ts 读取；与 WorkBuddy 不同，**没有网页登录流程**
 * （不暴露 startLogin / pollLogin），所以这里只有「选用本机/已保存账号」。
 */
import { useCallback, useEffect, useState } from 'react'
import { ActionButton } from '@/components/AppleMusicPage'
import { platform } from '@/platform'
import { labelFromUrl, rememberApi } from '@/services/aiApiMemory'
import type { AiSettings } from '@/types'
import type { TraeAccount, TraeCredential } from '@/types/electron'

interface Props {
  /** 已保存的模型 id，用于回显 */
  initialModel?: string
  /** 选定模型后回填给设置页 */
  onPick: (cred: TraeCredential, model: string) => void
}

const SOURCE_LABEL: Record<TraeCredential['source'], string> = {
  desktop: '本机客户端',
  cli: 'CLI 登录',
  saved: '已保存',
}

function credName(c: { accountName?: string; userId?: string }): string {
  return c.accountName || c.userId || '未命名'
}

/**
 * 选定 Trae 模型时生成配置补丁（导出给 Settings.tsx，让设置页只做最小分发）。
 * 与 WorkBuddy 的 onPick 分支同口径：切来源前先把当前直连配置记进 savedApis（不清除原 API）。
 */
export function traePickPatch(config: AiSettings, model: string): Partial<AiSettings> {
  const patch: Partial<AiSettings> = { source: 'trae', traeModel: model }
  if (config.baseUrl && config.source !== 'trae') {
    patch.savedApis = rememberApi(config.savedApis || [], {
      label: labelFromUrl(config.baseUrl),
      baseUrl: config.baseUrl,
      model: config.model,
      apiKey: config.apiKey,
    })
  }
  return patch
}

export default function TraePane({ initialModel, onPick }: Props) {
  const [local, setLocal] = useState<TraeCredential[]>([])
  const [saved, setSaved] = useState<TraeCredential | null>(null)
  const [accounts, setAccounts] = useState<TraeAccount[]>([])
  const [models, setModels] = useState<{ id: string; name: string }[]>([])
  const [model, setModel] = useState('')
  const [current, setCurrent] = useState<TraeCredential | null>(null)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [credits, setCredits] = useState<{ remaining: number; used: number } | null>(null)

  const cap = platform.trae

  const loadModels = useCallback(async (cred: TraeCredential) => {
    if (!cap) return
    setBusy(true)
    setMsg('读取模型列表…')
    try {
      const list = await cap.models('cn', cred.accessToken)
      setModels(list)
      const prefer = initialModel && list.some((m) => m.id === initialModel) ? initialModel : (list[0]?.id || '')
      setModel(prefer)
      setMsg(list.length ? '共 ' + list.length + ' 个可用模型' : '该账号没有可用模型')
    } catch (e) {
      setModels([])
      setModel('')
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [cap, initialModel])

  /** 积分查询失败静默：拿不到就不显示积分行，不影响选模型与对话 */
  const refreshCredits = useCallback(async (cred: TraeCredential) => {
    if (!cap?.credits) return
    try {
      const r = await cap.credits(cred)
      setCredits(r)
    } catch {
      setCredits(null)
    }
  }, [cap])

  /* 打开分页时恢复本机登录态与已保存凭据；有可用的就直接读模型 */
  useEffect(() => {
    if (!cap) return
    let cancelled = false
    void (async () => {
      try {
        const [l, s, acc] = await Promise.all([
          cap.localCredentials(),
          cap.savedCredential(),
          cap.accounts ? cap.accounts() : Promise.resolve([]),
        ])
        if (cancelled) return
        setLocal(l || [])
        setSaved(s || null)
        setAccounts(acc || [])
        const next = s || (l && l[0]) || null
        if (next) {
          setCurrent(next)
          await loadModels(next)
          if (!cancelled) void refreshCredits(next)
        }
      } catch (e) {
        if (!cancelled) setMsg(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => { cancelled = true }
  }, [cap, loadModels, refreshCredits])

  /** 选账号：先保存凭据（chat 走 savedCredential），再拉模型列表 */
  const applyCredential = async (cred: TraeCredential) => {
    if (!cap) return
    setCurrent(cred)
    setCredits(null)
    setBusy(true)
    try {
      const r = await cap.saveCredential(cred)
      if (r && r.ok === false) setMsg(r.message || '保存 Trae 凭据失败')
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
    await loadModels(cred)
    void refreshCredits(cred)
  }

  const pickAccount = (a: TraeAccount) => {
    const same = (c: TraeCredential | null | undefined): c is TraeCredential =>
      !!c && (a.userId ? c.userId === a.userId : credName(c) === a.accountName)
    const found = local.find(same) || (same(saved) ? saved : null)
    if (found) void applyCredential(found)
    else setMsg('该账号不在当前可用凭据里，请先在 Trae 中国版客户端登录')
  }

  /** 点「使用此模型」：确保当前账号已保存 → 回填来源与模型 */
  const confirmModel = async () => {
    if (!cap || !current || !model) return
    setBusy(true)
    try {
      const r = await cap.saveCredential(current)
      if (r && r.ok === false) {
        setMsg(r.message || '保存 Trae 凭据失败，暂时无法使用')
        return
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
      return
    } finally {
      setBusy(false)
    }
    onPick(current, model)
    setMsg('已选择模型：' + model)
  }

  if (!cap) {
    return (
      <div className="ai-sheet__field">
        <span className="ai-sheet__label">Trae 中国版</span>
        <span className="ai-sheet__hint">
          当前环境不支持 Trae 中国版（需要桌面端主进程；若刚升级，请完全退出并重新打开应用）。
        </span>
      </div>
    )
  }

  return (
    <>
      <div className="ai-sheet__field">
        <span className="ai-sheet__hint">
          Trae 中国版（仅个人账号）。凭据取自本机 Trae CN 客户端或 ~/.trae-cn，不支持网页登录。
        </span>
      </div>

      <div className="ai-sheet__field">
        <span className="ai-sheet__label">本机凭据</span>
        <div className="ai-sheet__row" style={{ flexWrap: 'wrap' }}>
          {local.length === 0 && (
            <span className="ai-sheet__hint">未检测到本机 Trae 中国版登录，请先在 Trae 中国版客户端登录</span>
          )}
          {local.map((c, i) => (
            <ActionButton key={c.source + ':' + c.userId + ':' + i} onClick={() => void applyCredential(c)}>
              {credName(c)}
            </ActionButton>
          ))}
        </div>
        <span className="ai-sheet__hint">
          {current ? '当前：' + credName(current) + '（' + SOURCE_LABEL[current.source] + '）' : '未选择账号'}
        </span>
      </div>

      {saved && local.length === 0 && (
        <div className="ai-sheet__field">
          <span className="ai-sheet__label">已保存凭据</span>
          <div className="ai-sheet__row">
            <ActionButton onClick={() => void applyCredential(saved)}>{credName(saved)}</ActionButton>
            <span className="ai-sheet__hint">本机未检测到新登录，继续使用上次保存的 Trae 凭据</span>
          </div>
        </div>
      )}

      <div className="ai-sheet__field">
        <span className="ai-sheet__label">账号池（{accounts.length}）</span>
        {accounts.length === 0 ? (
          <span className="ai-sheet__hint">暂无可用的 Trae 中国版账号</span>
        ) : (
          <div className="ai-sheet__saved">
            {accounts.map((a) => (
              <div key={a.id} className="trae-account">
                <strong>{a.accountName || a.userId || '未命名'}</strong>
                <em>{SOURCE_LABEL[a.source]}</em>
                <em>{a.expiresAtMs > 0 ? '至 ' + new Date(a.expiresAtMs).toLocaleDateString() : '有效期未知'}</em>
                {a.active && <em>当前</em>}
                <span style={{ flex: 1 }} />
                <ActionButton onClick={() => pickAccount(a)}>使用</ActionButton>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="ai-sheet__field">
        <span className="ai-sheet__label">模型</span>
        <div className="ai-sheet__row">
          <select className="settings-select" value={model} onChange={(e) => setModel(e.target.value)}>
            {models.length === 0 && <option value="">（先选择账号读取模型）</option>}
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.name}</option>
            ))}
          </select>
          <ActionButton onClick={() => void confirmModel()} disabled={!current || !model || busy}>
            使用此模型
          </ActionButton>
        </div>
      </div>

      <div className="ai-sheet__field">
        <span className="ai-sheet__label">积分</span>
        <div className="ai-sheet__row">
          <span className="ai-sheet__hint">
            {credits ? '剩余 ' + credits.remaining + ' · 已用 ' + credits.used : '积分信息暂不可用（不影响对话）'}
          </span>
        </div>
      </div>

      {msg && <span className="ai-sheet__hint">{msg}</span>}
    </>
  )
}
