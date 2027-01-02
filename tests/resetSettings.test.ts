// v1.5.3 恢复初始设置：清理范围、平台契约、入口与确认弹窗
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { clearAllAppLocalStorage, isAppStorageKey, APP_PERSISTENT_KEYS } from '../src/utils/storage'
import { electronPlatform } from '../src/platform/electron'
import ResetSettingsModal, { RESET_CLEARED_ITEMS } from '../src/components/ResetSettingsModal'

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const modalSrc = read('src/components/ResetSettingsModal.tsx')
const aboutSrc = read('src/components/SettingsAboutSection.tsx')
const settingsSrc = read('src/pages/Settings.tsx')
const storageSrc = read('src/utils/storage.ts')
const platformTypes = read('src/platform/types.ts')
const platformElectron = read('src/platform/electron.ts')
const electronTypes = read('src/types/electron.d.ts')

describe('恢复初始设置：localStorage 清理只删本应用键', () => {
  beforeEach(() => localStorage.clear())

  it('bilimusic_ 前缀与 theme-mode 判为本应用键，其它键不碰', () => {
    expect(isAppStorageKey('bilimusic_settings')).toBe(true)
    expect(isAppStorageKey('bilimusic_ai_log_2026-01-01')).toBe(true)
    expect(isAppStorageKey('bilimusic_ai_log_enabled')).toBe(true)
    expect(isAppStorageKey('theme-mode')).toBe(true)
    expect(isAppStorageKey('some-other-app-key')).toBe(false)
    expect(isAppStorageKey('')).toBe(false)
  })

  it('枚举删除所有本应用键，保留其它同源键（不使用 localStorage.clear）', () => {
    localStorage.setItem('bilimusic_settings', '{}')
    localStorage.setItem('bilimusic_playlists', '[]')
    localStorage.setItem('bilimusic_favorites', '[]')
    localStorage.setItem('bilimusic_ai_log_2026-01-01', 'log')
    localStorage.setItem('bilimusic_device_id', 'dev')
    localStorage.setItem('theme-mode', 'dark')
    localStorage.setItem('unrelated-key', 'keep-me')

    const removed = clearAllAppLocalStorage()
    expect(removed.sort()).toEqual([
      'bilimusic_ai_log_2026-01-01',
      'bilimusic_device_id',
      'bilimusic_favorites',
      'bilimusic_playlists',
      'bilimusic_settings',
      'theme-mode',
    ])
    expect(localStorage.getItem('bilimusic_settings')).toBeNull()
    expect(localStorage.getItem('theme-mode')).toBeNull()
    expect(localStorage.getItem('unrelated-key')).toBe('keep-me')
  })

  it('鸿蒙持久化键清单包含设置/主题/本地曲库/WebDAV 配置', () => {
    expect(APP_PERSISTENT_KEYS).toContain('bilimusic_settings')
    expect(APP_PERSISTENT_KEYS).toContain('theme-mode')
    expect(APP_PERSISTENT_KEYS).toContain('bilimusic_local_tracks')
    expect(APP_PERSISTENT_KEYS).toContain('bilimusic_webdav_config')
  })

  it('清理实现不使用 localStorage.clear()', () => {
    expect(storageSrc).not.toContain('localStorage.clear(')
    expect(modalSrc).not.toContain('localStorage.clear(')
  })
})

describe('恢复初始设置：平台契约 resetAll', () => {
  type WinWithApi = Window & { electronAPI?: unknown }
  afterEach(() => { delete (window as WinWithApi).electronAPI })

  it('类型声明：electronAPI.resetAll 与 Platform.resetAll 均为可选', () => {
    expect(electronTypes).toContain('resetAll?: () => Promise<{ ok: boolean; message?: string }>')
    expect(platformTypes).toContain('resetAll?: () => Promise<PlatformResetResult>')
    expect(platformTypes).toContain('export interface PlatformResetResult')
    expect(platformElectron).toContain('get resetAll()')
  })

  it('electronPlatform.resetAll 直通 window.electronAPI.resetAll，缺失时为 undefined', async () => {
    expect(electronPlatform.resetAll).toBeUndefined()
    ;(window as WinWithApi).electronAPI = { resetAll: () => Promise.resolve({ ok: true, message: 'done' }) }
    expect(electronPlatform.resetAll).toBeTypeOf('function')
    await expect(electronPlatform.resetAll?.()).resolves.toEqual({ ok: true, message: 'done' })
    ;(window as WinWithApi).electronAPI = {}
    expect(electronPlatform.resetAll).toBeUndefined()
  })
})

describe('恢复初始设置：入口与确认弹窗', () => {
  it('关于分组有「恢复初始设置」入口并接收 onShowReset（所有平台显示）', () => {
    expect(aboutSrc).toContain('onShowReset')
    expect(aboutSrc).toContain('恢复初始设置')
    expect(aboutSrc).toContain('RotateCcw')
    // 不包在 !isHarmonyOS 里：所有版本都要有
    expect(aboutSrc).not.toMatch(/!isHarmonyOS[\s\S]{0,120}恢复初始设置/)
  })

  it('Settings 挂载 ResetSettingsModal 并通过 onShowBackup 通道打开备份', () => {
    expect(settingsSrc).toContain("from '@/components/ResetSettingsModal'")
    expect(settingsSrc).toContain('onShowReset={() => setShowReset(true)}')
    expect(settingsSrc).toContain('<ResetSettingsModal')
    expect(settingsSrc).toContain('onOpenBackup={() => setShowBackup(true)}')
    // 确认弹窗必须先于 BackupModal 渲染，备份弹窗才能盖在它上面，关闭后回到确认框
    expect(settingsSrc.indexOf('<ResetSettingsModal')).toBeLessThan(settingsSrc.indexOf('<BackupModal'))
  })

  it('弹窗列出将被清除的内容，含打开备份 / 确认恢复 / 取消', () => {
    const html = renderToStaticMarkup(createElement(ResetSettingsModal, { onClose: () => {}, onOpenBackup: () => {} }))
    expect(html).toContain('恢复初始设置')
    expect(html).toContain('打开备份')
    expect(html).toContain('确认恢复')
    expect(html).toContain('取消')
    expect(html).toContain('此操作不可撤销')
    for (const item of RESET_CLEARED_ITEMS) expect(html).toContain(item)
  })

  it('确认后依次清 localStorage、登出、调用 resetAll、重载', () => {
    // 只在 runReset 函数体内找调用顺序：文件头注释里也有同样的字样，不能用全文 indexOf
    const body = modalSrc.slice(modalSrc.indexOf('const runReset'))
    const clearIdx = body.indexOf('clearAllAppLocalStorage()')
    const logoutIdx = body.indexOf('platform.auth?.logout?.()')
    const resetIdx = body.indexOf('platform.resetAll?.()')
    const reloadIdx = body.indexOf('window.location.reload()')
    expect(clearIdx).toBeGreaterThan(-1)
    expect(logoutIdx).toBeGreaterThan(clearIdx)
    expect(resetIdx).toBeGreaterThan(logoutIdx)
    expect(reloadIdx).toBeGreaterThan(resetIdx)
  })

  it('二次确认：确认恢复后才显示确认清除，且平台缺少 resetAll 时可仅清 localStorage 工作', () => {
    expect(modalSrc).toContain('setConfirming(true)')
    expect(modalSrc).toContain('确认清除')
    expect(modalSrc).toContain('await platform.resetAll?.()')
    expect(modalSrc).toContain('await platform.auth?.logout?.()')
  })
})
