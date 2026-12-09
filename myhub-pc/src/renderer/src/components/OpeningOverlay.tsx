import { useEffect, useState } from 'react'
import { useApp } from '../store/app-store'

/** 快加载不闪遮罩：延迟一小段时间才显示 */
const SHOW_DELAY = 160
/** 兜底：任何一方没回报「已就绪」时也不让遮罩卡死 */
const SAFETY_MS = 30000

/**
 * 「正在打开」提示（PC-108）：点开文件后到真正出画面之间（远端取图/启动 mpv 可能数秒）
 * 给出明确的等待反馈；查看器/播放器就绪后由 `finishOpening()` 关闭。
 */
export function OpeningOverlay(): JSX.Element | null {
  const opening = useApp((state) => state.opening)
  const finishOpening = useApp((state) => state.finishOpening)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (!opening) {
      setVisible(false)
      return
    }
    const showTimer = window.setTimeout(() => setVisible(true), SHOW_DELAY)
    const safetyTimer = window.setTimeout(finishOpening, SAFETY_MS)
    return () => {
      window.clearTimeout(showTimer)
      window.clearTimeout(safetyTimer)
    }
  }, [opening, finishOpening])

  if (!opening || !visible) return null

  return (
    <div className="opening-mask" role="status" aria-live="polite">
      <div className="opening-card">
        <span className="spinner-ring" />
        <div className="opening-main">
          <div className="opening-name" title={opening.path}>
            {opening.name}
          </div>
          <div className="opening-hint">
            {opening.kind === 'media' ? '正在启动播放…' : '正在打开…'}
          </div>
        </div>
      </div>
    </div>
  )
}
