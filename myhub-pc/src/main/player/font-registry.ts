/**
 * SubtitleFontRegistry（PC-710 / §4.3）：
 * 把「用户字体目录 → resources/fonts → 系统中文字体（仅 1 个）」汇聚到**只含字体文件**的独立目录。
 * libass 会把 fonts 目录下每个文件整读入内存，因此绝不能把 resources 整包指过去。
 * 符号链接优先，Windows 无权限时回退复制；按文件名 diff 清理失效链接。
 */
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { copyFile, readdir, rm, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { getAppPaths } from '../app/paths'
import { logger } from '../utils/logger'

const FONT_EXTS = new Set(['ttf', 'otf', 'ttc', 'woff', 'woff2'])
/** 系统兜底字体只取一个，且限制体积，避免把大字体集整体读入 */
const SYSTEM_FONT_LIMIT = 24 * 1024 * 1024

const SYSTEM_FONT_CANDIDATES: Record<string, string[]> = {
  win32: [
    'C:\\Windows\\Fonts\\msyh.ttc',
    'C:\\Windows\\Fonts\\msyhbd.ttc',
    'C:\\Windows\\Fonts\\simhei.ttf',
    'C:\\Windows\\Fonts\\simsun.ttc',
    'C:\\Windows\\Fonts\\Deng.ttf'
  ],
  darwin: [
    '/System/Library/Fonts/PingFang.ttc',
    '/System/Library/Fonts/STHeiti Light.ttc',
    '/System/Library/Fonts/Supplemental/Songti.ttc',
    '/Library/Fonts/Arial Unicode.ttf'
  ],
  linux: ['/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc']
}

function isFontFile(name: string): boolean {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return FONT_EXTS.has(ext)
}

function listFontFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isFontFile(entry.name))
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

function systemFont(): string | null {
  const candidates = SYSTEM_FONT_CANDIDATES[process.platform] ?? []
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue
      if (!statSync(candidate).isFile()) continue
      if (statSync(candidate).size > SYSTEM_FONT_LIMIT) continue
      return candidate
    } catch {
      // 单个字体不可读时继续尝试下一个
    }
  }
  return null
}

export interface FontRegistryResult {
  dir: string
  fonts: string[]
}

class SubtitleFontRegistry {
  private current: FontRegistryResult | null = null
  private building: Promise<FontRegistryResult> | null = null

  private targetDir(): string {
    return join(getAppPaths().cacheDir, 'subtitleFonts')
  }

  private userFontDir(): string {
    return join(getAppPaths().dataDir, 'fonts')
  }

  private resourceFontDir(): string {
    return join(getAppPaths().resourcesDir, 'fonts')
  }

  /** 汇聚字体目录；重复调用返回缓存结果 */
  async ensure(): Promise<FontRegistryResult> {
    if (this.current) return this.current
    if (this.building) return this.building
    this.building = this.build()
    try {
      this.current = await this.building
      return this.current
    } finally {
      this.building = null
    }
  }

  private async build(): Promise<FontRegistryResult> {
    const target = this.targetDir()
    mkdirSync(target, { recursive: true })

    const sources: string[] = []
    const seen = new Set<string>()

    const collect = (dir: string): void => {
      for (const name of listFontFiles(dir)) {
        const key = name.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        sources.push(join(dir, name))
      }
    }
    collect(this.userFontDir())
    collect(this.resourceFontDir())
    const fallback = systemFont()
    if (fallback) {
      const name = fallback.split(/[\\/]/).pop() ?? ''
      if (name && !seen.has(name.toLowerCase())) {
        seen.add(name.toLowerCase())
        sources.push(fallback)
      }
    }

    // diff 清理：目标目录里不再需要的文件删除
    const desired = new Set(
      sources.map((source) => (source.split(/[\\/]/).pop() ?? '').toLowerCase())
    )
    try {
      for (const name of await readdir(target)) {
        if (!desired.has(name.toLowerCase())) await rm(join(target, name), { force: true })
      }
    } catch {
      // 目标目录刚创建或读取失败时忽略
    }

    const linked: string[] = []
    for (const source of sources) {
      const name = source.split(/[\\/]/).pop() ?? ''
      if (!name) continue
      const destination = join(target, name)
      try {
        await stat(destination)
        linked.push(name)
        continue
      } catch {
        // 不存在则创建
      }
      try {
        await symlink(source, destination)
        linked.push(name)
      } catch (error) {
        try {
          await copyFile(source, destination)
          linked.push(name)
        } catch {
          logger.warn(
            'player',
            `字幕字体汇聚失败 ${name}：${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }

    logger.info('player', `字幕字体目录已就绪：${linked.length} 个字体（${target}）`)
    return { dir: target, fonts: linked }
  }

  /** 用户替换字体后强制重建 */
  invalidate(): void {
    this.current = null
  }
}

export const subtitleFonts = new SubtitleFontRegistry()
