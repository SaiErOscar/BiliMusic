import { useEffect, useState } from 'react'
import { X, Search, AlignLeft, Sparkles } from 'lucide-react'
import { useAppSettings } from '@/hooks/useAppSettings'
import { useModalFocus } from '@/hooks/useModalFocus'

interface OnboardingModalProps {
  onClose: () => void
}

const STEPS = [
  {
    icon: Search,
    title: '找歌与播放',
    body: '左侧栏「搜索」里输入歌名或 UP 主，回车就能搜。任意歌曲卡片点 ▶ 即可播放；底部播放条始终控制着播放、音量、队列与歌词。',
  },
  {
    icon: AlignLeft,
    title: '歌词与桌面歌词',
    body: '点播放条左侧的封面或歌名可进入播放页查看歌词；右侧的桌面歌词按钮可唤起独立歌词窗。歌词窗支持拖动、边缘吸附和静音；锁定后点击穿透，切回主窗口即可自动解锁。',
  },
  {
    icon: Sparkles,
    title: 'AI 助手与外部 Agent',
    body: 'AI 助手可以对话、也能开启 Agent 模式自动多步操作。设置 → MCP 接入 还能让 Codex / DSH / Claude Code 等外部 Agent 调用播放器。以后想重看本引导：设置 → 启动与引导。',
  },
]

/** v1.4.20 首次启动的新手引导（3 步，可跳过） */
export default function OnboardingModal({ onClose }: OnboardingModalProps) {
  const [step, setStep] = useState(0)
  const cur = STEPS[step]
  const isLast = step === STEPS.length - 1
  const Icon = cur.icon
  const dialogRef = useModalFocus<HTMLDivElement>(onClose)

  return (
    <div className="about-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="about-modal onboarding-modal"
        role="dialog"
        aria-modal="true"
        aria-label="新手引导"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="onboarding-dots">
          {STEPS.map((s, i) => (
            <span key={s.title} className={i === step ? 'is-active' : ''} />
          ))}
          <button type="button" className="onboarding-skip" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </div>
        <div className="onboarding-body">
          <div className="onboarding-icon"><Icon size={26} /></div>
          <h2>{cur.title}</h2>
          <p>{cur.body}</p>
        </div>
        <div className="about-modal__foot">
          <button type="button" className="about-btn" onClick={onClose}>
            跳过
          </button>
          <div className="onboarding-nav">
            {step > 0 && (
              <button type="button" className="about-btn" onClick={() => setStep(step - 1)}>
                上一步
              </button>
            )}
            {isLast ? (
              <button type="button" className="about-btn about-btn--primary" onClick={onClose}>
                开始使用
              </button>
            ) : (
              <button type="button" className="about-btn about-btn--primary" onClick={() => setStep(step + 1)}>
                下一步
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 首次启动自动弹出一次。看过的标记写入 AppSettings.onboardingDone（随备份走）。
 */
export function OnboardingGate() {
  const { settings, setAppSettings } = useAppSettings()
  const [open, setOpen] = useState(() => !settings.onboardingDone)

  useEffect(() => {
    if (settings.onboardingDone) setOpen(false)
  }, [settings.onboardingDone])

  if (!open) return null
  return (
    <OnboardingModal
      onClose={() => {
        setAppSettings({ onboardingDone: true })
        setOpen(false)
      }}
    />
  )
}
