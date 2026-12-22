import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlayerSession, PlayerState } from '@shared/player'

interface ProgressPayload {
  currentTime: number
  duration: number
  percent: number
  finished: boolean
}

const h = vi.hoisted(() => {
  const handlers = new Map<string, Set<(payload: unknown) => void>>()
  const progress: ProgressPayload[] = []
  const appSettings: Record<string, unknown> = {
    'player.closeOnEnded': true,
    'player.startFullscreen': false,
    'player.exitFullscreenToMini': false,
    'player.lastMode': 'full',
    'player.volume': 1,
    'player.muted': false,
    'player.defaultSpeed': 1
  }
  const useApp = {
    getState: () => ({
      ready: false,
      settings: appSettings,
      setSetting: async () => undefined,
      toast: () => undefined
    }),
    subscribe: () => () => undefined
  }
  const api = {
    player: {
      progress: async (value: ProgressPayload) => {
        progress.push(value)
      },
      close: async () => undefined,
      exitFloat: async () => undefined,
      setFullscreen: async () => undefined,
      setVolume: async () => undefined,
      setSpeed: async () => undefined,
      setPaused: async () => undefined,
      report: async () => ({ ok: true, data: undefined }),
      seek: async () => ({ ok: true, data: { tier: 'A' } }),
      fonts: async () => ({ ok: true, data: { url: '', fonts: [] } }),
      readSubtitle: async () => ({ ok: true, data: { cues: [], fonts: [] } })
    },
    on: (channel: string, listener: (payload: unknown) => void) => {
      let set = handlers.get(channel)
      if (!set) {
        set = new Set()
        handlers.set(channel, set)
      }
      set.add(listener)
      return () => set?.delete(listener)
    }
  }
  return { handlers, progress, appSettings, useApp, api }
})

vi.mock('../../src/renderer/src/lib/api', () => ({
  api: h.api,
  errorText: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  unwrap: (outcome: { ok: boolean; data?: unknown }) => {
    if (outcome.ok) return outcome.data
    throw new Error('ipc error')
  }
}))

vi.mock('../../src/renderer/src/store/app-store', () => ({ useApp: h.useApp }))

import {
  initPlayerBridge,
  setVideoElement,
  usePlayer
} from '../../src/renderer/src/store/player-store'

function fakeVideo(init: { ended?: boolean; paused?: boolean } = {}): HTMLVideoElement {
  return {
    ended: init.ended ?? false,
    paused: init.paused ?? true,
    currentTime: 0,
    volume: 1,
    muted: false,
    playbackRate: 1,
    buffered: { length: 0, end: () => 0 },
    play: async () => undefined,
    pause: () => undefined
  } as unknown as HTMLVideoElement
}

function makeSession(id: string, duration: number): PlayerSession {
  return {
    id,
    connId: 'conn-1',
    path: `/video/${id}.mp4`,
    name: `${id}.mp4`,
    mediaType: 'video',
    tier: 'A',
    engine: 'html5',
    sourceUrl: `http://127.0.0.1:1/${id}`,
    remuxUrl: null,
    mime: 'video/mp4',
    duration,
    size: 1024,
    fingerprint: 'fp',
    startAt: 0,
    title: id,
    probe: {
      duration,
      source: 'ffprobe',
      video: [],
      audio: [],
      subtitle: []
    } as unknown as PlayerSession['probe'],
    audioTracks: [],
    subtitleTracks: [],
    audioTrack: 0,
    audioOnly: false,
    next: null
  }
}

function makeStatus(
  sessionId: string,
  phase: PlayerState['phase'],
  currentTime: number,
  duration: number,
  ended: boolean
): PlayerState {
  return {
    sessionId,
    phase,
    engine: 'html5',
    tier: 'A',
    currentTime,
    duration,
    bufferedEnd: duration,
    rate: 1,
    seekTarget: null,
    ended
  }
}

function emit(channel: string, payload: unknown): void {
  for (const listener of h.handlers.get(channel) ?? []) listener(payload)
}

describe('player-store 进度落盘', () => {
  beforeAll(() => {
    initPlayerBridge({ mediaSession: false })
  })

  beforeEach(() => {
    h.progress.length = 0
    h.appSettings['player.closeOnEnded'] = true
    setVideoElement(fakeVideo())
    usePlayer.setState({
      session: null,
      status: null,
      time: 0,
      duration: 0,
      bufferedEnd: 0,
      floating: false,
      fullscreen: false,
      busy: false,
      locked: false,
      chromeVisible: true,
      nextDismissed: false,
      mode: 'full',
      desiredPlay: false,
      seekPending: false,
      pendingResume: false,
      seekPreview: null,
      error: null
    })
  })

  it('播完自动关闭时按主进程 ended 位置写入已完成进度', async () => {
    const session = makeSession('ended-normal', 62.2)
    usePlayer.getState().adoptSession(session)
    usePlayer.setState({ time: 62.2, duration: 62.2 })
    h.progress.length = 0

    emit('evt:player-state', makeStatus('ended-normal', 'ended', 62.2, 62.2, true))
    await Promise.resolve()

    expect(h.progress).toContainEqual({
      currentTime: 62.2,
      duration: 62.2,
      percent: 1,
      finished: true
    })
    expect(usePlayer.getState().session).toBeNull()
  })

  it('渲染层 time 滞后为 0 时，ended 关闭仍以主进程位置记为已完成，不覆盖成 0', async () => {
    const session = makeSession('ended-stale', 62.2)
    usePlayer.getState().adoptSession(session)
    usePlayer.setState({ time: 0, duration: 62.2 })
    h.progress.length = 0

    emit('evt:player-state', makeStatus('ended-stale', 'ended', 62.2, 62.2, true))
    await Promise.resolve()

    expect(h.progress.some((item) => item.currentTime === 0)).toBe(false)
    expect(h.progress).toContainEqual({
      currentTime: 62.2,
      duration: 62.2,
      percent: 1,
      finished: true
    })
  })

  it('未结束时手动关闭保存当前播放进度而非已完成', async () => {
    const session = makeSession('manual-close', 84.066625)
    usePlayer.getState().adoptSession(session)
    usePlayer.setState({
      time: 26.227274,
      duration: 84.066625,
      status: makeStatus('manual-close', 'playing', 26.227274, 84.066625, false)
    })
    h.progress.length = 0

    await usePlayer.getState().close()

    expect(h.progress).toHaveLength(1)
    expect(h.progress[0]).toMatchObject({
      currentTime: 26.227274,
      duration: 84.066625,
      finished: false
    })
  })

  it('播完再播（togglePlay）仍先归零并复位进度为未完成', () => {
    const video = fakeVideo({ ended: true, paused: true })
    setVideoElement(video)
    const session = makeSession('replay', 62.2)
    usePlayer.getState().adoptSession(session)
    usePlayer.setState({
      time: 62.2,
      duration: 62.2,
      status: makeStatus('replay', 'ended', 62.2, 62.2, true)
    })
    h.progress.length = 0

    usePlayer.getState().togglePlay()

    expect(video.currentTime).toBe(0)
    expect(usePlayer.getState().time).toBe(0)
    expect(h.progress).toContainEqual({
      currentTime: 0,
      duration: 62.2,
      percent: 0,
      finished: false
    })
  })

  it('长按方向键自动重复时累积目标，停键 200ms 后才合并下发一次 seek', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', globalThis)
    const seek = vi.spyOn(h.api.player, 'seek')
    const session = makeSession('seek-repeat', 600)
    usePlayer.getState().adoptSession(session)
    usePlayer.setState({ time: 100, duration: 600 })

    try {
      // 首次按下立即 seek
      usePlayer.getState().seekBy(10)
      expect(seek).toHaveBeenCalledTimes(1)
      expect(seek).toHaveBeenLastCalledWith(110)

      // 自动重复只累积预览，不逐次触发加载
      usePlayer.getState().seekBy(10, true)
      usePlayer.getState().seekBy(10, true)
      usePlayer.getState().seekBy(10, true)
      expect(seek).toHaveBeenCalledTimes(1)
      expect(usePlayer.getState().seekPreview).toBe(140)

      vi.advanceTimersByTime(199)
      expect(seek).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1)
      expect(seek).toHaveBeenCalledTimes(2)
      expect(seek).toHaveBeenLastCalledWith(140)
      expect(usePlayer.getState().time).toBe(140)
      expect(usePlayer.getState().seekPreview).toBeNull()
    } finally {
      await Promise.resolve()
      await Promise.resolve()
      vi.advanceTimersByTime(1000)
      seek.mockRestore()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('长按累积后的下一次按键会接着合并目标立即跳转', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', globalThis)
    const seek = vi.spyOn(h.api.player, 'seek')
    const session = makeSession('seek-repeat-tap', 600)
    usePlayer.getState().adoptSession(session)
    usePlayer.setState({ time: 100, duration: 600 })

    try {
      usePlayer.getState().seekBy(10)
      usePlayer.getState().seekBy(10, true)
      usePlayer.getState().seekBy(10, true)
      expect(usePlayer.getState().seekPreview).toBe(130)
      expect(seek).toHaveBeenCalledTimes(1)

      // 合并窗口内再次按下：直接跳到累积后的目标（130 + 10）
      usePlayer.getState().seekBy(10)
      expect(seek).toHaveBeenCalledTimes(2)
      expect(seek).toHaveBeenLastCalledWith(140)
      vi.advanceTimersByTime(500)
      expect(seek).toHaveBeenCalledTimes(2)
    } finally {
      await Promise.resolve()
      await Promise.resolve()
      vi.advanceTimersByTime(1000)
      seek.mockRestore()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})
