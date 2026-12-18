/**
 * PlaybackStateMachine（§4.1 / §4.7 / PC-709）：
 * - 统一状态机：idle → probing → starting → playing ↔ paused / buffering → ended / error；
 * - `didReachEnd` 锁定：结束后晚到的 buffering/paused/ready 一律归一为 ended；
 * - seek 吸附：未缓冲 seek 先停帧、抑制主动暂停回报、8s 看门狗；
 * - 引擎无关自愈：时间在推进但状态仍为 loading/buffering 时纠正为 playing。
 * 纯逻辑（时间由调用方传入），便于单测。
 */
import type {
  PlayerEngineKind,
  PlayerPhase,
  PlayerReportKind,
  PlayerState,
  PlayerTier
} from '@shared/player'

export interface SeekPlan {
  /** 目标超出已缓冲区间，需要先 pause 停帧 */
  pauseFirst: boolean
  target: number
}

export interface TickResult {
  state: PlayerState
  /** 需要主进程下发的纠正动作 */
  actions: Array<'resume-play' | 'clear-seek'>
  warning?: string
}

const SEEK_WATCHDOG_MS = 8000
const TIME_ADVANCE_WINDOW_MS = 2000
const TIME_ADVANCE_MAX_DELTA = 1.5
const SEEK_REACH_TOLERANCE = 1.5

export class PlaybackStateMachine {
  private sessionId: string | null = null
  private phase: PlayerPhase = 'idle'
  private engine: PlayerEngineKind | null = null
  private tier: PlayerTier | null = null
  private currentTime = 0
  private duration = 0
  private bufferedEnd = 0
  private rate = 1
  private seekTarget: number | null = null
  private seekStartedAt = 0
  private pausedBySeek = false
  /** seek 发起前用户就是暂停态：到达目标后回到 paused，而不是一直停在 buffering */
  private pausedBeforeSeek = false
  private didReachEnd = false
  private lastTime = 0
  private lastTimeAt = 0
  /** 上一次 tick 观察到的时间：自愈判断以此推进，避免与 report 写入的 lastTime 恒等 */
  private lastTickTime = 0
  private error: PlayerState['error']
  private warning: string | undefined

  start(sessionId: string, tier: PlayerTier, engine: PlayerEngineKind): void {
    this.sessionId = sessionId
    this.tier = tier
    this.engine = engine
    this.phase = 'probing'
    this.currentTime = 0
    this.duration = 0
    this.bufferedEnd = 0
    this.rate = 1
    this.seekTarget = null
    this.pausedBySeek = false
    this.pausedBeforeSeek = false
    this.didReachEnd = false
    this.lastTime = 0
    this.lastTimeAt = 0
    this.lastTickTime = 0
    this.error = undefined
    this.warning = undefined
  }

  setReadyInfo(duration: number): void {
    if (duration > 0) this.duration = duration
    if (this.phase === 'probing') this.phase = 'starting'
  }

  setWarning(warning?: string): void {
    this.warning = warning
  }

  setEngine(engine: PlayerEngineKind): void {
    this.engine = engine
    // 换引擎后旧引擎的迟到事件不再影响新引擎
    this.lastTimeAt = 0
    this.lastTime = 0
  }

  setTier(tier: PlayerTier): void {
    this.tier = tier
  }

  beginSeek(target: number, bufferedEnd: number, now: number): SeekPlan {
    const clamped = Math.max(0, target)
    const pauseFirst = clamped > bufferedEnd || this.phase === 'buffering'
    this.seekTarget = clamped
    this.seekStartedAt = now
    this.pausedBySeek = pauseFirst
    this.pausedBeforeSeek = this.phase === 'paused'
    if (pauseFirst) this.phase = 'buffering'
    return { pauseFirst, target: clamped }
  }

  /** 用户主动播放 / 暂停：作废 seek 等待与结束锁定 */
  userPlay(): void {
    this.didReachEnd = false
    this.seekTarget = null
    this.pausedBySeek = false
    this.pausedBeforeSeek = false
    this.phase = 'playing'
  }

  userPause(): void {
    this.seekTarget = null
    this.pausedBySeek = false
    this.pausedBeforeSeek = false
    this.phase = 'paused'
  }

  /** 主进程统一上报出口 */
  report(
    kind: PlayerReportKind,
    payload: { currentTime?: number; duration?: number; bufferedEnd?: number; rate?: number } = {},
    now = Date.now()
  ): PlayerState {
    if (payload.duration !== undefined && payload.duration > 0) this.duration = payload.duration
    if (payload.bufferedEnd !== undefined) this.bufferedEnd = Math.max(0, payload.bufferedEnd)
    if (payload.rate !== undefined && payload.rate > 0) this.rate = payload.rate
    const time = payload.currentTime
    if (time !== undefined && Number.isFinite(time)) {
      this.currentTime = Math.max(0, time)
      this.lastTime = this.currentTime
      this.lastTimeAt = now
    }

    switch (kind) {
      case 'time':
        this.checkSeekReached(now)
        break
      case 'seeking':
        // 反向 seek / 重播归零解除结束锁定（§4.7）
        if (this.didReachEnd && time !== undefined && time < this.duration - 1) {
          this.didReachEnd = false
        }
        if (this.seekTarget === null) {
          this.seekTarget = this.currentTime
          this.seekStartedAt = now
          this.pausedBeforeSeek = this.phase === 'paused'
        }
        this.phase = 'buffering'
        break
      case 'seeked':
        this.seekTarget = null
        this.pausedBySeek = false
        // 暂停中拖进度：没有后续 playing 事件，必须回到 paused，否则菊花常驻
        if (this.didReachEnd) this.phase = 'ended'
        else if (this.pausedBeforeSeek) this.phase = 'paused'
        this.pausedBeforeSeek = false
        break
      case 'waiting':
      case 'buffering':
        if (this.didReachEnd) this.phase = 'ended'
        else this.phase = 'buffering'
        break
      case 'ready':
        if (this.didReachEnd) this.phase = 'ended'
        else if (this.seekTarget !== null) this.phase = 'buffering'
        else if (this.phase !== 'playing') this.phase = 'starting'
        break
      case 'playing':
        if (this.didReachEnd) {
          // 播完再播：位置已归零（或回到结尾之前）则解除锁定
          if (time !== undefined && time < this.duration - 1) {
            this.didReachEnd = false
            this.phase = 'playing'
          } else {
            this.phase = 'ended'
          }
        } else if (
          this.seekTarget !== null &&
          Math.abs(this.currentTime - this.seekTarget) > SEEK_REACH_TOLERANCE
        ) {
          this.phase = 'buffering'
        } else {
          this.phase = 'playing'
          this.seekTarget = null
          this.pausedBySeek = false
          this.pausedBeforeSeek = false
        }
        break
      case 'pause':
        // 仅抑制“为 seek 主动暂停”期间的 pause 回报；用户自己暂停（含缓冲中暂停）必须落到 paused
        if (this.seekTarget !== null) break
        this.phase = this.didReachEnd ? 'ended' : 'paused'
        break
      case 'ended':
        this.didReachEnd = true
        this.phase = 'ended'
        break
      case 'error':
        this.phase = 'error'
        break
      default:
        break
    }
    return this.snapshot()
  }

  private checkSeekReached(now: number): void {
    const target = this.seekTarget
    if (target === null) return
    if (now - this.seekStartedAt < 60) return
    // 后退 seek 时引擎仍可能回调旧的大位置；必须落在目标附近才算到达
    if (this.currentTime < target - SEEK_REACH_TOLERANCE) return
    if (this.currentTime > target + SEEK_REACH_TOLERANCE) return
    this.seekTarget = null
    this.phase = this.pausedBeforeSeek ? 'paused' : this.pausedBySeek ? 'buffering' : 'playing'
    this.pausedBySeek = false
    this.pausedBeforeSeek = false
  }

  setError(message: string, detail?: string): PlayerState {
    this.phase = 'error'
    this.error = { message, ...(detail ? { detail } : {}) }
    return this.snapshot()
  }

  /** 周期调用：seek 看门狗 + 时间推进自愈 */
  tick(now: number, currentTime: number): TickResult {
    const actions: TickResult['actions'] = []
    let warning: string | undefined

    if (this.seekTarget !== null && now - this.seekStartedAt > SEEK_WATCHDOG_MS) {
      this.seekTarget = null
      this.pausedBySeek = false
      const wasPaused = this.pausedBeforeSeek
      this.pausedBeforeSeek = false
      if (wasPaused) {
        this.phase = 'paused'
        actions.push('clear-seek')
        warning = 'seek 看门狗超时，已解除吸附（保持暂停）'
      } else {
        this.phase = 'playing'
        actions.push('clear-seek', 'resume-play')
        warning = 'seek 看门狗超时，已解除吸附并恢复播放'
      }
    }

    if (currentTime > 0) {
      this.currentTime = currentTime
    }

    const loading = this.phase === 'buffering' || this.phase === 'starting'
    const loadingPhase = this.phase
    const baseline = this.lastTickTime > 0 ? this.lastTickTime : this.lastTime
    if (
      loading &&
      this.seekTarget === null &&
      this.lastTimeAt > 0 &&
      now - this.lastTimeAt <= TIME_ADVANCE_WINDOW_MS &&
      currentTime > baseline &&
      currentTime - baseline <= TIME_ADVANCE_MAX_DELTA
    ) {
      this.phase = 'playing'
      actions.push('resume-play')
      warning = `时间在推进但状态仍为 ${loadingPhase}，已纠正为 playing`
    }
    this.lastTime = currentTime
    this.lastTimeAt = now
    this.lastTickTime = currentTime

    return {
      state: this.snapshot(),
      actions,
      ...(warning ? { warning } : {})
    }
  }

  snapshot(): PlayerState {
    return {
      sessionId: this.sessionId,
      phase: this.phase,
      engine: this.engine,
      tier: this.tier,
      currentTime: this.currentTime,
      duration: this.duration,
      bufferedEnd: this.bufferedEnd,
      rate: this.rate,
      seekTarget: this.seekTarget,
      ended: this.didReachEnd,
      ...(this.error ? { error: this.error } : {}),
      ...(this.warning ? { warning: this.warning } : {})
    }
  }

  get phaseNow(): PlayerPhase {
    return this.phase
  }

  get ended(): boolean {
    return this.didReachEnd
  }
}
