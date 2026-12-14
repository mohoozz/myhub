import type { CSSProperties } from 'react'
import { useApp } from '../store/app-store'

export type ProgressIndicatorStyle = 'bar' | 'ring'

/** 进度指示方式（设置：显示 → 进度显示），默认按文件总长填充整块背景 */
export function useProgressStyle(): ProgressIndicatorStyle {
  return useApp((state) => state.settings['reading.progressStyle'])
}

function clampPercent(percent: number, finished: boolean): number {
  if (finished) return 1
  const value = Number(percent)
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

/**
 * 以整块背景作为进度条：返回 CSS 变量 `--p`（已读百分比）。
 * 线性渐变在 app.css 的 `.gcard` / `.list .lrow` 里统一拼装。
 */
export function progressFillStyle(percent: number, finished = false): CSSProperties {
  return { '--p': `${clampPercent(percent, finished) * 100}%` } as CSSProperties
}

/** 环形进度：旧版样式，仍可在设置里选回 */
export function ProgressRing({
  percent,
  finished = false,
  size = 20
}: {
  percent: number
  finished?: boolean
  size?: number
}): JSX.Element {
  const radius = 9
  const circumference = 2 * Math.PI * radius
  const clamped = clampPercent(percent, finished)
  return (
    <svg
      className={finished ? 'ring on' : 'ring'}
      style={{ width: size, height: size }}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <circle className="bg" cx="12" cy="12" r={radius} />
      <circle
        className="fg"
        cx="12"
        cy="12"
        r={radius}
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - clamped)}
      />
    </svg>
  )
}
