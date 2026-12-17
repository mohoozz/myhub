/**
 * Tier B 重封装管线（§4.3.1 / PC-201）：
 * 视频 `-c:v copy`，音频按策略 copy 或转 AAC；输出 fragmented MP4（`frag_keyframe+empty_moov`）。
 * 通过回环 HTTP 输出到渲染层，天然按消费速度背压。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { StderrRingBuffer } from '../utils/stderr-buffer'
import { logger } from '../utils/logger'

export interface RemuxOptions {
  ffmpegPath: string
  sourceUrl: string
  /** 音频轨在音频流中的序号（`0:a:N`） */
  audioIndex: number
  hasAudio: boolean
  /** 不兼容时转 AAC */
  transcodeAudio: boolean
  audioOnly: boolean
  /** 历史进度：输入侧关键帧前置 seek */
  start: number
  signal?: AbortSignal
}

export interface RemuxProcess {
  child: ChildProcess
  stream: AsyncIterable<Uint8Array>
  contentType: string
  stderr: StderrRingBuffer
  kill: () => void
  exited: Promise<{ code: number | null; stderrTail: string[] }>
}

/** Tier B seek 关键帧前置量（§4.3.1 第 4 条） */
export const REMUX_SEEK_PREROLL = 2

export function buildRemuxArgs(options: RemuxOptions): string[] {
  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-fflags',
    '+genpts',
    '-analyzeduration',
    '10M',
    '-probesize',
    '10M'
  ]
  const seek = Math.max(0, options.start - REMUX_SEEK_PREROLL)
  if (seek > 0) {
    // 视频直通只能从目标之前的关键帧开始；音频转码默认精确 seek 会丢弃到目标时间为止的
    // 采样，导致音频内容比视频超前「目标 - 上一关键帧」的时长（Chromium 按连续音频
    // 播放，表现为持续音画不同步）。禁掉精确 seek，让音频也从同一关键帧起播。
    if (!options.audioOnly && options.hasAudio && options.transcodeAudio) {
      args.push('-noaccurate_seek')
    }
    args.push('-ss', seek.toFixed(3))
  }
  args.push('-i', options.sourceUrl)

  if (options.audioOnly) {
    args.push('-vn')
  } else {
    args.push('-map', '0:v:0', '-c:v', 'copy')
  }
  if (options.hasAudio) {
    args.push('-map', `0:a:${Math.max(0, options.audioIndex)}`)
    if (options.transcodeAudio) args.push('-c:a', 'aac', '-b:a', '192k')
    else args.push('-c:a', 'copy')
  } else {
    args.push('-an')
  }
  args.push(
    '-sn',
    '-dn',
    '-f',
    'mp4',
    // 管道输出不可回写：纯音频只在 EOF 才切分片，单分片 moof 过大时
    // ffmpeg 会把 moof 尺寸写成 0（Chromium 解码报错）。按 1s 定期切片，
    // 同时让首个可播分片尽快到达。
    '-frag_duration',
    '1000000',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-flush_packets',
    '1',
    'pipe:1'
  )
  return args
}

export function startRemux(options: RemuxOptions): RemuxProcess {
  const args = buildRemuxArgs(options)
  logger.info(
    'player',
    `Tier B 启动 ffmpeg（start=${options.start.toFixed(2)}s, audio=${options.audioIndex}）`
  )
  const child = spawn(options.ffmpegPath, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const stderr = new StderrRingBuffer()
  const tail: string[] = []

  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8')
    stderr.push(text)
    tail.push(text)
    if (tail.length > 40) tail.splice(0, tail.length - 40)
  })

  const kill = (): void => {
    if (child.exitCode !== null || child.killed) return
    try {
      child.kill('SIGKILL')
    } catch {
      // 进程可能已退出
    }
    if (process.platform === 'win32' && child.pid) {
      try {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        })
      } catch {
        // taskkill 失败时保留 kill 的结果
      }
    }
  }

  const exited = new Promise<{ code: number | null; stderrTail: string[] }>((resolve) => {
    child.once('error', (error) => {
      stderr.push(`spawn error: ${error.message}`)
      resolve({ code: -1, stderrTail: stderr.snapshot(60) })
    })
    child.once('close', (code) => {
      resolve({ code, stderrTail: stderr.snapshot(60) })
    })
  })

  options.signal?.addEventListener('abort', kill, { once: true })

  const stream = (async function* (): AsyncGenerator<Uint8Array> {
    const stdout = child.stdout
    if (!stdout) return
    try {
      for await (const chunk of stdout) {
        if (options.signal?.aborted) break
        yield chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBuffer)
      }
    } finally {
      // 消费端提前断开时立即回收进程
      options.signal?.removeEventListener('abort', kill)
    }
  })()

  return {
    child,
    stream,
    contentType: 'video/mp4',
    stderr,
    kill,
    exited
  }
}
