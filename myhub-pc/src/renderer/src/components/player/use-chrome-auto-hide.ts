/**
 * 播放器标题栏 / 操作栏自动隐藏：
 * - 可见且无操作 N 秒后隐藏（设置 `player.chromeAutoHideSeconds`，0 表示关闭、仅保留点击切换）；
 * - 隐藏状态下只有指针进入顶部标题栏 / 底部操作栏区域才重新显示，
 *   在画面中间移动鼠标不会触发（避免鼠标一动就弹出）；
 * - 指针停留在栏位或其弹出菜单上时不会隐藏。
 */
import { useCallback, useEffect, useRef, type MouseEvent as ReactMouseEvent } from 'react'
import { usePlayer } from '../../store/player-store'
import { useApp } from '../../store/app-store'

/** 顶部标题栏 / 底部操作栏的感应区高度（略大于视觉高度，便于边缘触发） */
const TOP_REVEAL_PX = 64
const BOTTOM_REVEAL_PX = 90
const CHROME_SELECTOR = '.p-top, .p-bottom, .player-menu'

export function useChromeAutoHide(): {
  onMouseMove: (event: ReactMouseEvent<HTMLElement>) => void
  onMouseLeave: () => void
} {
  const sessionActive = usePlayer((state) => state.session !== null)
  const mode = usePlayer((state) => state.mode)
  const locked = usePlayer((state) => state.locked)
  const chromeVisible = usePlayer((state) => state.chromeVisible)
  const seconds = useApp((state) => state.settings['player.chromeAutoHideSeconds'])
  const timerRef = useRef<number | null>(null)
  const overChromeRef = useRef(false)

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const armTimer = useCallback((): void => {
    clearTimer()
    if (mode !== 'full' || !sessionActive || locked) return
    if (!(seconds > 0)) return
    if (!usePlayer.getState().chromeVisible || overChromeRef.current) return
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      const state = usePlayer.getState()
      if (!state.chromeVisible || state.locked || overChromeRef.current) return
      usePlayer.setState({ chromeVisible: false })
    }, seconds * 1000)
  }, [mode, sessionActive, locked, seconds, clearTimer])

  // 显示状态 / 设置变化时重排计时器；隐藏或锁定时立即停止倒计时
  useEffect(() => {
    if (!chromeVisible || locked) clearTimer()
    else armTimer()
  }, [chromeVisible, locked, seconds, mode, sessionActive, armTimer, clearTimer])

  useEffect(() => () => clearTimer(), [clearTimer])

  const onMouseMove = useCallback(
    (event: ReactMouseEvent<HTMLElement>): void => {
      const state = usePlayer.getState()
      if (state.locked) return
      const enabled = (useApp.getState().settings['player.chromeAutoHideSeconds'] ?? 0) > 0
      if (!enabled || state.mode !== 'full') return
      const rect = event.currentTarget.getBoundingClientRect()
      if (rect.height <= 0) return
      const y = event.clientY - rect.top
      const inZone =
        (y >= 0 && y <= TOP_REVEAL_PX) ||
        (y >= rect.height - BOTTOM_REVEAL_PX && y <= rect.height)
      const target = event.target as Element | null
      const onChrome = Boolean(
        target && typeof target.closest === 'function' && target.closest(CHROME_SELECTOR)
      )
      overChromeRef.current = inZone || onChrome
      if (inZone) {
        clearTimer()
        if (!state.chromeVisible) state.pokeChrome()
        return
      }
      if (onChrome) {
        // 指针在栏位或弹出菜单上：保持显示，不启动倒计时
        clearTimer()
        return
      }
      // 指针在画面主体：已显示时重新计时；已隐藏时什么都不做
      if (state.chromeVisible) armTimer()
    },
    [armTimer, clearTimer]
  )

  const onMouseLeave = useCallback((): void => {
    overChromeRef.current = false
    if (usePlayer.getState().chromeVisible) armTimer()
    else clearTimer()
  }, [armTimer, clearTimer])

  return { onMouseMove, onMouseLeave }
}
