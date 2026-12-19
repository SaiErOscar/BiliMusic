/**
 * v1.4.19-pre2：设置页的通用展示组件。
 *
 * 从 Settings.tsx 抽出——那文件 76KB，末尾这五个组件（Group / Row /
 * SegmentedControl / StyledSelect / ToggleSwitch）全是纯展示、
 * 不碰任何外部状态的，留在主文件里只是让主文件更长。
 *
 * 抽出的好处不只是行数：这些组件是**设置页的视觉契约**，
 * 将来拆更多分组、或移动端复用同一套外观时，它们应该是第一个被共享的东西。
 */
import type { ReactNode } from 'react'
import { MusicSection } from '@/components/AppleMusicPage'

export function SettingsGroup({
  title,
  icon,
  children,
  className,
}: {
  title: string
  icon: ReactNode
  children: ReactNode
  className?: string
}) {
  const inner = (
    <MusicSection title={title} icon={icon}>
      <div className="settings-panel">{children}</div>
    </MusicSection>
  )
  return className ? <div className={className}>{inner}</div> : inner
}

export function SettingsRow({
  label,
  description,
  children,
  stacked = false,
}: {
  label: string
  description?: string
  children: ReactNode
  /**
   * v1.4.9-pre3：控件区是多个按钮/滑块等「宽度不可压缩」的一排时，横向两栏布局会把
   * 左侧文字列挤到 min-content，中文标签于是逐字竖排。置 true 改为纵向堆叠：
   * 文字在上、控件在下并允许换行，二者不再争夺同一行宽度。
   */
  stacked?: boolean
}) {
  return (
    <div className={`settings-row${stacked ? ' settings-row--stacked' : ''}`}>
      <div className="settings-row__text">
        <strong>{label}</strong>
        {description && <span>{description}</span>}
      </div>
      <div className="settings-row__control">{children}</div>
    </div>
  )
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string; icon?: ReactNode }[]
  value: T
  onChange: (v: T) => void
}) {
  return (
    <div className="settings-segment">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          className={value === opt.value ? 'is-active' : ''}
          onClick={() => onChange(opt.value)}
        >
          {opt.icon}
          {opt.label}
        </button>
      ))}
    </div>
  )
}

export function StyledSelect({
  value,
  onChange,
  options,
}: {
  value: string
  onChange: (value: string) => void
  options: string[]
}) {
  return (
    <select className="settings-select" value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map(option => <option key={option}>{option}</option>)}
    </select>
  )
}

export function ToggleSwitch({ checked, onChange, disabled = false }: { checked: boolean; onChange: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      className={`settings-toggle ${checked ? 'is-on' : ''}`}
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onChange}
    >
      <span />
    </button>
  )
}
