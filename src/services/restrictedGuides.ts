/**
 * v1.4.17：受限能力的 UI 操作指南（给 Agent 查阅）。
 *
 * 用户口径：「同时因安全受限的软件能力如何使用UI操作应提供一份文档，
 * 当Agent需要的时候，可以查阅此文档，给用户指导。」
 *
 * 背景：Agent 的能力清单里**刻意**没有账号、备份、登录、更新这些能力——
 * 它们涉及凭据与不可逆操作，不能交给模型自动执行。但用户提出这类需求时，
 * Agent 不该只回一句「我做不到」，而应告诉用户「你自己怎么点」。
 *
 * 所以这里把每项受限能力**在界面上怎么操作**写成结构化文档：
 * Agent 通过 listRestrictedGuides / getRestrictedGuide 查阅，再转述给用户。
 *
 * 维护要求：UI 路径变了，这份文档必须跟着改。测试会校验每条都写全了
 * 入口、步骤与风险提示，避免出现半截文档误导用户。
 */

export interface RestrictedGuide {
  /** 稳定 id，Agent 查阅用 */
  id: string
  /** 这项能力叫什么 */
  title: string
  /** 为什么不对 Agent 开放（一句话） */
  whyRestricted: string
  /** 界面上从哪进去 */
  entry: string
  /** 操作步骤，按顺序 */
  steps: string[]
  /** 需要注意的地方（风险、不可逆、凭据相关） */
  cautions: string[]
  /** 相关关键词，供 Agent 匹配用户说法 */
  keywords: string[]
}

export const RESTRICTED_GUIDES: RestrictedGuide[] = [
  {
    id: 'account-login',
    title: '登录 / 退出 B 站账号',
    whyRestricted: '登录态是凭据，Agent 不能代替你登录或登出。',
    entry: '主窗口左侧栏底部的账号区',
    steps: [
      '点击左下角的头像/「未登录」区域，打开登录弹窗',
      '用手机 B 站 App 扫码，在手机上确认登录',
      '登录成功后侧边栏会显示昵称与头像',
      '要退出：再次点头像区，在弹窗里选择退出登录',
    ],
    cautions: [
      '登录信息保存在本机并由系统加密，不会上传到任何服务器',
      '退出登录会清掉本机保存的 Cookie，收藏夹与「我的」页面将不可用',
    ],
    keywords: ['登录', '登陆', '扫码', '退出登录', '切换账号', '账号'],
  },
  {
    id: 'backup-export',
    title: '导出备份',
    whyRestricted: '备份可以包含登录凭据与密钥，导出的决定必须由你亲自做。',
    entry: '设置 → 数据与备份 →「备份数据」',
    steps: [
      '打开设置页，找到「备份数据」并点开',
      '选择「导出为文件」或「同步至 WebDAV」',
      '在清单里勾选这次要带的内容；不想带账号就取消「B 站登录凭证」',
      '点「下一步」，设置一个口令（至少 4 位，忘记无法恢复）',
      '确认导出，选择保存位置',
    ],
    cautions: [
      '含凭据的备份请妥善保管，口令无法找回泄露的数据',
      '只想分享歌单时，用「仅可分享项」，那份备份不含任何密钥',
    ],
    keywords: ['导出备份', '备份', '导出数据', 'bmback'],
  },
  {
    id: 'backup-import',
    title: '导入备份 / 导入歌单文件',
    whyRestricted: '导入会覆盖设置并可能切换账号，属于不可逆操作。',
    entry: '设置 → 数据与备份 →「备份数据」',
    steps: [
      '打开「备份数据」',
      '本程序导出的备份：选「从文件导入备份」或「从 WebDAV 导入」，输入导出时设的口令',
      '歌单导出的 M3U 文件：选「导入歌单文件（M3U）」，不用口令',
      '解密后会列出这份备份包含哪些内容',
      '账号不同时会让你选「保留当前账号」或「切换到备份账号」',
      '确认导入后，可选择是否删除源备份文件',
    ],
    cautions: [
      '导入是合并：本机独有的数据不会被清空',
      '设置项会以备份为准覆盖本机',
      '切换到备份账号会用备份里的 Cookie 覆盖当前登录态',
    ],
    keywords: ['导入备份', '恢复备份', '导入歌单', 'M3U', 'm3u'],
  },
  {
    id: 'webdav-bind',
    title: '绑定 / 测试 WebDAV',
    whyRestricted: 'WebDAV 配置含服务器地址与密码，属于凭据。',
    entry: '设置 → 数据与备份 →「备份数据」→「绑定 WebDAV」，或设置页的云同步分区',
    steps: [
      '打开「备份数据」',
      '点「绑定 WebDAV」（未绑定时按钮会标注「未绑定」）',
      '填写 WebDAV 地址、账号、密码（密码留空表示沿用已保存的）',
      '点「保存并测试连接」',
      '连接成功后会自动回到导出选择，可以接着同步',
    ],
    cautions: [
      '密码由系统加密后保存在本机',
      '坚果云等服务需要使用「应用密码」而不是登录密码',
    ],
    keywords: ['WebDAV', 'webdav', '云同步', '绑定', '坚果云'],
  },
  {
    id: 'ai-config',
    title: '配置 AI 服务商与密钥',
    whyRestricted: 'API 密钥是凭据，Agent 不能读取或代填。',
    entry: '设置 → AI 助手 →「连接设置」',
    steps: [
      '打开设置页的 AI 助手分组',
      '点「连接设置」打开三页抽屉',
      '选「AI 直连」填地址、密钥、模型，或选 WorkBuddy 完成登录',
      '点「保存」，再点「测试连接」确认四项都通',
    ],
    cautions: [
      '密钥经系统加密保存在本机，不写入浏览器存储',
      '测试连接会真实消耗一次极小的额度',
    ],
    keywords: ['AI配置', 'API密钥', '服务商', '模型', 'WorkBuddy'],
  },
  {
    id: 'agent-toggle',
    title: '开启 / 关闭 Agent 模式',
    whyRestricted: '开启会大幅增加 token 消耗，必须由你亲自确认。',
    entry: '设置 → AI 助手 →「Agent」分区',
    steps: [
      '打开 AI 助手设置抽屉，切到「Agent」分区',
      '点右侧开关',
      '弹出确认框，写的是「开启此功能会大幅增加token消耗，是否继续」',
      '确认后开关变为「已开启」；关闭不需要确认',
    ],
    cautions: [
      '开启后 AI 会连续多轮自己调用工具，消耗是普通对话的数倍',
      '单次任务最多 8 轮，到上限会停下并汇报已完成的部分',
    ],
    keywords: ['Agent模式', '开启Agent', '代理模式'],
  },
  {
    id: 'ai-log-toggle',
    title: '开启 / 导出 AI 对话日志',
    whyRestricted: '日志会记录含个人内容的对话，开启必须由你亲自确认。',
    entry: '设置 → AI 助手 →「开发」分区',
    steps: [
      '打开 AI 助手设置抽屉，切到「开发」分区',
      '点「记录 AI 对话日志」开关并确认',
      '日志会以 Markdown 记录全部 AI 功能的输入输出（含 Agent 的工具调用）',
      '点「导出为 Markdown」把日志存成文件，或「清空日志」',
    ],
    cautions: [
      '日志只保存在本机，不会上传',
      '最多保留 30 天，单日超出上限会丢最早的记录',
    ],
    keywords: ['AI日志', '对话日志', '开发人员功能'],
  },
  {
    id: 'update',
    title: '检查与安装更新',
    whyRestricted: '更新会替换程序本体，属于不可逆操作。',
    entry: '设置 → 关于 →「检查更新」',
    steps: [
      '打开设置页最下方的「关于」分区',
      '点「检查更新」',
      '有新版本时会显示版本号与更新说明，点下载',
      '下载完成后按提示重启应用完成安装',
    ],
    cautions: [
      '更新过程中请勿强制退出应用',
    ],
    keywords: ['更新', '升级', '新版本', 'OTA'],
  },
  {
    id: 'local-music-dir',
    title: '导入本地音乐目录',
    whyRestricted: '读取本机文件目录属于文件系统权限，不由 Agent 决定。',
    entry: '左侧栏「本地音乐」页',
    steps: [
      '打开「本地音乐」',
      '点「添加目录」，在系统对话框里选一个文件夹',
      '程序会扫描其中的音频文件并建立索引',
      '已导入的目录可在同一页「移除」，只移除记录不删文件',
    ],
    cautions: [
      '目录授权经系统加密后保存，重启仍有效',
      '扫描只读取音频标签，不修改原文件',
    ],
    keywords: ['本地音乐', '导入目录', '扫描', '添加文件夹'],
  },
]

/** 列出全部受限能力（给 Agent 看索引） */
export function listRestrictedGuides(): { id: string; title: string }[] {
  return RESTRICTED_GUIDES.map((g) => ({ id: g.id, title: g.title }))
}

/** 按 id 取一份完整指南 */
export function getRestrictedGuide(id: string): RestrictedGuide | undefined {
  return RESTRICTED_GUIDES.find((g) => g.id === id)
}

/**
 * 按用户说法找指南。
 *
 * Agent 收到「我想换个账号」这类请求时，先用它定位到对应文档，
 * 再把 steps 转述给用户——而不是凭空编造菜单位置。
 */
export function findRestrictedGuides(text: string): RestrictedGuide[] {
  const q = String(text || '').toLowerCase().trim()
  if (!q) return []
  const scored: { guide: RestrictedGuide; score: number }[] = []
  for (const g of RESTRICTED_GUIDES) {
    let score = 0
    for (const k of g.keywords) {
      const kw = k.toLowerCase()
      if (q.includes(kw)) score = Math.max(score, 10 + kw.length)
      else if (kw.includes(q) && q.length >= 2) score = Math.max(score, q.length)
    }
    if (q.includes(g.title.toLowerCase())) score = Math.max(score, 100)
    if (score > 0) scored.push({ guide: g, score })
  }
  return scored.sort((a, b) => b.score - a.score).map((s) => s.guide)
}

/** 渲染成提示词段落，供 Agent 知道自己可以「查文档教用户」 */
export function renderRestrictedGuidesForPrompt(): string {
  const lines = [
    '【受限能力说明】以下能力因安全原因**不在你的工具清单里**，你不能执行。',
    '但用户提出这类需求时，你应当查阅对应文档，告诉他自己在界面上怎么操作。',
    '需要时输出 {"tool":"guide.get","args":{"id":"文档 id"}} 来取完整步骤，',
    '或先用 {"tool":"guide.search","args":{"query":"用户说法"}} 找到是哪一份。',
    '不要把步骤凭记忆编出来——先查再答。',
    '',
  ]
  for (const g of listRestrictedGuides()) lines.push(`${g.id} ${g.title}`)
  return lines.join('\n')
}
