import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { Icon, type IconName } from '../lib/icons'

interface CoverProps {
  connId: string
  path: string
  size: number
  modTime: number
  icon: IconName
  iconSize?: number
}

/** 封面内存缓存（按连接 + 路径 + 指纹），失败也缓存 null 避免重复请求 */
const cache = new Map<string, string | null>()

/**
 * 封面组件（PC-102）：IntersectionObserver 懒加载，封面就绪前显示类型图标；
 * 封面请求绝不阻塞点击进入（加载失败保持占位）。
 */
export function Cover({
  connId,
  path,
  size,
  modTime,
  icon,
  iconSize = 34
}: CoverProps): JSX.Element {
  const key = `${connId}|${path}|${size}|${modTime}`
  const [url, setUrl] = useState<string | null>(() => cache.get(key) ?? null)
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const cached = cache.get(key)
    if (cached !== undefined) {
      setUrl(cached)
      return
    }
    const element = ref.current
    if (!element) return
    let disposed = false
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        void api.files
          .cover(connId, path, size, modTime)
          .then((outcome) => {
            const next = outcome.ok ? (outcome.data?.url ?? null) : null
            cache.set(key, next)
            if (!disposed) setUrl(next)
          })
          .catch(() => {
            cache.set(key, null)
          })
      },
      { rootMargin: '240px' }
    )
    observer.observe(element)
    return () => {
      disposed = true
      observer.disconnect()
    }
  }, [key, connId, path, size, modTime])

  return (
    <div className="cover-img" ref={ref}>
      {url ? (
        <img src={url} alt="" loading="lazy" draggable={false} />
      ) : (
        <Icon name={icon} size={iconSize} />
      )}
    </div>
  )
}
