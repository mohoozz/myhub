import { useEffect, useRef, useState } from 'react'
import { COVER_FAIL_COOLDOWN_MS } from '@shared/constants'
import { api } from '../lib/api'
import { Icon, type IconName } from '../lib/icons'
import { useApp } from '../store/app-store'

interface CoverProps {
  connId: string
  path: string
  size: number
  modTime: number
  icon: IconName
  iconSize?: number
}

interface CoverEntry {
  url: string | null
  at: number
}

/** 封面内存缓存（按连接 + 路径 + 指纹）；失败仅作短期占位，冷却后重试 */
const cache = new Map<string, CoverEntry>()

function cachedEntry(key: string): CoverEntry | null {
  const entry = cache.get(key)
  if (!entry) return null
  if (entry.url === null && Date.now() - entry.at >= COVER_FAIL_COOLDOWN_MS) {
    // 失败冷却到期：丢弃占位结果，允许重新请求
    cache.delete(key)
    return null
  }
  return entry
}

/**
 * 封面组件（PC-102）：IntersectionObserver 懒加载，封面就绪前显示类型图标；
 * 封面请求绝不阻塞点击进入（失败保持占位，30s 冷却后自动重试）。
 * 关闭「加载封面」设置时不发任何请求，只显示类型图标。
 */
export function Cover({
  connId,
  path,
  size,
  modTime,
  icon,
  iconSize = 34
}: CoverProps): JSX.Element {
  // 按当前显示器像素比解码：拖到另一块屏（缩放变化）后自动重新按新 dpr 取封面
  const dpr = useApp((state) => state.dpr)
  const loadCovers = useApp((state) => state.settings['browse.loadCovers'])
  const decodeSize = Math.max(size, Math.round(size * dpr))
  const key = `${connId}|${path}|${decodeSize}|${modTime}`
  const initial = cachedEntry(key)
  const [url, setUrl] = useState<string | null>(initial?.url ?? null)
  const [attempt, setAttempt] = useState(0)
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!loadCovers) return
    const cached = cachedEntry(key)
    if (cached) {
      setUrl(cached.url)
      return
    }
    const element = ref.current
    if (!element) return
    let disposed = false
    let retryTimer: number | null = null
    const scheduleRetry = (): void => {
      if (disposed) return
      retryTimer = window.setTimeout(() => {
        if (!disposed) setAttempt((value) => value + 1)
      }, COVER_FAIL_COOLDOWN_MS)
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        void api.files
          .cover(connId, path, decodeSize, modTime)
          .then((outcome) => {
            const next = outcome.ok ? (outcome.data?.url ?? null) : null
            cache.set(key, { url: next, at: Date.now() })
            if (disposed) return
            setUrl(next)
            if (!next) scheduleRetry()
          })
          .catch(() => {
            cache.set(key, { url: null, at: Date.now() })
            if (!disposed) scheduleRetry()
          })
      },
      { rootMargin: '240px' }
    )
    observer.observe(element)
    return () => {
      disposed = true
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      observer.disconnect()
    }
  }, [loadCovers, key, connId, path, decodeSize, modTime, attempt])

  return (
    <div className="cover-img" ref={ref}>
      {loadCovers && url ? (
        <img src={url} alt="" loading="lazy" draggable={false} />
      ) : (
        <Icon name={icon} size={iconSize} />
      )}
    </div>
  )
}
