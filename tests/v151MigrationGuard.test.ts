// v1.5.1 回归：迁移不得把 Rust 版自身识别成 Electron 版；Rust 平台判定与 Rust 更新提示条件
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
const migration = read('src-tauri/src/migration.rs')
const shim = read('src-tauri/src/shim.js')
const updater = read('electron/updater.ts')

describe('v1.5.1：迁移检测排除当前 Rust 版自身', () => {
  it('Windows/Linux 安装检测都会跳过 current_exe 自身', () => {
    expect(migration).toContain('fn is_current_app_exe')
    expect(migration).toContain('std::env::current_exe()')
    // 注册表 / PATH 枚举命中自己时 continue，不提示迁移
    expect(migration).toMatch(/is_current_app_exe\([^)]*\)[\s\S]{0,80}continue/)
    expect(migration).toContain('!is_current_app_exe(&cand)')
  })

  it('卸载前二次确认不是当前 Rust 版目录，避免卸载自己', () => {
    expect(migration).toContain('fn is_in_current_app_dir')
    expect(migration).toContain('检测到的是当前 Rust 版自身，已取消卸载')
  })
})

describe('v1.5.1：Rust 版 Linux 平台判定', () => {
  it('shim.js 不再把 platform 写死为 win32', () => {
    expect(shim).not.toContain("platform: 'win32'")
    expect(shim).toContain('function detectPlatform()')
    expect(shim).toContain('navigator.userAgent')
    expect(shim).toContain('platform: detectPlatform()')
  })
})

describe('v1.5.1：Electron Rust 版本提示只在 Release 确有 Rust 包时发出', () => {
  it('无 -rust- 资产或请求失败不 emit rust-available', () => {
    expect(updater).toContain('let hasRustRelease = false')
    expect(updater).toContain('if (!hasRustRelease) return')
    const fnBody = updater.slice(
      updater.indexOf('export async function emitRustAvailableIfNeeded'),
      updater.indexOf('// 整包自动更新依赖'),
    )
    const emitAt = fnBody.indexOf("emitUpdater({ type: 'rust-available'")
    const guardAt = fnBody.indexOf('if (!hasRustRelease) return')
    expect(guardAt).toBeGreaterThan(-1)
    expect(emitAt).toBeGreaterThan(guardAt)
  })
})
