import { describe, expect, it } from 'vitest'
import {
  comboOf,
  displayCombo,
  findShortcut,
  normalizeCombo,
  shortcutsForContext,
  type KeyLike
} from '@shared/shortcuts'

function key(partial: Partial<KeyLike> & { key: string }): KeyLike {
  return {
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...partial
  }
}

describe('normalizeCombo', () => {
  it('CmdOrCtrl 在 Windows / macOS 分别映射', () => {
    expect(normalizeCombo('CmdOrCtrl+1', false)).toBe('ctrl+1')
    expect(normalizeCombo('CmdOrCtrl+1', true)).toBe('meta+1')
  })

  it('修饰键顺序归一', () => {
    expect(normalizeCombo('Shift+Alt+ArrowLeft', false)).toBe('alt+shift+arrowleft')
    expect(normalizeCombo('Backspace', false)).toBe('backspace')
  })
})

describe('comboOf', () => {
  it('从事件取组合键', () => {
    expect(comboOf(key({ key: 'R', ctrlKey: true }), false)).toBe('ctrl+r')
    expect(comboOf(key({ key: 'ArrowLeft', altKey: true }), false)).toBe('alt+arrowleft')
    expect(comboOf(key({ key: ' ', shiftKey: true }), false)).toBe('shift+space')
  })
})

describe('findShortcut', () => {
  it('上下文命中优先', () => {
    const hit = findShortcut('browse', key({ key: 'r', ctrlKey: true }), false)
    expect(hit?.id).toBe('browse.refresh.alt')
  })

  it('上下文未命中回落全局', () => {
    const hit = findShortcut('browse', key({ key: '3', ctrlKey: true }), false)
    expect(hit?.id).toBe('nav.browse')
  })

  it('未知组合返回 null', () => {
    expect(
      findShortcut('browse', key({ key: 'q', ctrlKey: true, shiftKey: true }), false)
    ).toBeNull()
  })

  it('macOS 使用 Cmd', () => {
    const hit = findShortcut('global', key({ key: '2', metaKey: true }), true)
    expect(hit?.id).toBe('nav.favorites')
  })
})

describe('shortcutsForContext', () => {
  it('包含当前上下文与全局', () => {
    const items = shortcutsForContext('novel')
    expect(items.some((item) => item.context === 'novel')).toBe(true)
    expect(items.some((item) => item.context === 'global')).toBe(true)
    expect(items.some((item) => item.context === 'player')).toBe(false)
  })
})

describe('displayCombo', () => {
  it('Windows 用 + 连接，macOS 去分隔符', () => {
    expect(displayCombo('CmdOrCtrl+Shift+L', false)).toBe('Ctrl+Shift+L')
    expect(displayCombo('CmdOrCtrl+Shift+L', true)).toBe('⌘⇧L')
    expect(displayCombo('Alt+ArrowLeft', false)).toBe('Alt+←')
  })
})
