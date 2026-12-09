/**
 * 按压反馈（§2.10 / §14.22）：
 * - `pointerdown` 即时点亮，不等 `click`（避免快速单点一帧都画不出来）
 * - 可见时长不足 120ms 时补足到 120ms 再回弹
 * - 起滑/滚动/失焦立即复位，避免残影
 * - 过滤「上屏不到 20ms」的元素，防止导航转场时把在途点击转投给新按钮
 */

const PRESSABLE = 'button, [data-press], .gcard, .lrow, .mi'
const MIN_VISIBLE_MS = 120
const GHOST_WINDOW_MS = 20

export function installPressFeedback(): () => void {
  if (typeof window === 'undefined') return () => undefined

  const mountedAt = new WeakMap<Element, number>()
  const markSubtree = (node: Element): void => {
    const now = performance.now()
    mountedAt.set(node, now)
    node.querySelectorAll('*').forEach((child) => mountedAt.set(child, now))
  }

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      record.addedNodes.forEach((node) => {
        if (node instanceof Element) markSubtree(node)
      })
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })

  let active: HTMLElement | null = null
  let pressedAt = 0
  let releaseTimer: number | null = null

  const finish = (): void => {
    if (releaseTimer !== null) {
      window.clearTimeout(releaseTimer)
      releaseTimer = null
    }
    if (active) {
      active.classList.remove('pressed')
      active = null
    }
  }

  const release = (immediate: boolean): void => {
    if (!active) return
    const elapsed = performance.now() - pressedAt
    if (immediate || elapsed >= MIN_VISIBLE_MS) {
      finish()
      return
    }
    if (releaseTimer !== null) return
    releaseTimer = window.setTimeout(finish, MIN_VISIBLE_MS - elapsed)
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return
    const target = event.target
    if (!(target instanceof Element)) return
    const element = target.closest<HTMLElement>(PRESSABLE)
    if (!element) return
    if (
      element.hasAttribute('disabled') ||
      element.getAttribute('aria-disabled') === 'true' ||
      element.hasAttribute('data-no-press')
    ) {
      return
    }
    const addedAt = mountedAt.get(element)
    if (addedAt !== undefined && performance.now() - addedAt < GHOST_WINDOW_MS) return
    if (active && active !== element) finish()
    active = element
    pressedAt = performance.now()
    element.classList.add('pressed')
  }

  const onPointerUp = (): void => release(false)
  const onInterrupt = (): void => release(true)
  const onScroll = (): void => release(true)

  window.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('pointerup', onPointerUp, true)
  window.addEventListener('pointercancel', onInterrupt, true)
  window.addEventListener('blur', onInterrupt)
  window.addEventListener('scroll', onScroll, true)
  window.addEventListener('wheel', onScroll, { capture: true, passive: true })
  window.addEventListener('touchmove', onScroll, { capture: true, passive: true })

  return () => {
    observer.disconnect()
    window.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('pointerup', onPointerUp, true)
    window.removeEventListener('pointercancel', onInterrupt, true)
    window.removeEventListener('blur', onInterrupt)
    window.removeEventListener('scroll', onScroll, true)
    window.removeEventListener('wheel', onScroll, { capture: true })
    window.removeEventListener('touchmove', onScroll, { capture: true })
    finish()
  }
}
