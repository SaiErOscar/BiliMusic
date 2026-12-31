// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/*
 * v1.5.1：Rust 版「完全迁移 + 卸载 Electron」。
 *
 * 分三层验证：
 * 1) Rust 侧 migration.rs 的通道/复制清单/Chromium localStorage 解析/卸载命令（源码级断言）；
 * 2) 平台层 capability 探测（platform.migration 缺失即 undefined）；
 * 3) 渲染层 MigrationGate：检测到旧版才弹、迁移后写入 localStorage 并切到完成页、不再提示/卸载。
 */

const mockPlatform = vi.hoisted(() => ({} as Record<string, unknown>))
vi.mock('@/platform', () => ({ platform: mockPlatform }))

import { electronPlatform } from '../src/platform/electron'
import MigrationGate, { applyMigratedLocalStorage } from '../src/components/MigrationGate'
import type { MigrationDetectResult, MigrationMigrateResult } from '../src/types/electron'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

const detected: MigrationDetectResult = {
  electronPresent: true,
  electronInstalled: true,
  electronAppPath: '/opt/BiliMusic/bilimusic',
  uninstaller: '',
  electronDataDir: '/home/user/.config/bilimusic',
  migrated: false,
  dismissed: false,
  shouldPrompt: true,
  platform: 'linux',
}

function makeMigration(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    detect: vi.fn(async () => detected),
    migrate: vi.fn(async (): Promise<MigrationMigrateResult> => ({
      ok: true,
      copied: ['renderer-persistent-store.json', 'ai.json'],
      skipped: [],
      localStorage: { bilimusic_playlists: '[{"id":"p1"}]', bilimusic_favorites: '[]' },
      localStorageCount: 2,
      electronDataDir: '/home/user/.config/bilimusic',
    })),
    dismiss: vi.fn(async () => ({ ok: true })),
    uninstallElectron: vi.fn(async () => ({ ok: true, message: '已请求卸载 Electron 版' })),
    ...overrides,
  }
}

describe('Rust 侧 migration.rs：通道、复制清单、localStorage 与卸载', () => {
  const rs = read('src-tauri/src/migration.rs')

  it('四个 IPC 通道齐全并接入 commands.rs / lib.rs / shim.js', () => {
    for (const ch of ['migration:detect', 'migration:migrate', 'migration:dismiss', 'migration:uninstall-electron']) {
      expect(rs).toContain(ch)
    }
    expect(read('src-tauri/src/lib.rs')).toMatch(/mod migration;/)
    expect(read('src-tauri/src/commands.rs')).toContain('crate::migration::handle')
    const shim = read('src-tauri/src/shim.js')
    expect(shim).toContain('var migrationApi')
    expect(shim).toContain("call('migration:detect'")
    expect(shim).toContain("call('migration:migrate'")
    expect(shim).toContain("call('migration:dismiss'")
    expect(shim).toContain("call('migration:uninstall-electron'")
    expect(shim).toContain('migration: migrationApi')
  })

  it('复制清单覆盖设置、AI、WorkBuddy、Trae、WebDAV、用户画像', () => {
    for (const f of [
      'renderer-persistent-store.json',
      'ai.json',
      'ai-learned.json',
      'webdav.json',
      'user-profile.md',
      'workbuddy.json',
      'trae.json',
    ]) {
      expect(rs).toContain(f)
    }
    expect(rs).toMatch(/COPY_FILES/)
  })

  it('读取 Electron 的 Chromium Local Storage（LevelDB）并只取 _app://local 源', () => {
    expect(rs).toMatch(/Local Storage/)
    expect(rs).toContain('leveldb')
    expect(rs).toContain('_app://local')
    expect(rs).toMatch(/rusty_leveldb|rusty-leveldb/)
    expect(rs).toMatch(/UTF-16LE|utf16|decode_utf16/i)
    expect(rs).toMatch(/localStorage/)
  })

  it('检测/迁移状态持久化在 data_dir/migration-state.json，且迁移只复制不删除', () => {
    expect(rs).toContain('migration-state.json')
    expect(rs).toMatch(/std::fs::copy/)
    // 只清理临时副本目录（tmp），绝不删除旧版 Electron 的原始数据目录
    expect(rs).not.toMatch(/remove_dir_all\(&?(?:src_dir|electron_dir|source)/)
    expect(rs).toMatch(/remove_dir_all\(&tmp\)/)
  })

  it('卸载 Electron：Windows 静默调卸载程序，Linux 用 pkexec dpkg -r', () => {
    expect(rs).toMatch(/Uninstall BiliMusic\.exe/)
    expect(rs).toMatch(/\/S/)
    expect(rs).toMatch(/pkexec/)
    expect(rs).toMatch(/dpkg.*-r|"-r".*bilimusic/)
    expect(rs).toContain('bilimusic')
  })

  it('渲染层不直接删除 Electron 数据目录（迁移后可保留旧数据）', () => {
    const gate = read('src/components/MigrationGate.tsx')
    expect(gate).not.toMatch(/rmSync|rmdir|unlink/)
  })
})

describe('平台层 capability 探测', () => {
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  it('无 electronAPI 时 platform.migration 为 undefined', () => {
    expect(electronPlatform.migration).toBeUndefined()
  })

  it('完整 migration API 时透传', () => {
    const m = makeMigration()
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = { migration: m }
    expect(electronPlatform.migration).toBe(m)
  })

  it('缺少任一方法时不暴露（老 shim 降级）', () => {
    const m = makeMigration()
    delete (m as Record<string, unknown>).uninstallElectron
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = { migration: m }
    expect(electronPlatform.migration).toBeUndefined()
  })
})

describe('applyMigratedLocalStorage', () => {
  afterEach(() => localStorage.clear())

  it('逐条写入并返回成功条数', () => {
    localStorage.clear()
    const n = applyMigratedLocalStorage({ bilimusic_playlists: 'p', bilimusic_favorites: 'f' })
    expect(n).toBe(2)
    expect(localStorage.getItem('bilimusic_playlists')).toBe('p')
    expect(localStorage.getItem('bilimusic_favorites')).toBe('f')
  })

  it('空/缺省输入返回 0', () => {
    expect(applyMigratedLocalStorage(undefined)).toBe(0)
    expect(applyMigratedLocalStorage(null)).toBe(0)
    expect(applyMigratedLocalStorage({})).toBe(0)
  })

  it('单条写入抛错只跳过该条', () => {
    const original = localStorage.setItem.bind(localStorage)
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === 'bad') throw new Error('quota')
      original(k, v)
    })
    const n = applyMigratedLocalStorage({ good: '1', bad: '2' })
    spy.mockRestore()
    expect(n).toBe(1)
    expect(localStorage.getItem('good')).toBe('1')
  })
})

describe('MigrationGate 组件行为', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    delete mockPlatform.migration
  })

  const flush = async () => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  const buttons = () => Array.from(container.querySelectorAll('button'))
  const button = (text: string) => buttons().find((b) => (b.textContent || '').includes(text))

  it('shouldPrompt 为假时不渲染任何东西', async () => {
    mockPlatform.migration = makeMigration({ detect: vi.fn(async () => ({ ...detected, shouldPrompt: false })) })
    await act(async () => root.render(createElement(MigrationGate)))
    await flush()
    expect(container.innerHTML).toBe('')
  })

  it('检测到旧版：展示迁移说明与三个操作', async () => {
    mockPlatform.migration = makeMigration()
    await act(async () => root.render(createElement(MigrationGate)))
    await flush()
    expect(container.textContent).toContain('检测到已安装的 Electron 版 BiliMusic')
    expect(container.textContent).toContain('歌单')
    expect(button('完全迁移')).toBeTruthy()
    expect(button('暂不迁移')).toBeTruthy()
    expect(button('不再提示')).toBeTruthy()
  })

  it('点击完全迁移：调 migrate、写入 localStorage、切到完成页并可卸载', async () => {
    const m = makeMigration()
    mockPlatform.migration = m
    await act(async () => root.render(createElement(MigrationGate)))
    await flush()
    await act(async () => { button('完全迁移')!.click() })
    await flush()
    expect(m.migrate).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('bilimusic_playlists')).toBe('[{"id":"p1"}]')
    expect(container.textContent).toContain('迁移完成')
    expect(container.textContent).toContain('2 个数据文件')
    expect(button('完成并重启')).toBeTruthy()
    expect(button('卸载 Electron 版')).toBeTruthy()
    await act(async () => { button('卸载 Electron 版')!.click() })
    await flush()
    expect(m.uninstallElectron).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('已请求卸载 Electron 版')
  })

  it('未安装 Electron（只有数据目录）时完成页不显示卸载按钮', async () => {
    const m = makeMigration({
      detect: vi.fn(async () => ({ ...detected, electronInstalled: false })),
    })
    mockPlatform.migration = m
    await act(async () => root.render(createElement(MigrationGate)))
    await flush()
    await act(async () => { button('完全迁移')!.click() })
    await flush()
    expect(button('卸载 Electron 版')).toBeUndefined()
    expect(button('完成并重启')).toBeTruthy()
  })

  it('点击不再提示：调 dismiss 并关闭弹窗', async () => {
    const m = makeMigration()
    mockPlatform.migration = m
    await act(async () => root.render(createElement(MigrationGate)))
    await flush()
    await act(async () => { button('不再提示')!.click() })
    await flush()
    expect(m.dismiss).toHaveBeenCalledTimes(1)
    expect(container.innerHTML).toBe('')
  })

  it('暂不迁移：关闭弹窗但不调 dismiss（下次启动仍会提示）', async () => {
    const m = makeMigration()
    mockPlatform.migration = m
    await act(async () => root.render(createElement(MigrationGate)))
    await flush()
    await act(async () => { button('暂不迁移')!.click() })
    await flush()
    expect(m.dismiss).not.toHaveBeenCalled()
    expect(m.migrate).not.toHaveBeenCalled()
    expect(container.innerHTML).toBe('')
  })

  it('迁移失败：显示错误、停留在迁移前界面', async () => {
    const m = makeMigration({
      migrate: vi.fn(async () => { throw new Error('未找到旧版 Electron 数据目录') }),
    })
    mockPlatform.migration = m
    await act(async () => root.render(createElement(MigrationGate)))
    await flush()
    await act(async () => { button('完全迁移')!.click() })
    await flush()
    expect(container.textContent).toContain('未找到旧版 Electron 数据目录')
    expect(button('完全迁移')).toBeTruthy()
  })
})

describe('App 挂载与类型接线', () => {
  it('App.tsx 挂载 MigrationGate', () => {
    const app = read('src/App.tsx')
    expect(app).toContain("import MigrationGate from '@/components/MigrationGate'")
    expect(app).toContain('<MigrationGate />')
  })

  it('Platform 接口与 electron 适配器暴露 migration', () => {
    expect(read('src/platform/types.ts')).toMatch(/migration\?: PlatformMigration/)
    expect(read('src/platform/types.ts')).toMatch(/export type PlatformMigration = NonNullable<Window\['electronAPI'\]\['migration'\]>/)
    expect(read('src/platform/electron.ts')).toMatch(/get migration\(\)/)
    expect(read('src/types/electron.d.ts')).toMatch(/migration\?:/)
  })
})

describe('v1.5.2：迁移补全 B 站登录账户（Cookies）', () => {
  const rs = read('src-tauri/src/migration.rs')

  it('migration.rs 从 Electron 的 Cookies SQLite 读 B 站 Cookie 并写 bili-cookies.json', () => {
    expect(rs).toMatch(/Network.*Cookies|Cookies/)
    expect(rs).toContain('FROM cookies')
    expect(rs).toMatch(/bilibili\.com/)
    expect(rs).toContain('SESSDATA')
    expect(rs).toMatch(/bili-cookies\.json|write_cookies/)
    // 解密 v10（Windows AES-256-GCM / Linux AES-128-CBC）
    expect(rs).toContain('v10')
    expect(rs).toMatch(/aes_gcm_decrypt|Aes256Gcm/)
    expect(rs).toMatch(/pbkdf2|peanuts/)
    // detect 支持「已迁移但缺登录态」时再次提示
    expect(rs).toContain('cookiesPending')
    expect(rs).toContain('cookiesMigrated')
  })

  it('Cargo.toml 含迁移所需依赖（rusqlite / aes-gcm / pbkdf2 / sha1）', () => {
    const toml = read('src-tauri/Cargo.toml')
    for (const dep of ['rusqlite', 'aes-gcm', 'pbkdf2', 'sha1']) expect(toml).toContain(dep)
  })

  it('渲染层类型含 cookiesPending / cookiesMigrated', () => {
    const dts = read('src/types/electron.d.ts')
    expect(dts).toContain('cookiesPending?: boolean')
    expect(dts).toContain('cookiesMigrated?: number')
  })
})

describe('v1.5.2：MigrationGate 补迁登录账户文案', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    delete mockPlatform.migration
  })

  const flush = async () => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }
  const button = (text: string) =>
    Array.from(container.querySelectorAll('button')).find((b) => (b.textContent || '').includes(text))

  it('已迁移但缺登录态（cookiesPending）：标题与按钮收窄到补迁账户', async () => {
    const m = makeMigration({
      detect: vi.fn(async () => ({ ...detected, migrated: true, cookiesPending: true, cookiesAvailable: true, shouldPrompt: true })),
    })
    mockPlatform.migration = m
    await act(async () => root.render(createElement(MigrationGate)))
    await flush()
    expect(container.textContent).toContain('检测到可补迁的 B 站登录账户')
    expect(container.textContent).toContain('SESSDATA')
    expect(button('补迁登录账户')).toBeTruthy()
    expect(button('卸载 Electron 版')).toBeUndefined()
    await act(async () => { button('补迁登录账户')!.click() })
    await flush()
    expect(m.migrate).toHaveBeenCalledTimes(1)
  })

  it('迁移结果展示迁过来的 Cookie 条数', async () => {
    const m = makeMigration({
      migrate: vi.fn(async () => ({
        ok: true,
        copied: ['renderer-persistent-store.json', 'bili-cookies.json（B 站登录账户）'],
        skipped: [],
        localStorage: {},
        localStorageCount: 0,
        cookiesMigrated: 6,
        electronDataDir: '/home/user/.config/bilimusic',
      })),
    })
    mockPlatform.migration = m
    await act(async () => root.render(createElement(MigrationGate)))
    await flush()
    await act(async () => { button('完全迁移')!.click() })
    await flush()
    expect(container.textContent).toContain('B 站登录账户（6 个 Cookie）')
  })
})
