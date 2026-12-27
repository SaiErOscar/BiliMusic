import { useCallback, useEffect, useRef, useState } from 'react'
import { X, Download, Search, RotateCcw, Film, CheckCircle2, AlertTriangle } from 'lucide-react'
import { platform } from '@/platform'
import { useModalFocus } from '@/hooks/useModalFocus'
import type { FfmpegProgress, FfmpegStatus } from '@/types/electron'

interface FfmpegManagerModalProps {
  onClose: () => void
}

const SOURCE_LABEL: Record<string, string> = {
  downloaded: '用户下载',
  path: '系统 PATH',
  bundled: '内置',
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 设置 → 关于 → ffmpeg 管理（按需版专属二级弹窗）。
 * 支持：查看当前状态、下载 ffmpeg（带进度/百分比）、检测系统 PATH 中的 ffmpeg、重置/清除。
 * 含 ffmpeg 的版本不会打开本弹窗（入口不显示）。
 */
export default function FfmpegManagerModal({ onClose }: FfmpegManagerModalProps) {
  const dialogRef = useModalFocus<HTMLDivElement>(onClose)
  // 注意：platform.ffmpeg 是 getter，每次访问都返回新对象；这里只取稳定的方法引用做依赖
  const statusFn = platform.ffmpeg?.status
  const downloadFn = platform.ffmpeg?.download
  const detectFn = platform.ffmpeg?.detectPath
  const resetFn = platform.ffmpeg?.reset
  const onProgressFn = platform.ffmpeg?.onProgress

  const [status, setStatus] = useState<FfmpegStatus | null>(null)
  const [progress, setProgress] = useState<FfmpegProgress | null>(null)
  const [busy, setBusy] = useState<'download' | 'detect' | 'reset' | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const aliveRef = useRef(true)

  const refresh = useCallback(async () => {
    if (!statusFn) return
    try {
      const next = await statusFn()
      if (aliveRef.current) setStatus(next)
    } catch (e) {
      if (aliveRef.current) setError(errorText(e))
    }
  }, [statusFn])

  useEffect(() => {
    aliveRef.current = true
    void refresh()
    const off = onProgressFn?.((p) => {
      if (!aliveRef.current) return
      setProgress(p)
      // 下载结束（成功或失败）后重新拉取一次完整状态，避免进度与状态区不一致
      if (p.phase === 'done' || p.phase === 'error') void refresh()
    })
    return () => {
      aliveRef.current = false
      off?.()
    }
  }, [onProgressFn, refresh])

  const runDownload = async () => {
    if (!downloadFn || busy) return
    setBusy('download')
    setError('')
    setNotice('')
    setProgress({ received: 0, total: 0, percent: 0, phase: 'downloading' })
    try {
      const res = await downloadFn()
      if (res.status) setStatus(res.status)
      if (res.ok) setNotice(res.message || 'ffmpeg 下载完成')
      else setError(res.message || 'ffmpeg 下载失败')
      if (!res.status) await refresh()
    } catch (e) {
      setError(errorText(e))
      await refresh()
    } finally {
      if (aliveRef.current) setBusy(null)
    }
  }

  const runDetect = async () => {
    if (!detectFn || busy) return
    setBusy('detect')
    setError('')
    setNotice('')
    try {
      const res = await detectFn()
      if (res.status) setStatus(res.status)
      if (res.ok) {
        const ver = res.version ? `（v${res.version}）` : ''
        setNotice(`已检测到系统 PATH 中的 ffmpeg：${res.path || ''}${ver}`)
      } else {
        setError(res.message || '未在系统 PATH 中找到可用的 ffmpeg')
      }
      if (!res.status) await refresh()
    } catch (e) {
      setError(errorText(e))
      await refresh()
    } finally {
      if (aliveRef.current) setBusy(null)
    }
  }

  const runReset = async () => {
    if (!resetFn || busy) return
    setBusy('reset')
    setError('')
    setNotice('')
    try {
      const res = await resetFn()
      if (res.status) setStatus(res.status)
      if (res.ok) {
        setNotice(res.message || '已清除已下载的 ffmpeg 与 PATH 记录')
        setProgress(null)
      } else {
        setError(res.message || '重置失败')
      }
      if (!res.status) await refresh()
    } catch (e) {
      setError(errorText(e))
      await refresh()
    } finally {
      if (aliveRef.current) setBusy(null)
    }
  }

  const phase = progress?.phase
  const downloading =
    busy === 'download' || status?.downloading === true || phase === 'downloading' || phase === 'verifying'
  const progressActive = phase === 'downloading' || phase === 'verifying'
  const rawPercent = progressActive ? progress?.percent ?? 0 : status?.percent ?? 0
  const percent = Math.max(0, Math.min(100, Math.round(rawPercent)))
  const received = progressActive ? progress?.received ?? 0 : status?.received ?? 0
  const total = progressActive ? progress?.total ?? 0 : status?.total ?? 0
  const phaseText =
    phase === 'verifying'
      ? '正在校验 SHA-256…'
      : `正在下载 ffmpeg… ${percent}%`
  const shownError = error || status?.error || ''
  const sourceLabel = status?.source ? SOURCE_LABEL[status.source] || status.source : '—'

  return (
    <div className="about-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="about-modal ffmpeg-modal"
        role="dialog"
        aria-modal="true"
        aria-label="ffmpeg 管理"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="about-modal__head">
          <div>
            <p className="about-modal__eyebrow">BiliMusic · 设置</p>
            <h2>
              <Film size={18} />
              ffmpeg 管理
            </h2>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="about-modal__body">
          <section className="about-modal__section">
            <h3>
              <Film size={14} /> 当前状态
            </h3>
            {status ? (
              <div className="ffmpeg-status">
                <div className="ffmpeg-status__row">
                  <span>状态</span>
                  <strong className={status.ready ? 'is-ready' : 'is-missing'}>
                    {status.ready ? '已就绪' : '未安装'}
                  </strong>
                </div>
                <div className="ffmpeg-status__row">
                  <span>来源</span>
                  <strong>{sourceLabel}</strong>
                </div>
                <div className="ffmpeg-status__row">
                  <span>路径</span>
                  <strong>{status.path || '—'}</strong>
                </div>
                <div className="ffmpeg-status__row">
                  <span>版本</span>
                  <strong>{status.version || '—'}</strong>
                </div>
              </div>
            ) : (
              <p>正在读取状态…</p>
            )}
          </section>

          {(downloading || progressActive) && (
            <section className="about-modal__section">
              <div className="ffmpeg-progress">
                <div className="ffmpeg-progress__meta">
                  <span>{phaseText}</span>
                  <span>
                    {formatBytes(received)} / {total > 0 ? formatBytes(total) : '未知大小'}
                  </span>
                </div>
                <div
                  className="ffmpeg-progress__track"
                  role="progressbar"
                  aria-label="ffmpeg 下载进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                >
                  <div className="ffmpeg-progress__fill" style={{ width: `${percent}%` }} />
                </div>
              </div>
            </section>
          )}

          {shownError && (
            <p className="ffmpeg-msg ffmpeg-msg--error">
              <AlertTriangle size={14} />
              <span>{shownError}</span>
            </p>
          )}
          {notice && (
            <p className="ffmpeg-msg">
              <CheckCircle2 size={14} />
              <span>{notice}</span>
            </p>
          )}

          <p className="ffmpeg-hint">
            按需版不内置 ffmpeg：视频下载、MV 导出与本地音乐标签兜底需要它。下载会从 GitHub 获取静态构建并校验
            SHA-256；也可以检测系统 PATH 中已安装的 ffmpeg。
          </p>
        </div>

        <div className="about-modal__foot">
          <button
            type="button"
            className="about-btn about-btn--primary"
            onClick={() => void runDownload()}
            disabled={downloading || busy !== null || !downloadFn}
          >
            <Download size={15} />
            {downloading ? '下载中…' : '下载 ffmpeg'}
          </button>
          <button
            type="button"
            className="about-btn"
            onClick={() => void runDetect()}
            disabled={busy !== null || downloading || !detectFn}
          >
            <Search size={15} />
            检测系统 PATH 中的 ffmpeg
          </button>
          <button
            type="button"
            className="about-btn"
            onClick={() => void runReset()}
            disabled={busy !== null || downloading || !resetFn}
          >
            <RotateCcw size={15} />
            重置/清除
          </button>
        </div>
      </div>
    </div>
  )
}
