import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { waitDrain } from '@main/player/loopback-proxy'

function fakeResponse(): {
  res: ServerResponse
  emitter: EventEmitter
  state: { destroyed: boolean }
} {
  const emitter = new EventEmitter()
  const state = { destroyed: false }
  Object.defineProperty(emitter, 'destroyed', { get: () => state.destroyed })
  return { res: emitter as unknown as ServerResponse, emitter, state }
}

describe('waitDrain', () => {
  it('反复等 drain 不残留监听器（原来的 11 close/error listeners 告警）', async () => {
    const { res, emitter } = fakeResponse()
    const controller = new AbortController()
    for (let i = 0; i < 30; i += 1) {
      const pending = waitDrain(res, controller.signal)
      emitter.emit('drain')
      await pending
    }
    expect(emitter.listenerCount('drain')).toBe(0)
    expect(emitter.listenerCount('close')).toBe(0)
    expect(emitter.listenerCount('error')).toBe(0)
  })

  it('连接关闭时立即返回并摘除监听', async () => {
    const { res, emitter } = fakeResponse()
    const controller = new AbortController()
    const pending = waitDrain(res, controller.signal)
    emitter.emit('close')
    await pending
    expect(emitter.listenerCount('drain')).toBe(0)
    expect(emitter.listenerCount('close')).toBe(0)
  })

  it('已取消或已销毁的响应直接返回，不注册监听', async () => {
    const { res, emitter, state } = fakeResponse()
    const aborted = new AbortController()
    aborted.abort()
    await waitDrain(res, aborted.signal)
    state.destroyed = true
    await waitDrain(res, new AbortController().signal)
    expect(emitter.eventNames()).toHaveLength(0)
  })
})
