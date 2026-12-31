import { useEffect, useRef, useState } from 'react'
import { ArrowRight, CheckCircle2, Music2, Trash2, X } from 'lucide-react'
import { platform } from '@/platform'
import { useModalFocus } from '@/hooks/useModalFocus'
import type { MigrationDetectResult, MigrationMigrateResult } from '@/types/electron'

/**
 * v1.5.1：Rust 版启动时检测是否装过旧 Electron 版，若是则引导「完全迁移」并可在迁移后卸载旧版。
 *
 * - 只在 Rust/Tauri 版存在（platform.migration 由 shim.js 暴露）；Electron 版与移动端直接返回 null。
 * - 迁移由 Rust 侧完成（复制 userData 里的设置/凭据文件 + 解析 Chromium Local Storage LevelDB），
 *   这里负责把返回的 localStorage 键值写进当前 WebView，再提示重启生效。
 * - 「不再提示」持久化到 data_dir/migration-state.json（migration:dismiss）。
 */

/**
 * 把迁移得到的旧版 localStorage 键值写入当前 WebView。
 * 单条写入失败（配额不足 / localStorage 被禁用）只跳过该条，不中断整体迁移。
 * 返回成功写入的条数。
 */
export function applyMigratedLocalStorage(map: Record<string, string> | undefined | null): number {
  if (!map) return 0
  let written = 0
  for (const [key, value] of Object.entries(map)) {
    try {
      localStorage.setItem(key, value)
      written += 1
    } catch {
      /* 单条失败不影响其它键 */
    }
  }
  return written
}

type Phase = 'idle' | 'detected' | 'done'

export default function MigrationGate() {
  const [info, setInfo] = useState<MigrationDetectResult | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [result, setResult] = useState<MigrationMigrateResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [uninstallMsg, setUninstallMsg] = useState('')
  const [closed, setClosed] = useState(false)
  const checked = useRef(false)

  useEffect(() => {
    if (checked.current) return
    checked.current = true
    const m = platform.migration
    if (!m) return
    let alive = true
    m.detect()
      .then((d) => {
        if (!alive || !d?.shouldPrompt) return
        setInfo(d)
        setPhase('detected')
      })
      .catch(() => { /* 能力探测失败静默：不打扰正常启动 */ })
    return () => { alive = false }
  }, [])

  const close = () => {
    if (phase === 'done') {
      // 迁移已写入数据：重启让设置/歌单/凭据生效
      window.location.reload()
      return
    }
    setClosed(true)
  }
  const dialogRef = useModalFocus<HTMLDivElement>(close)

  const handleMigrate = async () => {
    const m = platform.migration
    if (!m || busy) return
    setBusy(true)
    setError('')
    try {
      const r = await m.migrate()
      const written = applyMigratedLocalStorage(r?.localStorage)
      setResult({ ...r, localStorage: {}, localStorageCount: written })
      setPhase('done')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const handleDismiss = async () => {
    try {
      await platform.migration?.dismiss()
    } catch { /* 写状态失败也照常关闭，避免卡住启动 */ }
    setClosed(true)
  }

  const handleUninstall = async () => {
    const m = platform.migration
    if (!m || busy) return
    setBusy(true)
    setError('')
    try {
      const r = await m.uninstallElectron()
      setUninstallMsg(r?.message || '已请求卸载 Electron 版')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (closed || !info || phase === 'idle') return null

  const done = phase === 'done'
  // v1.5.2：已迁移过的用户（migrated=true）可能只缺 B 站登录态——旧版迁移没读 Cookies。
  // 此时只补迁账户，文案与按钮都收窄到「登录账户」。
  const cookieOnly = !!info.migrated && !!info.cookiesPending
  const cookiesMigrated = result?.cookiesMigrated ?? 0
  return (
    <div className="about-modal-backdrop" onClick={close}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="about-modal migration-modal"
        role="dialog"
        aria-modal="true"
        aria-label="从旧版 BiliMusic 迁移数据"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="about-modal__head">
          <div>
            <div className="about-modal__eyebrow">v1.5.2 · Rust 版</div>
            <h2>
              {done
                ? '迁移完成'
                : cookieOnly
                  ? '检测到可补迁的 B 站登录账户'
                  : '检测到已安装的 Electron 版 BiliMusic'}
            </h2>
          </div>
          <button type="button" onClick={close} aria-label="关闭">
            <X size={16} />
          </button>
        </div>

        {done ? (
          <>
            <div className="about-modal__body">
              <div className="about-modal__section">
                <p className="migration-done">
                  <CheckCircle2 size={16} />
                  <span>
                    已迁移 {result?.copied?.length ?? 0} 个数据文件、{result?.localStorageCount ?? 0} 条本地存储记录
                    {cookiesMigrated > 0 ? `、B 站登录账户（${cookiesMigrated} 个 Cookie）` : ''}。
                  </span>
                </p>
                {result?.skipped?.length ? (
                  <>
                    <p className="migration-hint">以下项目未能迁移（不影响其它数据）：</p>
                    <ul>
                      {result.skipped.map((s) => <li key={s}>· {s}</li>)}
                    </ul>
                  </>
                ) : null}
                <p className="migration-hint">
                  数据已写入当前版本，点击「完成并重启」后生效。
                  {info.electronInstalled && !cookieOnly ? '也可以现在卸载旧版 Electron（只删程序，不删数据）。' : ''}
                </p>
                {uninstallMsg ? <p className="migration-ok">{uninstallMsg}</p> : null}
                {error ? <p className="migration-error">{error}</p> : null}
              </div>
            </div>
            <div className="about-modal__foot">
              {info.electronInstalled && !cookieOnly ? (
                <button type="button" className="about-btn" onClick={handleUninstall} disabled={busy}>
                  <Trash2 size={14} />
                  {busy ? '处理中…' : '卸载 Electron 版'}
                </button>
              ) : null}
              <button type="button" className="about-btn about-btn--primary" onClick={() => window.location.reload()}>
                完成并重启
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="about-modal__body">
              <div className="about-modal__section">
                {cookieOnly ? (
                  <p>旧版 Electron 里还有 B 站登录态（Cookie）没有迁过来——补迁后无需重新扫码登录：</p>
                ) : (
                  <p>可以把旧版 Electron 的数据<b>完整迁移</b>到当前 Rust 版，无需重新登录或重新整理：</p>
                )}
                <ul>
                  <li><Music2 size={14} /><span>歌单、我喜欢、最近播放、播放统计、下载记录、本地曲库索引</span></li>
                  <li><Music2 size={14} /><span>设置、主题、均衡器、歌词偏移等全部偏好</span></li>
                  <li><Music2 size={14} /><span>AI 配置与密钥、WorkBuddy / Trae 登录凭据、WebDAV、用户画像</span></li>
                  <li><Music2 size={14} /><span>B 站登录账户（SESSDATA / bili_jct 等 Cookie，迁移后免重新登录）</span></li>
                  <li><Music2 size={14} /><span>本地音乐授权目录（Windows）</span></li>
                </ul>
                <p className="migration-hint">
                  {cookieOnly
                    ? '只补迁登录账户，不会改动已迁移的歌单、设置与凭据。'
                    : '迁移只复制数据，不会删除旧版文件；迁移后可在本窗口直接卸载 Electron 版。'}
                </p>
                {error ? <p className="migration-error">{error}</p> : null}
              </div>
            </div>
            <div className="about-modal__foot">
              <button type="button" className="about-btn migration-dismiss" onClick={handleDismiss} disabled={busy}>
                不再提示
              </button>
              <button type="button" className="about-btn" onClick={() => setClosed(true)} disabled={busy}>
                暂不迁移
              </button>
              <button type="button" className="about-btn about-btn--primary" onClick={handleMigrate} disabled={busy}>
                <ArrowRight size={14} />
                {busy ? '正在迁移…' : cookieOnly ? '补迁登录账户' : '完全迁移'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
