/**
 * 指针点击控件后清掉残留焦点：
 * Chromium 的 :focus-visible 在「已有聚焦元素 + 之后按过任意键」时会重新命中，
 * 于是先用鼠标点过侧栏导航 / 标签页 / 工具栏按钮，再按快捷键，按钮上就会突然
 * 冒出一圈焦点描边。这里只处理指针交互，键盘操作（Enter / 空格激活，detail 为 0）
 * 与文本输入类控件完全不动，键盘无障碍的焦点环保持不变。
 */

const BLUR_AFTER_POINTER =
  'button, [role="button"], a[href], input[type="checkbox"], input[type="radio"], input[type="range"]'

export function installPointerBlur(): () => void {
  if (typeof window === 'undefined') return () => undefined

  let pointerAt = 0

  const onPointerDown = (): void => {
    pointerAt = performance.now()
  }

  const onClick = (event: MouseEvent): void => {
    // 点 <label> 触发的合成 click 的 detail 为 0，用最近的 pointerdown 兜底识别为指针操作
    const pointerDriven = event.detail > 0 || performance.now() - pointerAt < 1000
    pointerAt = 0
    if (!pointerDriven) return
    const active = document.activeElement
    if (!(active instanceof HTMLElement)) return
    if (!active.matches(BLUR_AFTER_POINTER)) return
    active.blur()
  }

  window.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('click', onClick, true)

  return () => {
    window.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('click', onClick, true)
  }
}
