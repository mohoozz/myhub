import { usePlayer } from '../store/player-store'

/** 正在播放 → `connId|path`；暂停 / 播完 / 无会话返回 null（§14.3 三竖条指示） */
export function usePlayingKey(): string | null {
  return usePlayer((state) => {
    const phase = state.status?.phase
    const session = state.session
    if (!session || !phase) return null
    if (phase !== 'playing' && phase !== 'starting' && phase !== 'buffering') return null
    if (state.status?.ended) return null
    return `${session.connId}|${session.path}`
  })
}

export function playingKeyOf(connId: string, path: string): string {
  return `${connId}|${path}`
}

/** 行内 / 卡片尾部的播放指示：三竖条均衡器动画 */
export function PlayingBars(): JSX.Element {
  return (
    <span className="playing-bars" role="img" aria-label="正在播放" title="正在播放">
      <i />
      <i />
      <i />
    </span>
  )
}
