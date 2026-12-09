import { sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isInsideRoot, resolveWithinRoot } from '@main/app/protocol-path'

const ROOT = process.platform === 'win32' ? 'C:\\data\\resources' : '/data/resources'

describe('isInsideRoot', () => {
  it('根目录自身也算内部', () => {
    expect(isInsideRoot(ROOT, ROOT)).toBe(true)
  })

  it('子路径与相似前缀', () => {
    expect(isInsideRoot(ROOT, `${ROOT}${sep}a.png`)).toBe(true)
    expect(isInsideRoot(ROOT, `${ROOT}-evil/a.png`)).toBe(false)
    expect(isInsideRoot(ROOT, `${ROOT}${sep}..${sep}secret`)).toBe(false)
  })
})

describe('resolveWithinRoot', () => {
  it('解析普通相对路径', () => {
    const hit = resolveWithinRoot(ROOT, '/covers/abc.webp')
    expect(hit?.endsWith(`covers${sep}abc.webp`)).toBe(true)
  })

  it('拒绝 .. 与编码后的穿越', () => {
    expect(resolveWithinRoot(ROOT, '/../secret.txt')).toBeNull()
    expect(resolveWithinRoot(ROOT, '/%2e%2e/secret.txt')).toBeNull()
    expect(resolveWithinRoot(ROOT, '/covers/%2e%2e/%2e%2e/secret.txt')).toBeNull()
  })

  it('拒绝非法编码与空字节', () => {
    expect(resolveWithinRoot(ROOT, '/%E0%A4%A')).toBeNull()
    expect(resolveWithinRoot(ROOT, '/a%00b.png')).toBeNull()
  })
})
