import { useState, type ReactNode } from 'react'
import { X, BookOpen } from 'lucide-react'
import { WIKI_PAGES } from '@/wiki'
import { useModalFocus } from '@/hooks/useModalFocus'

interface HelpModalProps {
  onClose: () => void
}

/** 行内极简 Markdown：**粗体** 与 `行内代码` */
function renderInline(text: string): ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean)
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={i}>{part.slice(2, -2)}</strong>
    if (part.startsWith('`') && part.endsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>
    return <span key={i}>{part}</span>
  })
}

/** 页面正文的块级极简 Markdown：## 小标题、- 列表、空行分段 */
function renderWikiContent(content: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const lines = content.split('\n')
  let list: string[] = []
  let paragraph: string[] = []
  let key = 0

  const flushList = () => {
    if (!list.length) return
    nodes.push(
      <ul key={`ul-${key++}`}>
        {list.map((item, i) => <li key={i}>{renderInline(item)}</li>)}
      </ul>,
    )
    list = []
  }
  const flushParagraph = () => {
    if (!paragraph.length) return
    nodes.push(<p key={`p-${key++}`}>{renderInline(paragraph.join(' '))}</p>)
    paragraph = []
  }

  for (const raw of lines) {
    const line = raw.trimEnd()
    if (!line.trim()) { flushList(); flushParagraph(); continue }
    if (line.startsWith('## ')) {
      flushList(); flushParagraph()
      nodes.push(<h3 key={`h3-${key++}`}>{renderInline(line.slice(3))}</h3>)
    } else if (line.startsWith('### ')) {
      flushList(); flushParagraph()
      nodes.push(<h4 key={`h4-${key++}`}>{renderInline(line.slice(4))}</h4>)
    } else if (line.startsWith('- ')) {
      flushParagraph()
      list.push(line.slice(2))
    } else {
      flushList()
      paragraph.push(line)
    }
  }
  flushList(); flushParagraph()
  return nodes
}

/**
 * v1.4.20 使用说明（内置 Wiki）面板：
 * 左侧竖直标签切换各分页，右侧渲染当前页正文；内容来自 src/wiki，与 Agent 的
 * wiki.list / wiki.read 共用同一份数据。
 */
export default function HelpModal({ onClose }: HelpModalProps) {
  const [pageId, setPageId] = useState(WIKI_PAGES[0]?.id ?? '')
  const page = WIKI_PAGES.find((p) => p.id === pageId) ?? WIKI_PAGES[0]
  const dialogRef = useModalFocus<HTMLDivElement>(onClose)

  if (!page) return null

  return (
    <div className="help-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="help-modal help-modal--wiki"
        role="dialog"
        aria-modal="true"
        aria-label="使用说明"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="help-modal__head">
          <div className="help-modal__title">
            <p>
              <BookOpen size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
              BiliMusic Wiki · 使用说明
            </p>
            <h2>{page.title}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="help-wiki">
          <nav className="help-wiki__tabs" aria-label="Wiki 分页">
            {WIKI_PAGES.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`help-wiki__tab${p.id === page.id ? ' is-active' : ''}`}
                onClick={() => setPageId(p.id)}
                title={p.summary}
              >
                {p.title}
              </button>
            ))}
          </nav>
          <div className="help-wiki__content">
            <div className="help-wiki__summary">{page.summary}</div>
            <div className="help-wiki__md">{renderWikiContent(page.content)}</div>
          </div>
        </div>
      </div>
    </div>
  )
}
