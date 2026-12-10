import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { redact } from '@main/utils/logger'

const SRC = join(__dirname, '../../src')

function read(relative: string): string {
  return readFileSync(join(SRC, relative), 'utf8')
}

function directive(html: string, name: string): string {
  const match = new RegExp(`${name}\\s([^;]+);`).exec(html)
  return match?.[1] ?? ''
}

describe('安全基线：窗口与渲染隔离（§13.2）', () => {
  const windows = [
    'main/window/main-window.ts',
    'main/window/loading-window.ts',
    'main/window/player-overlay.ts',
    'main/browser/browser-service.ts'
  ]

  it.each(windows)(
    '%s 开启 sandbox + contextIsolation + webSecurity，关闭 nodeIntegration',
    (file) => {
      const source = read(file)
      expect(source).toContain('sandbox: true')
      expect(source).toContain('contextIsolation: true')
      expect(source).toContain('nodeIntegration: false')
      expect(source).toContain('webSecurity: true')
    }
  )

  it('主窗口与浏览器视图都拒绝新窗口并收紧导航', () => {
    const main = read('main/window/main-window.ts')
    expect(main).toContain('setWindowOpenHandler')
    expect(main).toContain("action: 'deny'")
    expect(main).toContain("'will-navigate'")
    expect(main).toContain('setPermissionRequestHandler')
    expect(main).toContain('setPermissionCheckHandler')

    const browser = read('main/browser/browser-service.ts')
    expect(browser).toContain('setWindowOpenHandler')
    expect(browser).toContain("action: 'deny'")
    expect(browser).toContain("on('will-navigate'")
    expect(browser).toContain('setPermissionRequestHandler')
  })
})

describe('安全基线：CSP（§13.2）', () => {
  const html = read('renderer/index.html')

  it('脚本无 unsafe-eval / unsafe-inline', () => {
    const script = directive(html, 'script-src')
    expect(script).toContain("'self'")
    expect(script).not.toContain('unsafe-eval')
    expect(script).not.toContain('unsafe-inline')
    expect(html).not.toContain('unsafe-eval')
  })

  it('connect-src / media-src 仅 self + app: + 回环', () => {
    const connect = directive(html, 'connect-src').split(/\s+/).filter(Boolean)
    const media = directive(html, 'media-src').split(/\s+/).filter(Boolean)
    for (const source of [connect, media]) {
      expect(source).toContain("'self'")
      expect(source).toContain('app:')
      expect(source).toContain('http://127.0.0.1:*')
      expect(source).not.toContain('*')
      expect(source).not.toContain('http:')
      expect(source).not.toContain('https:')
      expect(source).not.toContain('ws:')
    }
  })
})

describe('安全基线：app:// 与回环代理', () => {
  it('app:// 路径规范化 + realpath 二次校验', () => {
    const source = read('main/app/protocol.ts')
    expect(source).toContain('resolveWithinRoot')
    expect(source).toContain('realpath')
    expect(source).toContain('isInsideRoot')
  })

  it('回环代理校验 token、Host 与远端地址，只允许 GET/HEAD', () => {
    const source = read('main/player/loopback-proxy.ts')
    expect(source).toContain('hostValid')
    expect(source).toContain('token !== this.token')
    expect(source).toContain("remote !== '127.0.0.1'")
    expect(source).toContain("req.method !== 'GET' && req.method !== 'HEAD'")
    expect(source).toContain("decoded === '.' || decoded === '..'")
    // 真实探活：net.connect 300ms，僵尸监听重建
    expect(source).toContain("connect({ host: '127.0.0.1', port: this.port })")
    expect(source).toContain('}, 300)')
  })
})

describe('安全基线：日志脱敏（§13.2）', () => {
  it('密码 / token / Authorization / URL 内嵌凭据都不落盘', () => {
    expect(redact('password=hunter2')).toBe('password=***')
    expect(redact('authorization: Bearer abc.def')).toBe('authorization: ***')
    expect(redact('{"token":"t0k3n"}')).toBe('{"token":"***"}')
    expect(redact('smb://user:p%40ss@nas/share')).toBe('smb://user:***@nas/share')
    expect(redact('connect smb://user:p%40ss@nas/share failed')).not.toContain('p%40ss')
  })
})
