// v1.5.0 回归：Electron 按需版更新 channel 清单文件名必须匹配 electron-updater 规则
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const workflow = readFileSync('.github/workflows/build.yml', 'utf8').replace(/\r\n/g, '\n')
const updater = readFileSync('electron/updater.ts', 'utf8').replace(/\r\n/g, '\n')

describe('v1.5.0：Electron 双变体更新清单命名', () => {
  it('按需版设置 channel=ondemand', () => {
    expect(updater).toContain("updater.channel = 'ondemand'")
  })

  it('CI 将按需版清单重命名为 ondemand.yml / ondemand-linux*.yml，而不是 latest-ondemand.yml', () => {
    // electron-updater 的 getChannelFilename = `${channel}.yml`，
    // 且 Provider.getCustomChannelName = channel + platformSuffix（Windows 无后缀，Linux 为 -linux[-arch]）
    expect(workflow).toContain('latest.yml) mv "$f" ondemand.yml')
    expect(workflow).toContain('"ondemand-${f#latest-}"')
    expect(workflow).not.toMatch(/mv\s+\S*latest-ondemand\.yml/)
    expect(workflow).not.toMatch(/mv\s+\S*latest-linux-ondemand\.yml/)
  })
})
