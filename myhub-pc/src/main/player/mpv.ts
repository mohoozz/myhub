/**
 * Tier C：mpv 原生窗口桥（§4.3.2 / PC-201）。
 * 无边框 + 置顶 + `--input-ipc-server`；由主进程窗口几何跟随，
 * 渲染层只负责叠加控制层与媒体信息。C 层仅作兼容兜底。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { connect, type Socket } from 'node:net'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { WindowBounds } from '@shared/types'
import { StderrRingBuffer } from '../utils/stderr-buffer'
import { logger } from '../utils/logger'

export interface MpvOptions {
  mpvPath: string
  sourceUrl: string
  start: number
  audioOnly: boolean
  bounds: WindowBounds
  volume: number
  onTime?: (seconds: number, duration: number) => void
  onExit?: (code: number | null) => void
}

function ipcPath(): string {
  const id = randomBytes(8).toString('hex')
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\myhub-mpv-${id}`
    : join(tmpdir(), `myhub-mpv-${id}.sock`)
}

function geometryOf(bounds: WindowBounds): string {
  const width = Math.max(160, Math.round(bounds.width))
  const height = Math.max(90, Math.round(bounds.height))
  const x = Math.round(bounds.x ?? 0)
  const y = Math.round(bounds.y ?? 0)
  return `${width}x${height}+${x}+${y}`
}

export class MpvBridge {
  private child: ChildProcess | null = null
  private socket: Socket | null = null
  private readonly pipePath = ipcPath()
  private readonly stderr = new StderrRingBuffer()
  private timer: NodeJS.Timeout | null = null
  private pending = ''
  private killed = false

  constructor(private readonly options: MpvOptions) {}

  get running(): boolean {
    return this.child !== null && !this.killed
  }

  get stderrTail(): string[] {
    return this.stderr.snapshot(40)
  }

  async start(): Promise<void> {
    if (!this.options.audioOnly) {
      this.child = spawn(
        this.options.mpvPath,
        [
          '--no-config',
          '--no-border',
          '--ontop',
          ...(process.platform === 'win32' ? ['--no-focus-on-open'] : []),
          '--no-osc',
          '--no-input-default-bindings',
          '--no-terminal',
          '--really-quiet',
          '--keep-open=no',
          `--input-ipc-server=${this.pipePath}`,
          `--geometry=${geometryOf(this.options.bounds)}`,
          `--volume=${Math.round(this.options.volume * 100)}`,
          ...(this.options.audioOnly ? ['--no-video'] : []),
          ...(this.options.start > 0 ? [`--start=${this.options.start.toFixed(2)}`] : []),
          this.options.sourceUrl
        ],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
      )
    } else {
      this.child = spawn(
        this.options.mpvPath,
        [
          '--no-config',
          '--no-video',
          '--no-terminal',
          '--really-quiet',
          '--no-osc',
          ...(process.platform === 'win32' ? ['--no-focus-on-open'] : []),
          '--no-input-default-bindings',
          `--input-ipc-server=${this.pipePath}`,
          `--volume=${Math.round(this.options.volume * 100)}`,
          ...(this.options.start > 0 ? [`--start=${this.options.start.toFixed(2)}`] : []),
          this.options.sourceUrl
        ],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
      )
    }

    this.child.stderr?.on('data', (chunk: Buffer) => this.stderr.push(chunk.toString('utf8')))
    this.child.once('exit', (code) => {
      this.killed = true
      this.stopPolling()
      this.options.onExit?.(code)
    })
    this.child.once('error', (error) => {
      logger.warn('player', `mpv 启动失败：${error.message}`)
      this.killed = true
    })

    await this.connectIpc()
    this.startPolling()
  }

  private connectIpc(attempt = 0): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.pipePath)
      socket.setEncoding('utf8')
      socket.once('connect', () => {
        this.socket = socket
        resolve()
      })
      socket.once('error', (error) => {
        socket.destroy()
        if (attempt < 20) {
          setTimeout(() => {
            this.connectIpc(attempt + 1).then(resolve, reject)
          }, 100)
          return
        }
        reject(error)
      })
      socket.on('data', (chunk: string) => {
        this.pending += chunk
        let index = this.pending.indexOf('\n')
        while (index >= 0) {
          const line = this.pending.slice(0, index).trim()
          this.pending = this.pending.slice(index + 1)
          if (line) this.onLine(line)
          index = this.pending.indexOf('\n')
        }
      })
    })
  }

  private onLine(line: string): void {
    try {
      const message = JSON.parse(line) as {
        event?: string
        name?: string
        data?: unknown
        error?: string
      }
      if (message.event === 'property-change' && message.name === 'time-pos') {
        const time = Number(message.data)
        if (Number.isFinite(time)) this.options.onTime?.(time, this.duration)
      }
      if (message.event === 'property-change' && message.name === 'duration') {
        const duration = Number(message.data)
        if (Number.isFinite(duration) && duration > 0) this.duration = duration
      }
    } catch {
      // mpv 偶发非 JSON 行忽略
    }
  }

  private duration = 0

  private send(command: unknown[]): void {
    if (!this.socket || this.socket.destroyed) return
    this.socket.write(`${JSON.stringify({ command })}\n`)
  }

  private startPolling(): void {
    this.stopPolling()
    this.send(['observe_property', 1, 'time-pos'])
    this.send(['observe_property', 2, 'duration'])
    this.timer = setInterval(() => this.send(['get_property', 'time-pos']), 500)
    this.timer.unref?.()
  }

  private stopPolling(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  setBounds(bounds: WindowBounds): void {
    this.send(['set_property', 'geometry', geometryOf(bounds)])
  }

  setPaused(paused: boolean): void {
    this.send(['set_property', 'pause', paused])
  }

  seek(seconds: number): void {
    this.send(['seek', Math.max(0, seconds), 'absolute', 'exact'])
  }

  setSpeed(rate: number): void {
    this.send(['set_property', 'speed', rate])
  }

  setVolume(volume: number): void {
    this.send(['set_property', 'volume', Math.round(volume * 100)])
  }

  setAudioTrack(id: number): void {
    this.send(['set_property', 'aid', id])
  }

  setSubtitleTrack(id: number | 'no'): void {
    this.send(['set_property', 'sid', id])
  }

  screenshot(path: string): void {
    this.send(['screenshot-to-file', path, 'video'])
  }

  kill(): void {
    if (this.killed) return
    this.killed = true
    this.stopPolling()
    this.socket?.destroy()
    this.socket = null
    try {
      this.child?.kill('SIGKILL')
    } catch {
      // 已退出
    }
    if (process.platform === 'win32' && this.child?.pid) {
      try {
        spawn('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        })
      } catch {
        // 忽略 taskkill 失败
      }
    }
  }
}
