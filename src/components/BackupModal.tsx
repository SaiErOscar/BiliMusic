import { useState, useCallback, useEffect } from 'react'
import { X, Download, Upload, Cloud, CloudDownload, ShieldCheck, Loader2, AlertTriangle, FileAudio, Settings2, Link2, Check } from 'lucide-react'
import {
  collectBackup,
  buildBackupFile,
  readBackupMeta,
  decryptBackup,
  applyBackup,
  restoreBackupAccount,
  describeBackupContents,
  extractBackupAccount,
  normalizeBackupSelection,
  selectionHasSecrets,
  DEFAULT_BACKUP_SELECTION,
  SHAREABLE_BACKUP_SELECTION,
  type BackupPayload,
  type BackupMeta,
  type ApplyResult,
  type BackupSelection,
} from '@/utils/backup'
import { parseM3u, buildImportedPlaylist } from '@/services/m3u'
import { createPlaylist, updatePlaylist, loadPlaylists } from '@/utils/storage'
import { useAuth } from '@/contexts/AuthContext'
import { platform } from '@/platform'

const BACKUP_FILE = 'biliMusic-backup.bmback'

interface BackupModalProps {
  onClose: () => void
  webdavConfigured: boolean
}

type Phase =
  | { name: 'menu' }
  | { name: 'export'; step: 'select' | 'privacy' | 'password' | 'busy' }
  | { name: 'import'; step: 'pick' | 'password' | 'account' | 'busy' }
  | { name: 'webdav' }
  | { name: 'm3u'; step: 'picked' | 'busy' }
  | { name: 'result' }

/** v1.5.3：账号三态（不再把「有账号但缺 UID」误判成不含账号或账号一致） */
type BackupAccountState = 'none' | 'uid-unknown' | 'same' | 'different'

interface AccountChoice {
  state: BackupAccountState
  currentName: string
  currentUid: string
  backupName: string
  backupUid: string
}

/** 导出选择项：键即 BackupSelection 的字段，分组只为排版 */
const SELECTION_GROUPS: { title: string; hint?: string; items: { key: keyof BackupSelection; label: string; desc: string; secret?: boolean }[] }[] = [
  {
    title: '库内容',
    items: [
      { key: 'playlists', label: '歌单', desc: '歌单列表与其中的曲目' },
      { key: 'favorites', label: '我喜欢', desc: '收藏的曲目' },
      { key: 'recent', label: '最近播放', desc: '最近听过的曲目' },
      { key: 'downloads', label: '下载记录', desc: '下载过的曲目与状态' },
      { key: 'localMusic', label: '本地曲库索引', desc: '已导入的目录与曲目条目（不含音频文件本身）' },
    ],
  },
  {
    title: '偏好',
    items: [
      { key: 'settings', label: '设置与主题', desc: '播放、外观、歌词等全部设置项' },
      { key: 'lyricOffsets', label: '歌词偏移', desc: '每首歌手动调整过的歌词时间轴' },
    ],
  },
  {
    title: '账号与 AI',
    hint: '这几项含凭据，关闭后备份可以放心分享给别人',
    items: [
      { key: 'account', label: 'B 站登录凭证', desc: 'Cookie，换机后可免登录', secret: true },
      { key: 'aiConfig', label: 'AI 配置', desc: '服务商地址、模型与 API 密钥', secret: true },
      { key: 'workbuddyCredential', label: 'WorkBuddy 凭证', desc: 'WorkBuddy 账号的登录令牌', secret: true },
      { key: 'traeCredential', label: 'Trae 中国版凭证', desc: 'Trae 中国版账号的登录令牌', secret: true },
      { key: 'aiProfile', label: 'AI 画像与统计', desc: '用户画像正文、播放统计、学习信号', secret: true },
    ],
  },
]

function DeleteSourceOption({ pending, checked, onChange }: {
  pending: { kind: 'file'; path: string } | { kind: 'webdav' } | null
  checked: boolean
  onChange: (v: boolean) => void
}) {
  if (!pending) return null
  const label = pending.kind === 'webdav' ? '删除 WebDAV 上的备份文件' : '删除该本地备份文件'
  return (
    <label className="bm-check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}（推荐，导入成功后自动删除，避免隐私泄露）</span>
    </label>
  )
}

export default function BackupModal({ onClose, webdavConfigured }: BackupModalProps) {
  const { checkLogin, username: curName } = useAuth()
  const [phase, setPhase] = useState<Phase>({ name: 'menu' })
  const [password, setPassword] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [meta, setMeta] = useState<BackupMeta | null>(null)
  const [pendingPayload, setPendingPayload] = useState<BackupPayload | null>(null)
  const [pendingText, setPendingText] = useState<string>('')
  const [account, setAccount] = useState<AccountChoice | null>(null)
  const [result, setResult] = useState<{ ok: boolean; message: string; detail?: ApplyResult; notes?: string[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [exportTarget, setExportTarget] = useState<'file' | 'webdav'>('file')
  const [deleteSource, setDeleteSource] = useState(true)
  const [pendingSource, setPendingSource] = useState<{ kind: 'file'; path: string } | { kind: 'webdav' } | null>(null)
  /** v1.4.17-pre2：导出时带什么、不带什么 */
  const [selection, setSelection] = useState<BackupSelection>({ ...DEFAULT_BACKUP_SELECTION })
  /** v1.4.17-pre2：本会话内是否已确认过 WebDAV 可用（用于就地绑定后立即放行按钮） */
  const [davReady, setDavReady] = useState(webdavConfigured)
  /** v1.4.17-pre2：导入时识别出的内容清单（旧备份没有选择记录，只能看负载） */
  const [importContents, setImportContents] = useState<string[]>([])
  /** v1.4.17-pre4：备份处的 WebDAV 就地绑定 */
  const [davUrl, setDavUrl] = useState('')
  const [davUser, setDavUser] = useState('')
  const [davPass, setDavPass] = useState('')
  const [davHasSaved, setDavHasSaved] = useState(false)
  const [davBusy, setDavBusy] = useState(false)
  const [davMessage, setDavMessage] = useState('')
  const [davMessageOk, setDavMessageOk] = useState(false)

  // 打开绑定面板时把已保存的地址与账号带出来（密码不回传，故只提示「已保存」）
  useEffect(() => {
    if (phase.name !== 'webdav') return
    let cancelled = false
    void (async () => {
      try {
        const cfg = await platform.webdavConfig?.getWebdavConfig?.()
        if (cancelled || !cfg) return
        setDavUrl(cfg.url || '')
        setDavUser(cfg.username || '')
        setDavHasSaved(Boolean(cfg.configured))
      } catch { /* 读不到就当未配置 */ }
    })()
    return () => { cancelled = true }
  }, [phase.name])

  /**
   * 保存（可选顺带测试）。
   *
   * 先落盘再测试：WebDAV 的测试走主进程持有的配置，不先保存就测的是旧配置，
   * 用户会看到「测试成功」却仍然同步不了。
   */
  const saveDav = useCallback(async (andTest: boolean) => {
    if (!davUrl.trim() || !davUser.trim()) { setDavMessage('请填写地址与账号'); setDavMessageOk(false); return }
    setDavBusy(true); setDavMessage('')
    try {
      const r = await platform.webdavConfig?.configureWebdav?.({
        url: davUrl.trim(), username: davUser.trim(), password: davPass,
      })
      if (!r?.ok) throw new Error('保存失败')
      setDavHasSaved(true)
      // 与设置页同口径：通知 useAutoSync 启用
      window.dispatchEvent(new CustomEvent('bilimusic:webdav-configured'))
      if (!andTest) {
        setDavMessageOk(true); setDavMessage('配置已保存')
        setDavReady(true)
        return
      }
      const t = await platform.webdavConfig?.testWebdav?.()
      if (t?.ok) {
        setDavMessageOk(true); setDavMessage(t.message || '连接成功')
        setDavReady(true)
        // 绑定成功且用户本来就是想同步 WebDAV：直接带他回到导出选择，少点一次
        if (exportTarget === 'webdav') {
          setPhase({ name: 'export', step: 'select' })
          setDavMessage('')
        }
      } else {
        setDavMessageOk(false); setDavMessage(t?.message || '连接失败')
      }
    } catch (e) {
      setDavMessageOk(false); setDavMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setDavBusy(false)
    }
  }, [davUrl, davUser, davPass, exportTarget])

  const hasFileApi = Boolean(platform.backup?.saveBackupFile && platform.backup?.openBackupFile)
  const canM3u = Boolean(platform.playlistFile?.playlistImportM3u)
  const davConfiguredNow = davReady || webdavConfigured

  const [workbuddyIncluded, setWorkbuddyIncluded] = useState(false)
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const cfg = platform.aiConfig ? await platform.aiConfig.get() : null
        const hasCred = Boolean(platform.workbuddy?.savedCredential)
        if (cancelled) return
        if (!cfg || cfg.source === 'workbuddy') {
          const cred = hasCred ? await platform.workbuddy!.savedCredential() : null
          if (!cancelled) setWorkbuddyIncluded(Boolean(cred?.accessToken))
          return
        }
        if (!cancelled) setWorkbuddyIncluded(false)
      } catch {
        if (!cancelled) setWorkbuddyIncluded(false)
      }
    })()
    return () => { cancelled = true }
  }, [])

  const [traeIncluded, setTraeIncluded] = useState(false)
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const cfg = platform.aiConfig ? await platform.aiConfig.get() : null
        if (cfg && cfg.source !== 'trae') { if (!cancelled) setTraeIncluded(false); return }
        const cred = platform.trae?.savedCredential ? await platform.trae.savedCredential() : null
        if (!cancelled) setTraeIncluded(Boolean(cred?.accessToken))
      } catch {
        if (!cancelled) setTraeIncluded(false)
      }
    })()
    return () => { cancelled = true }
  }, [])

  // ===== 导出 =====
  const startExport = (target: 'file' | 'webdav') => {
    setExportTarget(target)
    setPassword('')
    setConfirmPw('')
    setSelection({ ...DEFAULT_BACKUP_SELECTION })
    setError('')
    /*
     * v1.4.17-pre4：目标选 WebDAV 但还没绑定 → 先去绑定，绑完回到导出选择。
     *
     * 此前这条路径在菜单里直接消失（按钮按 webdavConfigured 隐藏），
     * 用户看到的只是「没有同步选项」，不知道要先绑定，也不知道去哪绑。
     */
    if (target === 'webdav' && !davConfiguredNow) {
      setPhase({ name: 'webdav' })
      return
    }
    setPhase({ name: 'export', step: 'select' })
  }
  const toPassword = () => setPhase({ name: 'export', step: 'password' })

  const doExport = useCallback(async (viaWebdav: boolean) => {
    setPhase({ name: 'export', step: 'busy' }); setBusy(true); setError('')
    try {
      if (!password) throw new Error('请设置备份口令')
      if (password.length < 4) throw new Error('口令至少 4 位')
      if (password !== confirmPw) throw new Error('两次输入的口令不一致')
      const payload = await collectBackup(selection)
      const fileText = await buildBackupFile(payload, password)
      if (viaWebdav) {
        const put = await platform.storage?.webdavPut?.(BACKUP_FILE, fileText)
        if (!put?.ok) throw new Error(put?.message || '上传 WebDAV 失败')
        setResult({ ok: true, message: `已同步到 WebDAV（${BACKUP_FILE}）` })
      } else {
        const save = await platform.backup?.saveBackupFile?.(fileText)
        if (save?.canceled) { setPhase({ name: 'menu' }); return }
        if (!save?.ok) throw new Error(save?.message || '写入文件失败')
        setResult({ ok: true, message: `已导出到：${save.path || '所选位置'}` })
      }
      setPhase({ name: 'result' })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setPhase({ name: 'export', step: 'password' })
    } finally {
      setBusy(false)
    }
  }, [password, confirmPw, selection])

  // ===== 导入（.bmback）=====
  const startImport = useCallback(async (viaWebdav: boolean) => {
    setError(''); setPassword(''); setMeta(null); setPendingPayload(null); setPendingText(''); setAccount(null); setPendingSource(null); setDeleteSource(true); setImportContents([])
    try {
      let fileText: string
      if (viaWebdav) {
        setBusy(true)
        const get = await platform.storage?.webdavGet?.(BACKUP_FILE)
        if (!get?.ok || !get.content) throw new Error(get?.message || 'WebDAV 上未找到备份文件')
        fileText = get.content
        setPendingSource({ kind: 'webdav' })
      } else {
        setBusy(true)
        const open = await platform.backup?.openBackupFile?.()
        if (open?.canceled) return
        if (!open?.ok || !open.content) throw new Error(open?.message || '读取文件失败')
        fileText = open.content
        setPendingSource(open.path ? { kind: 'file', path: open.path } : null)
      }
      setMeta(readBackupMeta(fileText))
      setPendingText(fileText)
      setPhase({ name: 'import', step: 'password' })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setPhase({ name: 'menu' })
    } finally {
      setBusy(false)
    }
  }, [])

  const doImportDecrypt = useCallback(async () => {
    const fileText = pendingText
    if (!fileText) { setError('请先选择备份文件'); return }
    setBusy(true); setError('')
    try {
      const payload = await decryptBackup(fileText, password)
      setPendingPayload(payload)
      setImportContents(describeBackupContents(payload))
      const cur = await platform.auth?.getCookies?.()
      /*
       * v1.5.3：兼容旧格式（account 是字符串 / 凭证落在 payload.cookies 等）统一取出账号，
       * 并以 SESSDATA 是否存在判断「备份是否含账号」——只要带 SESSDATA 就不能说不含账号。
       */
      const backupAcc = extractBackupAccount(payload)
      const backupUid = backupAcc?.dedeUserId || ''
      const hasCredential = !!backupAcc?.sessdata
      const currentUid = cur?.dedeUserId || ''
      const currentLoggedIn = !!(cur?.isLoggedIn || (cur?.sessdata && currentUid))
      let state: BackupAccountState
      if (!hasCredential) state = 'none'
      else if (!backupUid) state = 'uid-unknown'
      else if (currentUid && backupUid === currentUid) state = 'same'
      else state = 'different'
      setAccount({
        state,
        currentName: currentLoggedIn ? (curName || '已登录') : '未登录',
        currentUid,
        backupName: backupAcc?.username || '（备份内未记录用户名）',
        backupUid,
      })
      setPhase({ name: 'import', step: 'account' })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [password, pendingText, curName])

  const finishImport = useCallback(async (switchAccount: boolean) => {
    const payload = pendingPayload
    if (!payload) return
    setBusy(true); setError('')
    const notes: string[] = []
    try {
      const detail = applyBackup(payload)
      await checkLogin().catch(() => undefined)

      let switched = false
      if (switchAccount) {
        // v1.5.3：只要备份带 SESSDATA 就尝试恢复；缺 UID 时 restoreBackupAccount 会用 nav 补全
        const backupAcc = extractBackupAccount(payload)
        if (backupAcc?.sessdata) {
          const r = await restoreBackupAccount(backupAcc)
          switched = r.ok
          await checkLogin().catch(() => undefined)
          if (!r.ok) {
            notes.push(r.message || '切换账号失败')
          } else if (!r.loginVerified) {
            notes.push(r.message || '凭证已写入，但登录态未通过验证，若收藏夹无法加载请重新登录')
          } else {
            notes.push(`已切换到账号「${r.uname || backupAcc.username || '未知'}」并验证登录成功${r.uidResolved ? '（已补全账号 UID）' : ''}`)
          }
        } else {
          notes.push('备份中不含登录凭证，未切换账号')
        }
      }

      if (deleteSource && pendingSource) {
        if (pendingSource.kind === 'webdav') {
          const d = await platform.storage?.webdavDelete?.(BACKUP_FILE)
          notes.push(d?.ok ? '已删除 WebDAV 上的备份文件' : `WebDAV 备份删除失败：${d?.message || '未知错误'}`)
        } else if (pendingSource.path) {
          const d = await platform.backup?.deleteBackupFile?.(pendingSource.path)
          notes.push(d?.ok ? '已删除本地备份文件' : `本地备份删除失败：${d?.message || '未知错误'}`)
        }
      } else if (!deleteSource) {
        notes.push('已保留源备份文件（未删除）')
      }

      const headline = switched && notes.some((n) => n.includes('验证登录成功'))
        ? '导入完成，已切换到备份账号'
        : switchAccount
          ? '导入完成（账号切换结果见下方）'
          : '导入完成，数据已合并'
      setResult({ ok: true, message: headline, detail, notes })
      setPhase({ name: 'result' })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [pendingPayload, checkLogin, deleteSource, pendingSource])

  // ===== v1.4.17-pre3：导入歌单导出文件（M3U）=====
  /*
   * 与「备份导入」是两条完全独立的路径：M3U 只含歌单，没有账号、没有设置、
   * 没有加密信封，因此不经过口令/账号比对任何一步。原有的 .bmback 备份格式
   * 一处未改——这里只是**新增**一种可识别的文件。
   */
  const importM3u = useCallback(async () => {
    const cap = platform.playlistFile
    if (!cap?.playlistImportM3u) { setError('当前平台不支持读取歌单文件'); return }
    setBusy(true); setError('')
    try {
      const res = await cap.playlistImportM3u()
      if (res?.canceled) { setBusy(false); return }
      if (!res?.ok || typeof res.content !== 'string') throw new Error(res?.message || '读取文件失败')
      const parsed = parseM3u(res.content)
      const fileName = res.path ? res.path.split(/[\\/]/).pop() : undefined
      const built = buildImportedPlaylist(parsed, fileName)
      if (built.tracks.length === 0) {
        throw new Error(parsed.skipped > 0
          ? `文件里没有可识别的播放地址（跳过 ${parsed.skipped} 行）`
          : '文件里没有可识别的播放地址')
      }
      const created = createPlaylist({ name: built.name })
      updatePlaylist({ ...created, tracks: built.tracks })
      const notes: string[] = [`已导入 ${built.imported} 首到歌单「${built.name}」`]
      const noBvid = built.tracks.filter((t) => !t.bvid).length
      if (noBvid > 0) notes.push(`${noBvid} 首不是 B 站地址，暂不能播放`)
      if (parsed.skipped > 0) notes.push(`跳过 ${parsed.skipped} 行无法识别的地址`)
      notes.push(`当前共有 ${loadPlaylists().length} 个歌单`)
      setResult({ ok: true, message: '歌单文件导入完成', notes })
      setPhase({ name: 'result' })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [])

  const cancel = () => { setPhase({ name: 'menu' }); setError(''); setPassword('') }

  const toggleItem = (key: keyof BackupSelection) => {
    setSelection((prev) => ({ ...prev, [key]: !prev[key] }))
  }
  const secretsIncluded = selectionHasSecrets(normalizeBackupSelection(selection))

  return (
    <div className="bm-backdrop" onClick={busy ? undefined : onClose}>
      <div className="bm-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <div className="bm-head">
          <span className="bm-title"><ShieldCheck size={18} /> 备份数据</span>
          <button type="button" className="bm-close" onClick={onClose} disabled={busy}><X size={18} /></button>
        </div>

        {phase.name === 'menu' && (
          <div className="bm-body">
            <p className="bm-hint">
              导出前可选择带哪些数据、设置口令加密；导入支持本程序的备份文件，也支持歌单导出的 M3U 文件。
            </p>
            {hasFileApi && (
              <button type="button" className="bm-btn" onClick={() => startExport('file')} disabled={busy}>
                <Download size={16} /> 导出为文件
              </button>
            )}
            {/* v1.4.17-pre4：未绑定 WebDAV 时不再直接隐藏入口，而是给一条就地绑定的路 */}
            <button type="button" className="bm-btn" onClick={() => startExport('webdav')} disabled={busy}>
              <Cloud size={16} /> 同步至 WebDAV{davConfiguredNow ? '' : '（未绑定）'}
            </button>
            {hasFileApi && (
              <button type="button" className="bm-btn" onClick={() => startImport(false)} disabled={busy}>
                <Upload size={16} /> 从文件导入备份
              </button>
            )}
            <button type="button" className="bm-btn" onClick={() => startImport(true)} disabled={busy}>
              <CloudDownload size={16} /> 从 WebDAV 导入{davConfiguredNow ? '' : '（未绑定）'}
            </button>
            {canM3u && (
              <button type="button" className="bm-btn" onClick={() => { void importM3u() }} disabled={busy}>
                <FileAudio size={16} /> 导入歌单文件（M3U）
              </button>
            )}
            {!davConfiguredNow && (
              <button type="button" className="bm-btn ghost" onClick={() => { setError(''); setPhase({ name: 'webdav' }) }} disabled={busy}>
                <Link2 size={16} /> 绑定 WebDAV
              </button>
            )}
            {error && <p className="bm-error"><AlertTriangle size={14} /> {error}</p>}
          </div>
        )}

        {/* v1.4.17-pre2：导出选择 */}
        {phase.name === 'export' && phase.step === 'select' && (
          <div className="bm-body">
            <p className="bm-hint">选择这次要带上的内容。不想带的部分取消勾选即可，恢复时对应数据保持本机现状不变。</p>
            <div className="bm-quick">
              <button type="button" className="bm-chip" onClick={() => setSelection({ ...DEFAULT_BACKUP_SELECTION })}>全选</button>
              <button type="button" className="bm-chip" onClick={() => setSelection({ ...SHAREABLE_BACKUP_SELECTION })}>仅可分享项</button>
              <button
                type="button"
                className="bm-chip"
                onClick={() => setSelection((p) => ({ ...p, account: false }))}
              >不带账号</button>
            </div>
            {SELECTION_GROUPS.map((group) => (
              <div key={group.title} className="bm-group">
                <div className="bm-group-title">
                  <Settings2 size={13} /> {group.title}
                  {group.hint && <span className="bm-group-hint">{group.hint}</span>}
                </div>
                {group.items.map((item) => (
                  <label key={item.key} className={'bm-opt' + (item.secret ? ' secret' : '')}>
                    <input
                      type="checkbox"
                      checked={selection[item.key]}
                      onChange={() => toggleItem(item.key)}
                    />
                    <span className="bm-opt-label">{item.label}{item.secret && <em>敏感</em>}</span>
                    <span className="bm-opt-desc">{item.desc}</span>
                  </label>
                ))}
              </div>
            ))}
            {!selection.account && (
              <p className="bm-hint">已选择不带账号：导入这份备份时不会出现「切换账号」的选项。</p>
            )}
            {error && <p className="bm-error"><AlertTriangle size={14} /> {error}</p>}
            <div className="bm-actions">
              <button type="button" className="bm-btn ghost" onClick={cancel}>取消</button>
              <button type="button" className="bm-btn primary" onClick={toPassword}>下一步</button>
            </div>
          </div>
        )}

        {phase.name === 'export' && phase.step === 'privacy' && (
          <div className="bm-body">
            <div className="bm-warn">
              <AlertTriangle size={18} />
              <p>导出的文件包含你的 B 站登录凭证（Cookie）、AI 密钥{workbuddyIncluded ? '与 WorkBuddy 登录凭证' : ''}{traeIncluded ? '与 Trae 中国版登录凭证' : ''}等隐私数据。请确认会妥善保管该文件，避免泄露给他人；口令也无法找回泄露的数据。</p>
            </div>
            <div className="bm-actions">
              <button type="button" className="bm-btn ghost" onClick={cancel}>取消</button>
              <button type="button" className="bm-btn primary" onClick={toPassword}>我已了解，继续</button>
            </div>
          </div>
        )}

        {phase.name === 'export' && phase.step === 'password' && (
          <div className="bm-body">
            {!secretsIncluded && (
              <p className="bm-hint"><Check size={13} /> 本次备份不含账号、AI 密钥与 WorkBuddy / Trae 凭证，可以放心分享。</p>
            )}
            <label className="bm-field">设置口令
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="至少 4 位，忘记不可恢复" autoFocus />
            </label>
            <label className="bm-field">再次输入口令
              <input type="password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} placeholder="确认口令" />
            </label>
            {error && <p className="bm-error"><AlertTriangle size={14} /> {error}</p>}
            <div className="bm-actions">
              <button type="button" className="bm-btn ghost" onClick={cancel} disabled={busy}>取消</button>
              <button type="button" className="bm-btn primary" onClick={() => doExport(exportTarget === 'webdav')} disabled={busy}>
                {busy ? <Loader2 size={16} className="bm-spin" /> : (exportTarget === 'webdav' ? <Cloud size={16} /> : <Download size={16} />)}
                {exportTarget === 'webdav' ? '加密并同步 WebDAV' : '加密并保存文件'}
              </button>
            </div>
          </div>
        )}

        {phase.name === 'export' && phase.step === 'busy' && (
          <div className="bm-body bm-center"><Loader2 size={22} className="bm-spin" /> 正在加密并导出…</div>
        )}

        {phase.name === 'import' && phase.step === 'password' && (
          <div className="bm-body">
            {meta && (
              <p className="bm-hint">
                备份导出时间：{new Date(meta.exportedAt).toLocaleString()}
                <br />{meta.hasAccount ? '包含 B 站账号信息' : '不含账号信息'}
              </p>
            )}
            <label className="bm-field">输入备份口令
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="解密所需口令" autoFocus onKeyDown={(e) => { if (e.key === 'Enter') doImportDecrypt() }} />
            </label>
            {error && <p className="bm-error"><AlertTriangle size={14} /> {error}</p>}
            <div className="bm-actions">
              <button type="button" className="bm-btn ghost" onClick={cancel} disabled={busy}>取消</button>
              <button type="button" className="bm-btn primary" onClick={doImportDecrypt} disabled={busy || !password}>
                {busy ? <Loader2 size={16} className="bm-spin" /> : null} 解密
              </button>
            </div>
          </div>
        )}

        {phase.name === 'import' && phase.step === 'account' && account && (
          <div className="bm-body">
            {importContents.length > 0 && (
              <p className="bm-hint">这份备份包含：{importContents.join('、')}</p>
            )}
            {account.state === 'none' && (
              <>
                <p className="bm-hint">备份中不含 B 站登录凭证（导出时未包含账号），将把数据合并到本机。</p>
                <DeleteSourceOption pending={pendingSource} checked={deleteSource} onChange={setDeleteSource} />
                <div className="bm-actions">
                  <button type="button" className="bm-btn ghost" onClick={cancel}>取消</button>
                  <button type="button" className="bm-btn primary" onClick={() => finishImport(false)} disabled={busy}>确认导入合并</button>
                </div>
              </>
            )}
            {account.state === 'same' && (
              <>
                <p className="bm-hint">备份账号与当前账号一致（{account.backupName}），将把数据合并到本机。</p>
                <DeleteSourceOption pending={pendingSource} checked={deleteSource} onChange={setDeleteSource} />
                <div className="bm-actions">
                  <button type="button" className="bm-btn ghost" onClick={cancel}>取消</button>
                  <button type="button" className="bm-btn primary" onClick={() => finishImport(false)} disabled={busy}>确认导入合并</button>
                </div>
              </>
            )}
            {(account.state === 'different' || account.state === 'uid-unknown') && (
              <>
                <div className="bm-warn">
                  <AlertTriangle size={18} />
                  <p>
                    {account.state === 'different'
                      ? '备份账号与当前账号不同。'
                      : `备份包含 B 站账号（用户名：${account.backupName}）。`}
                    <br />当前：{account.currentName}{account.currentUid ? `（UID ${account.currentUid}）` : ''}
                    <br />备份：{account.backupName}{account.backupUid ? `（UID ${account.backupUid}）` : '（未记录 UID，切换时向 B 站补全）'}
                  </p>
                </div>
                {account.state === 'uid-unknown' && (
                  <p className="bm-hint">备份中记录了 SESSDATA 但未记录账号 UID；选择「切换到备份账号」时会先用 SESSDATA 向 B 站查询 UID 再写入登录凭证。</p>
                )}
                <p className="bm-hint">导入会合并数据；设置项将以备份覆盖本机。请选择对登录账号的处理：</p>
                <div className="bm-actions">
                  <button type="button" className="bm-btn ghost" onClick={() => finishImport(false)} disabled={busy}>保留当前账号</button>
                  <button type="button" className="bm-btn primary" onClick={() => finishImport(true)} disabled={busy}>切换到备份账号</button>
                </div>
                <DeleteSourceOption pending={pendingSource} checked={deleteSource} onChange={setDeleteSource} />
              </>
            )}
            {error && <p className="bm-error"><AlertTriangle size={14} /> {error}</p>}
          </div>
        )}

        {phase.name === 'result' && result && (
          <div className="bm-body">
            <p className={result.ok ? 'bm-ok' : 'bm-error'}>
              {result.ok ? <ShieldCheck size={16} /> : <AlertTriangle size={16} />} {result.message}
            </p>
            {result.detail && (
              <p className="bm-hint">
                歌单 {result.detail.playlists} · 我喜欢 {result.detail.favorites} · 最近播放 {result.detail.recent} · 下载记录 {result.detail.downloads}
                {result.detail.localTracks ? ` · 本地曲库 ${result.detail.localTracks}` : ''}
              </p>
            )}
            {result.notes && result.notes.length > 0 && (
              <ul className="bm-notes">
                {result.notes.map((n, i) => <li key={i}>{n}</li>)}
              </ul>
            )}
            <div className="bm-actions"><button type="button" className="bm-btn primary" onClick={onClose}>完成</button></div>
          </div>
        )}

        {/* v1.4.17-pre4：备份处就地绑定 WebDAV —— 不必先去设置页绕一圈 */}
        {phase.name === 'webdav' && (
          <div className="bm-body">
            <p className="bm-hint">
              绑定后，备份可以直接同步到 WebDAV，换机时也能从云端恢复。密码留空表示沿用已保存的密码。
            </p>
            <label className="bm-field">WebDAV 地址
              <input type="text" value={davUrl} onChange={(e) => setDavUrl(e.target.value)} placeholder="https://dav.jianguoyun.com/dav/" />
            </label>
            <label className="bm-field">账号
              <input type="text" value={davUser} onChange={(e) => setDavUser(e.target.value)} placeholder="WebDAV 账号" />
            </label>
            <label className="bm-field">密码 / 应用密码
              <input type="password" value={davPass} onChange={(e) => setDavPass(e.target.value)} placeholder={davHasSaved ? '已保存，留空则不修改' : 'WebDAV 密码'} />
            </label>
            {davMessage && <p className={davMessageOk ? 'bm-ok' : 'bm-error'}>
              {davMessageOk ? <Check size={14} /> : <AlertTriangle size={14} />} {davMessage}
            </p>}
            <div className="bm-actions">
              <button type="button" className="bm-btn ghost" onClick={() => { setPhase({ name: 'menu' }); setDavMessage('') }} disabled={busy}>返回</button>
              <button type="button" className="bm-btn" onClick={() => { void saveDav(false) }} disabled={busy || davBusy}>保存</button>
              <button type="button" className="bm-btn primary" onClick={() => { void saveDav(true) }} disabled={busy || davBusy}>
                {davBusy ? <Loader2 size={16} className="bm-spin" /> : null} 保存并测试连接
              </button>
            </div>
          </div>
        )}

        {busy && phase.name === 'menu' && (
          <div className="bm-body bm-center"><Loader2 size={22} className="bm-spin" /> 正在读取备份…</div>
        )}
      </div>
    </div>
  )
}
