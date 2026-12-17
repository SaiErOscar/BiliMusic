/**
 * v1.4.20：弹窗基础焦点管理。
 * 打开时聚焦弹窗内首个可聚焦元素并把 Tab 限制在弹窗内；关闭后把焦点还给原触发元素。
 *
 * 注意：onClose 放进 ref、effect 依赖为空——调用方普遍传内联箭头函数，
 * 若把它放进依赖，父组件每次重渲染都会 "还原焦点→重新聚焦"，打断用户 Tab 导航。
 */
import { useEffect, useRef } from 'react'

export function useModalFocus<T extends HTMLElement>(onClose: () => void) {
  const ref = useRef<T | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const el = ref.current
    const focusables = () => Array.from(
      (el || document).querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'),
    ).filter((n) => !n.hasAttribute('disabled'))
    focusables()[0]?.focus()

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onCloseRef.current(); return }
      if (e.key !== 'Tab' || !el) return
      const nodes = focusables()
      if (!nodes.length) return
      const first = nodes[0]
      const last = nodes[nodes.length - 1]
      const active = document.activeElement
      // 焦点若已跑到弹窗外，先把 Tab 拉回弹窗内
      if (!active || !el.contains(active)) { e.preventDefault(); first.focus(); return }
      if (e.shiftKey && active === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (previous && typeof previous.focus === 'function') previous.focus()
    }
  }, [])

  return ref
}
