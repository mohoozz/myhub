import { useEffect, useRef } from 'react'
import { findShortcut, type ShortcutDef, type ShortcutContext } from '@shared/shortcuts'
import { api } from './api'

/** 焦点在输入框 / 可编辑区域时，除全局导航外的字母键一律不响应 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target.isContentEditable
  )
}

/**
 * 渲染层键盘分发器（§1.3）：按当前上下文查表，未命中浏览/播放等上下文时回落到全局。
 * 处理器返回 `false` 表示不拦截默认行为；返回 `true` / `undefined` 时统一 preventDefault。
 */
export function useShortcutContext(
  context: ShortcutContext,
  handler: (def: ShortcutDef, event: KeyboardEvent) => boolean | void,
  enabled = true
): void {
  const handlerRef = useRef(handler)
  handlerRef.current = handler
  const isMac = api.platform.isMac

  useEffect(() => {
    if (!enabled) return
    const onKey = (event: KeyboardEvent): void => {
      if (isEditableTarget(event.target)) return
      const matched = findShortcut(context, event, isMac)
      if (!matched) return
      // 全局表由 App 统一处理；这里只消费当前上下文的专属按键，避免重复触发
      if (context !== 'global' && matched.context !== context) return
      const handled = handlerRef.current(matched, event)
      if (handled !== false) event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [context, isMac, enabled])
}
