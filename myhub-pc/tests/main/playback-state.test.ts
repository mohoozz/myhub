import { describe, expect, it } from 'vitest'
import { PlaybackStateMachine } from '@main/player/playback-state'

function started(duration = 100): PlaybackStateMachine {
  const machine = new PlaybackStateMachine()
  machine.start('session-1', 'A', 'html5')
  machine.setReadyInfo(duration)
  return machine
}

describe('PlaybackStateMachine', () => {
  it('起播 → playing，并有 sessionId / engine', () => {
    const machine = started()
    expect(machine.snapshot().phase).toBe('starting')
    const state = machine.report('playing', { currentTime: 0 })
    expect(state.phase).toBe('playing')
    expect(state.sessionId).toBe('session-1')
    expect(state.engine).toBe('html5')
    expect(state.tier).toBe('A')
  })

  it('未缓冲 seek：先 buffering，主动暂停回报被抑制', () => {
    const machine = started()
    machine.report('playing', { currentTime: 0 })
    const plan = machine.beginSeek(50, 10, 1000)
    expect(plan.pauseFirst).toBe(true)
    expect(machine.snapshot().phase).toBe('buffering')
    // 先 pause 再 seek 的暂停回报不能把菊花关掉
    expect(machine.report('pause', { currentTime: 50 }, 1100).phase).toBe('buffering')
    machine.report('seeked', { currentTime: 50 }, 1200)
    expect(machine.report('playing', { currentTime: 50 }, 1300).phase).toBe('playing')
  })

  it('后退 seek 等新时间轴位置，旧的大位置不算到达', () => {
    const machine = started()
    machine.report('playing', { currentTime: 80 }, 1000)
    machine.report('seeking', { currentTime: 20 }, 1100)
    expect(machine.snapshot().seekTarget).toBe(20)
    // 引擎仍回调旧位置：不能判定到达
    expect(machine.report('time', { currentTime: 82 }, 1300).seekTarget).toBe(20)
    // 落到目标附近才算到达
    expect(machine.report('time', { currentTime: 20.5 }, 1400).seekTarget).toBeNull()
  })

  it('8s seek 看门狗解除吸附并恢复播放', () => {
    const machine = started()
    machine.report('playing', { currentTime: 0 }, 1000)
    machine.beginSeek(60, 5, 1000)
    const result = machine.tick(1000 + 8001, 60)
    expect(result.actions).toContain('clear-seek')
    expect(result.warning).toBeTruthy()
    expect(result.state.seekTarget).toBeNull()
    expect(result.state.phase).toBe('playing')
  })

  it('结束后晚到的 buffering / paused 一律归一为 ended', () => {
    const machine = started()
    machine.report('playing', { currentTime: 90 }, 1000)
    expect(machine.report('ended', { currentTime: 100 }, 1100).phase).toBe('ended')
    expect(machine.report('buffering', {}, 1200).phase).toBe('ended')
    expect(machine.report('pause', {}, 1300).phase).toBe('ended')
  })

  it('播完再播：位置归零的 playing 解除 ended 锁定', () => {
    const machine = started()
    machine.report('ended', { currentTime: 100 }, 1000)
    const replay = machine.report('playing', { currentTime: 0 }, 1100)
    expect(replay.phase).toBe('playing')
    expect(replay.ended).toBe(false)
  })

  it('时间在推进但状态仍 buffering → 自愈为 playing', () => {
    const machine = started()
    machine.report('playing', { currentTime: 10 }, 1000)
    machine.report('buffering', { currentTime: 10 }, 1000)
    const result = machine.tick(1600, 11)
    expect(result.state.phase).toBe('playing')
    expect(result.warning).toBeTruthy()
    expect(result.actions).toContain('resume-play')
  })

  it('暂停中拖进度：seeked 后回到 paused，菊花不常驻', () => {
    const machine = started()
    machine.report('playing', { currentTime: 10 }, 1000)
    machine.report('pause', { currentTime: 10 }, 1100)
    expect(machine.snapshot().phase).toBe('paused')
    machine.beginSeek(60, 20, 1200)
    expect(machine.snapshot().phase).toBe('buffering')
    const afterSeeked = machine.report('seeked', { currentTime: 60 }, 1400)
    expect(afterSeeked.phase).toBe('paused')
    expect(afterSeeked.seekTarget).toBeNull()
  })

  it('缓冲中用户主动暂停 → paused（不残留菊花）', () => {
    const machine = started()
    machine.report('playing', { currentTime: 10 }, 1000)
    machine.report('buffering', { currentTime: 10 }, 1100)
    expect(machine.report('pause', { currentTime: 10 }, 1200).phase).toBe('paused')
  })

  it('error 快照带错误信息', () => {
    const machine = started()
    const state = machine.setError('解码失败', 'stderr tail')
    expect(state.phase).toBe('error')
    expect(state.error?.message).toBe('解码失败')
    expect(state.error?.detail).toBe('stderr tail')
  })
})
