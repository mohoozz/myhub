/**
 * 快捷键表（§8.5）：按「上下文 → 按键」两级查找，先当前上下文再回落全局。
 * Windows 用 Ctrl/Alt，macOS 用 Cmd/Option；表内统一写 `CmdOrCtrl`。
 */

export type ShortcutContext = 'global' | 'browse' | 'player' | 'novel' | 'comic' | 'browser'

export interface ShortcutDef {
  id: string
  context: ShortcutContext
  /** 形如 `CmdOrCtrl+1`、`Alt+ArrowLeft`、`Shift+F5` */
  combo: string
  label: string
  /** 命中后不再向下传递（默认 true） */
  preventDefault?: boolean
}

export const SHORTCUT_CONTEXT_LABEL: Record<ShortcutContext, string> = {
  global: '全局',
  browse: '浏览',
  player: '播放器',
  novel: '小说',
  comic: '漫画',
  browser: '浏览器'
}

/** 音乐上下文（PC-801~809 暂缓）不占位，恢复时插在 browse 之后 */
export const SHORTCUTS: readonly ShortcutDef[] = [
  { id: 'nav.reading', context: 'global', combo: 'CmdOrCtrl+1', label: '切换到「阅读」' },
  { id: 'nav.favorites', context: 'global', combo: 'CmdOrCtrl+2', label: '切换到「收藏」' },
  { id: 'nav.browse', context: 'global', combo: 'CmdOrCtrl+3', label: '切换到「浏览」' },
  { id: 'nav.browser', context: 'global', combo: 'CmdOrCtrl+4', label: '切换到「浏览器」' },
  { id: 'nav.settings', context: 'global', combo: 'CmdOrCtrl+5', label: '切换到「设置」' },
  { id: 'global.settings', context: 'global', combo: 'CmdOrCtrl+,', label: '打开设置' },
  { id: 'global.help', context: 'global', combo: 'F1', label: '快捷键速查' },
  { id: 'global.help.alt', context: 'global', combo: 'Shift+?', label: '快捷键速查' },
  { id: 'global.logs', context: 'global', combo: 'CmdOrCtrl+Shift+L', label: '打开日志' },
  { id: 'global.fullscreen', context: 'global', combo: 'F11', label: '全屏切换' },

  { id: 'browse.back', context: 'browse', combo: 'Alt+ArrowLeft', label: '返回上一级' },
  { id: 'browse.back.bs', context: 'browse', combo: 'Backspace', label: '返回上一级' },
  { id: 'browse.refresh', context: 'browse', combo: 'F5', label: '刷新目录' },
  { id: 'browse.refresh.alt', context: 'browse', combo: 'CmdOrCtrl+R', label: '刷新目录' },
  { id: 'browse.search', context: 'browse', combo: 'CmdOrCtrl+F', label: '目录内搜索' },
  { id: 'browse.selectAll', context: 'browse', combo: 'CmdOrCtrl+A', label: '全选' },
  { id: 'browse.rename', context: 'browse', combo: 'F2', label: '重命名' },
  { id: 'browse.delete', context: 'browse', combo: 'Delete', label: '删除到回收站' },
  { id: 'browse.open', context: 'browse', combo: 'Enter', label: '打开' },
  { id: 'browse.preview', context: 'browse', combo: 'Space', label: '快速预览' },
  { id: 'browse.escape', context: 'browse', combo: 'Escape', label: '取消选择 / 收起搜索' },
  { id: 'browse.moveLeft', context: 'browse', combo: 'ArrowLeft', label: '网格向左移动' },
  { id: 'browse.moveRight', context: 'browse', combo: 'ArrowRight', label: '网格向右移动' },
  { id: 'browse.moveUp', context: 'browse', combo: 'ArrowUp', label: '向上移动' },
  { id: 'browse.moveDown', context: 'browse', combo: 'ArrowDown', label: '向下移动' },

  { id: 'player.playPause', context: 'player', combo: 'Space', label: '播放 / 暂停' },
  { id: 'player.playPause.alt', context: 'player', combo: 'K', label: '播放 / 暂停' },
  { id: 'player.seekBack', context: 'player', combo: 'ArrowLeft', label: '快退' },
  { id: 'player.seekForward', context: 'player', combo: 'ArrowRight', label: '快进' },
  { id: 'player.seekBackFine', context: 'player', combo: 'Shift+ArrowLeft', label: '精细快退 5s' },
  {
    id: 'player.seekForwardFine',
    context: 'player',
    combo: 'Shift+ArrowRight',
    label: '精细快进 5s'
  },
  { id: 'player.volumeUp', context: 'player', combo: 'ArrowUp', label: '音量 +' },
  { id: 'player.volumeDown', context: 'player', combo: 'ArrowDown', label: '音量 −' },
  { id: 'player.brightnessUp', context: 'player', combo: 'Shift+ArrowUp', label: '亮度 +' },
  { id: 'player.brightnessDown', context: 'player', combo: 'Shift+ArrowDown', label: '亮度 −' },
  { id: 'player.mute', context: 'player', combo: 'M', label: '静音' },
  { id: 'player.speedUp', context: 'player', combo: ']', label: '倍速 +' },
  { id: 'player.speedDown', context: 'player', combo: '[', label: '倍速 −' },
  { id: 'player.fullscreen', context: 'player', combo: 'F', label: '全屏切换' },
  { id: 'player.mini', context: 'player', combo: 'CmdOrCtrl+M', label: '进入 mini' },
  { id: 'player.float', context: 'player', combo: 'CmdOrCtrl+P', label: '悬浮小窗' },
  { id: 'player.subtitle', context: 'player', combo: 'S', label: '字幕开关' },
  { id: 'player.audioTrack', context: 'player', combo: 'A', label: '音轨切换' },
  { id: 'player.lock', context: 'player', combo: 'L', label: '界面锁定' },
  { id: 'player.exit', context: 'player', combo: 'Escape', label: '退出全屏 / 播放器' },

  { id: 'novel.prevPage', context: 'novel', combo: 'ArrowLeft', label: '上一页' },
  { id: 'novel.nextPage', context: 'novel', combo: 'ArrowRight', label: '下一页' },
  { id: 'novel.prevChapter', context: 'novel', combo: 'CmdOrCtrl+ArrowLeft', label: '上一章' },
  { id: 'novel.nextChapter', context: 'novel', combo: 'CmdOrCtrl+ArrowRight', label: '下一章' },
  { id: 'novel.toc', context: 'novel', combo: 'CmdOrCtrl+D', label: '目录抽屉' },
  { id: 'novel.exit', context: 'novel', combo: 'Escape', label: '退出阅读器' },

  { id: 'comic.prev', context: 'comic', combo: 'ArrowLeft', label: '上一页' },
  { id: 'comic.next', context: 'comic', combo: 'ArrowRight', label: '下一页' },
  { id: 'comic.thumbnails', context: 'comic', combo: 'T', label: '缩略图面板' },
  { id: 'comic.mode', context: 'comic', combo: 'D', label: '单页 / 双页 / 条漫' },
  { id: 'comic.exit', context: 'comic', combo: 'Escape', label: '退出阅读器' },

  { id: 'browser.newTab', context: 'browser', combo: 'CmdOrCtrl+T', label: '新标签' },
  { id: 'browser.closeTab', context: 'browser', combo: 'CmdOrCtrl+W', label: '关闭标签' },
  {
    id: 'browser.reopenTab',
    context: 'browser',
    combo: 'CmdOrCtrl+Shift+T',
    label: '恢复关闭的标签'
  },
  { id: 'browser.nextTab', context: 'browser', combo: 'CmdOrCtrl+Tab', label: '下一个标签' },
  { id: 'browser.prevTab', context: 'browser', combo: 'CmdOrCtrl+Shift+Tab', label: '上一个标签' },
  { id: 'browser.focusAddress', context: 'browser', combo: 'CmdOrCtrl+L', label: '聚焦地址栏' },
  { id: 'browser.back', context: 'browser', combo: 'Alt+ArrowLeft', label: '后退' },
  { id: 'browser.forward', context: 'browser', combo: 'Alt+ArrowRight', label: '前进' },
  { id: 'browser.find', context: 'browser', combo: 'CmdOrCtrl+F', label: '页内查找' },
  { id: 'browser.refresh', context: 'browser', combo: 'F5', label: '刷新' },
  { id: 'browser.zoomIn', context: 'browser', combo: 'CmdOrCtrl+=', label: '页面放大' },
  { id: 'browser.zoomOut', context: 'browser', combo: 'CmdOrCtrl+-', label: '页面缩小' },
  { id: 'browser.zoomReset', context: 'browser', combo: 'CmdOrCtrl+0', label: '页面实际大小' }
]

export interface KeyLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
}

const NAMED_KEYS: Record<string, string> = {
  ' ': 'space',
  spacebar: 'space',
  esc: 'escape',
  del: 'delete',
  left: 'arrowleft',
  right: 'arrowright',
  up: 'arrowup',
  down: 'arrowdown',
  return: 'enter'
}

function normalizeKey(key: string): string {
  const lower = key.toLowerCase()
  return NAMED_KEYS[lower] ?? lower
}

export function comboOf(event: KeyLike, isMac: boolean): string {
  const parts: string[] = []
  const meta = isMac ? event.metaKey : false
  if (event.ctrlKey) parts.push('ctrl')
  if (meta) parts.push('meta')
  if (event.altKey) parts.push('alt')
  if (event.shiftKey) parts.push('shift')
  parts.push(normalizeKey(event.key))
  return parts.join('+')
}

/** 把表内写法（CmdOrCtrl/Shift+/…）归一为同一口径 */
export function normalizeCombo(combo: string, isMac: boolean): string {
  const tokens = combo.split('+')
  const key = tokens.pop() ?? ''
  let ctrl = false
  let meta = false
  let alt = false
  let shift = false
  for (const token of tokens) {
    const t = token.toLowerCase()
    if (t === 'cmdorctrl' || t === 'commandorcontrol') {
      if (isMac) meta = true
      else ctrl = true
    } else if (t === 'cmd' || t === 'command' || t === 'meta' || t === 'super') {
      meta = true
    } else if (t === 'ctrl' || t === 'control') {
      ctrl = true
    } else if (t === 'alt' || t === 'option') {
      alt = true
    } else if (t === 'shift') {
      shift = true
    }
  }
  const parts: string[] = []
  if (ctrl) parts.push('ctrl')
  if (meta) parts.push('meta')
  if (alt) parts.push('alt')
  if (shift) parts.push('shift')
  parts.push(normalizeKey(key))
  return parts.join('+')
}

/** 两级查找：当前上下文 → 全局。返回 null 表示未命中 */
export function findShortcut(
  context: ShortcutContext,
  event: KeyLike,
  isMac: boolean
): ShortcutDef | null {
  const pressed = comboOf(event, isMac)
  for (const def of SHORTCUTS) {
    if (def.context !== context) continue
    if (normalizeCombo(def.combo, isMac) === pressed) return def
  }
  for (const def of SHORTCUTS) {
    if (def.context !== 'global') continue
    if (normalizeCombo(def.combo, isMac) === pressed) return def
  }
  return null
}

export function shortcutsForContext(context: ShortcutContext): ShortcutDef[] {
  return SHORTCUTS.filter((def) => def.context === context || def.context === 'global')
}

/** 展示用：把 CmdOrCtrl 按平台换成 Ctrl / Cmd */
export function displayCombo(combo: string, isMac: boolean): string {
  return combo
    .split('+')
    .map((token) => {
      const t = token.toLowerCase()
      if (t === 'cmdorctrl') return isMac ? '⌘' : 'Ctrl'
      if (t === 'shift') return isMac ? '⇧' : 'Shift'
      if (t === 'alt') return isMac ? '⌥' : 'Alt'
      if (t === 'ctrl') return 'Ctrl'
      if (t === 'meta') return '⌘'
      if (t === 'space') return 'Space'
      if (t === 'arrowleft') return '←'
      if (t === 'arrowright') return '→'
      if (t === 'arrowup') return '↑'
      if (t === 'arrowdown') return '↓'
      if (t === 'escape') return 'Esc'
      if (t === 'delete') return 'Del'
      return token.length === 1 ? token.toUpperCase() : token
    })
    .join(isMac ? '' : '+')
}
