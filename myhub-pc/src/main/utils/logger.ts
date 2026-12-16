import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import type { LogEntry, LogLevel } from '@shared/types'

/** 单文件上限：超过即截断并留痕（§1.5） */
const MAX_FILE_BYTES = 8 * 1024 * 1024
const KEEP_DAYS = 7

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export type LogTag =
  | 'app'
  | 'lifecycle'
  | 'window'
  | 'ipc'
  | 'db'
  | 'settings'
  | 'security'
  | 'credential'
  | 'update'
  | 'network-route'
  | 'storage'
  | 'stream'
  | 'player'
  | 'player-remux'
  | 'novel-index'
  | 'comic-reader'
  | 'browser'
  | 'html-preview'
  | 'cache'

export interface LoggerOptions {
  dir: string
  /** 低于该级别不落盘（dev 默认 debug） */
  minLevel?: LogLevel
  /** 同时输出到控制台 */
  console?: boolean
  /** 每次启动归档旧构建日志 */
  archivePreviousBuild?: boolean
}

/**
 * 按天滚动的文件日志，保留最近 7 份。
 * 不依赖 electron，便于单测；目录由 app 启动时注入。
 */
export class AppLogger {
  private dir = ''
  private minLevel: LogLevel = 'info'
  private consoleEnabled = false
  private currentDate = ''
  private currentPath = ''
  private initialized = false
  private readonly listeners = new Set<(entry: LogEntry) => void>()

  init(options: LoggerOptions): void {
    this.dir = options.dir
    this.minLevel = options.minLevel ?? 'info'
    this.consoleEnabled = options.console ?? false
    mkdirSync(this.dir, { recursive: true })
    if (options.archivePreviousBuild) this.archiveOldLogs()
    this.initialized = true
    this.ensureFile()
    this.pruneOldFiles()
  }

  isInitialized(): boolean {
    return this.initialized
  }

  /** 数据目录切换后把日志改写到新目录（已有日志已由迁移复制） */
  relocateDir(dir: string): void {
    this.dir = dir
    this.currentDate = ''
    this.currentPath = ''
    if (!this.initialized) return
    try {
      mkdirSync(this.dir, { recursive: true })
      this.ensureFile()
      this.pruneOldFiles()
    } catch {
      // 目录不可用时由后续写入的 try/catch 兜底
    }
  }

  get directory(): string {
    return this.dir
  }

  onEntry(listener: (entry: LogEntry) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  debug(tag: LogTag, message: string): void {
    this.write('debug', tag, message)
  }

  info(tag: LogTag, message: string): void {
    this.write('info', tag, message)
  }

  warn(tag: LogTag, message: string): void {
    this.write('warn', tag, message)
  }

  error(tag: LogTag, message: string, error?: unknown): void {
    const suffix = error ? ` | ${formatError(error)}` : ''
    this.write('error', tag, `${message}${suffix}`)
  }

  write(level: LogLevel, tag: LogTag, message: string): void {
    const entry: LogEntry = {
      time: Date.now(),
      level,
      tag,
      message: redact(message)
    }
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return
    if (this.consoleEnabled) {
      const line = `[${new Date(entry.time).toISOString()}] [${level}] [${tag}] ${entry.message}`
      if (level === 'error') console.error(line)
      else if (level === 'warn') console.warn(line)
      else console.log(line)
    }
    this.append(entry)
    for (const listener of this.listeners) {
      try {
        listener(entry)
      } catch {
        // 监听器异常不得影响日志落盘
      }
    }
  }

  /** 读取当天日志尾部 N 行 */
  tail(limit = 400): { path: string; lines: string[] } {
    const path = this.ensureFile()
    if (!path || !existsSync(path)) return { path, lines: [] }
    const content = readFileSync(path, 'utf8')
    const lines = content.split(/\r?\n/).filter(Boolean)
    return { path, lines: lines.slice(-Math.max(1, limit)) }
  }

  clear(): void {
    const path = this.ensureFile()
    if (path && existsSync(path)) writeFileSync(path, '', 'utf8')
  }

  /** 导出到桌面（由调用方给出目标目录） */
  exportTo(targetDir: string): string | null {
    const path = this.ensureFile()
    if (!path || !existsSync(path)) return null
    const target = join(targetDir, `myhub-log-${Date.now()}.log`)
    writeFileSync(target, readFileSync(path))
    return target
  }

  private ensureFile(): string {
    if (!this.initialized) return ''
    const date = formatDate(new Date())
    if (date !== this.currentDate) {
      this.currentDate = date
      this.currentPath = join(this.dir, `myhub-${date}.log`)
      this.pruneOldFiles()
    }
    if (!this.currentPath) this.currentPath = join(this.dir, `myhub-${date}.log`)
    return this.currentPath
  }

  private append(entry: LogEntry): void {
    if (!this.initialized) return
    try {
      const path = this.ensureFile()
      if (!path) return
      if (existsSync(path) && statSync(path).size > MAX_FILE_BYTES) {
        truncateSync(path, 0)
        appendFileSync(
          path,
          `${new Date().toISOString()} [warn] [app] 日志超过 ${MAX_FILE_BYTES} 字节，已截断\n`,
          'utf8'
        )
      }
      const line = `${new Date(entry.time).toISOString()} [${entry.level}] [${entry.tag}] ${entry.message}\n`
      appendFileSync(path, line, 'utf8')
    } catch {
      // 日志自身失败不得影响业务
    }
  }

  private pruneOldFiles(): void {
    try {
      const files = readdirSync(this.dir)
        .filter((name) => /^myhub-\d{4}-\d{2}-\d{2}\.log$/.test(name))
        .map((name) => ({ name, mtime: statSync(join(this.dir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
      for (const stale of files.slice(KEEP_DAYS)) {
        unlinkSync(join(this.dir, stale.name))
      }
    } catch {
      // 忽略清理失败
    }
  }

  /** 新构建首启：把旧日志重命名为 `.prev.log`，保留 1 份便于对比 */
  private archiveOldLogs(): void {
    try {
      const files = readdirSync(this.dir).filter((name) => name.endsWith('.log'))
      for (const name of files) {
        const from = join(this.dir, name)
        const to = `${from}.prev`
        if (existsSync(to)) unlinkSync(to)
        // 仅归档最近 1 天，避免目录膨胀
        if (name === `myhub-${formatDate(new Date())}.log`) {
          writeFileSync(to, readFileSync(from))
          writeFileSync(from, '', 'utf8')
        }
      }
    } catch {
      // 忽略
    }
  }
}

function formatDate(date: Date): string {
  const y = date.getFullYear()
  const m = `${date.getMonth() + 1}`.padStart(2, '0')
  const d = `${date.getDate()}`.padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 凭据脱敏：密码 / token / URL 内嵌认证信息一律不得落盘（§5.8） */
export function redact(message: string): string {
  return message
    .replace(/((?:authorization)\s*[=:]\s*)(?:bearer|basic)\s+([^\s,;]+)/gi, '$1***')
    .replace(/((?:password|passwd|pwd|token|secret|authorization)\s*[=:]\s*)([^\s,;]+)/gi, '$1***')
    .replace(/(\/\/[^:/@\s]+):([^@\s]+)@/g, '$1:***@')
    .replace(/("?(?:password|token|secret)"?\s*:\s*")([^"]*)(")/gi, '$1***$3')
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack
      ? `${error.name}: ${error.message}\n${error.stack}`
      : `${error.name}: ${error.message}`
  }
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export const logger = new AppLogger()
