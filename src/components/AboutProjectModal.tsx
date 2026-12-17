import { X, Github, Star, Heart, Users } from 'lucide-react'
import { platform } from '@/platform'
import { useModalFocus } from '@/hooks/useModalFocus'

const REPO = 'https://github.com/SaiErOscar/BiliMusic'
const ORIGINAL_REPO = 'https://github.com/Hanversion'

interface AboutProjectModalProps {
  onClose: () => void
}

/** v1.4.20 设置 → 关于 → 关于项目：作者、设计目的、项目简介与 GitHub 入口 */
export default function AboutProjectModal({ onClose }: AboutProjectModalProps) {
  const dialogRef = useModalFocus<HTMLDivElement>(onClose)

  const open = (url: string) => {
    if (platform.shell?.openExternal) void platform.shell.openExternal(url)
    else window.open(url, '_blank', 'noopener,noreferrer')
  }

  return (
    <div className="about-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="about-modal"
        role="dialog"
        aria-modal="true"
        aria-label="关于项目"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="about-modal__head">
          <div>
            <p className="about-modal__eyebrow">BiliMusic · 关于项目</p>
            <h2>把 B 站里的音乐，整理成真正的音乐体验</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="about-modal__body">
          <section className="about-modal__section">
            <h3><Heart size={14} /> 项目简介</h3>
            <p>
              BiliMusic 是一款基于 Bilibili 的跨平台音乐播放器，把 B 站庞大、松散、形态各异的音乐内容，
              整理成真正适合聆听的桌面级体验：搜索、播放、歌词、桌面歌词、歌单、收藏夹同步、下载、
              本地音乐、AI 助手与外部 Agent（MCP）接入。
            </p>
          </section>

          <section className="about-modal__section">
            <h3><Users size={14} /> 作者</h3>
            <ul>
              <li><strong>原作者：</strong>Hanversion（开源原型 <button type="button" className="about-link" onClick={() => open(ORIGINAL_REPO)}>github.com/Hanversion</button>）</li>
              <li><strong>当前维护与修改：</strong>SaiErOscar（<button type="button" className="about-link" onClick={() => open('https://github.com/SaiErOscar')}>github.com/SaiErOscar</button>）—— 在原作者开源项目基础上持续迭代维护</li>
            </ul>
          </section>

          <section className="about-modal__section">
            <h3><Star size={14} /> 设计目的</h3>
            <p>
              让 B 站成为一座可用的音乐库：界面安静、透亮、柔和，交互保留桌面软件应有的效率；
              同时坚持跨平台意识与本地优先——偏好与数据都在本机，AI 与外部能力全部由用户显式开启。
            </p>
          </section>
        </div>

        <div className="about-modal__foot">
          <button type="button" className="about-btn about-btn--primary" onClick={() => open(REPO + '#stargazers')}>
            <Star size={15} />
            去 GitHub 点 Star
          </button>
          <button type="button" className="about-btn" onClick={() => open(REPO)}>
            <Github size={15} />
            在 GitHub 上查看
          </button>
        </div>
      </div>
    </div>
  )
}
