/**
 * 外部二进制定位（§4.5 LGPL 合规）：优先 `resources/bin/<platform>-<arch>/`，
 * 其次环境变量覆盖，最后 PATH。找不到时由上层降级（Tier B/C 不可用）。
 */
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { getAppPaths } from '../app/paths'

export type BinaryName = 'ffmpeg' | 'ffprobe' | 'mpv'

const ENV_OVERRIDE: Record<BinaryName, string> = {
  ffmpeg: 'MYHUB_FFMPEG_PATH',
  ffprobe: 'MYHUB_FFPROBE_PATH',
  mpv: 'MYHUB_MPV_PATH'
}

const cache = new Map<BinaryName, string | null>()

function exeName(name: BinaryName): string {
  return process.platform === 'win32' ? `${name}.exe` : name
}

function fromPath(name: BinaryName): string | null {
  const file = exeName(name)
  const entries = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const entry of entries) {
    const candidate = join(entry, file)
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function resolveBinary(name: BinaryName): string | null {
  const cached = cache.get(name)
  if (cached !== undefined) return cached

  const override = process.env[ENV_OVERRIDE[name]]
  if (override && existsSync(override)) {
    cache.set(name, override)
    return override
  }

  try {
    const bundled = join(
      getAppPaths().resourcesDir,
      'bin',
      `${process.platform}-${process.arch}`,
      exeName(name)
    )
    if (existsSync(bundled)) {
      cache.set(name, bundled)
      return bundled
    }
  } catch {
    // 未启动 Electron 的纯单测环境没有 app 路径
  }

  const found = fromPath(name)
  cache.set(name, found)
  return found
}

export function hasBinary(name: BinaryName): boolean {
  return resolveBinary(name) !== null
}

/** 测试或用户替换二进制后重新探测 */
export function clearBinaryCache(): void {
  cache.clear()
}

/** 用户可见的缺失提示：给出可直接执行的补法，而不是笼统的「未找到」 */
export function missingBinaryMessage(name: BinaryName): string {
  const dir = `resources/bin/${process.platform}-${process.arch}`
  const env = ENV_OVERRIDE[name]
  if (name === 'mpv') {
    return `未找到 mpv，无法使用兼容播放层（mkv/rmvb 等）。请安装 mpv 到 PATH，或把可执行文件放到 ${dir}/，或用 ${env} 指定路径后重试。`
  }
  return `未找到 ${name}。请运行 npm run binaries 下载 LGPL 构建，或放到 ${dir}/（也可用 ${env} 指定路径）。`
}
