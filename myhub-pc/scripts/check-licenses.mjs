#!/usr/bin/env node
/**
 * 许可门禁（§7.2）：
 * 1. `resources/bin` 中的 ffmpeg 不得包含 `--enable-gpl` / `--enable-nonfree`；
 * 2. 遍历 node_modules，断言依赖许可证位于白名单。
 *
 * 用法：
 *   node scripts/check-licenses.mjs                  # 缺失二进制仅告警
 *   node scripts/check-licenses.mjs --require-binaries
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const requireBinaries = process.argv.includes('--require-binaries')

/** 允许的许可证标识（含常见例外条款） */
const ALLOWED = new Set([
  'MIT',
  'MIT-0',
  'ISC',
  '0BSD',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Apache-2.0',
  'Unlicense',
  'CC0-1.0',
  'CC-BY-3.0',
  'CC-BY-4.0',
  'Zlib',
  'Python-2.0',
  'BlueOak-1.0.0',
  'WTFPL',
  'Public-Domain',
  'Artistic-2.0'
])

const ALLOWED_EXCEPTIONS = new Set([
  'LLVM-exception',
  'Classpath-exception-2.0',
  'OpenSSL-exception',
  'Autoconf-exception-3.0',
  'GCC-exception-3.1'
])

/** 少数包 package.json 未声明 license，人工核对源码头部后在此登记 */
const MISSING_LICENSE_OVERRIDES = new Map([
  ['ntlm', 'ISC'] // lib/ntlm.js 头部为 ISC 等价条款
])

let failed = false

checkFfmpeg()
checkDependencies()

if (failed) process.exitCode = 1

function checkFfmpeg() {
  const binDir = join(ROOT, 'resources', 'bin', `${process.platform}-${process.arch}`)
  const ffmpeg = join(binDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')

  if (!existsSync(ffmpeg)) {
    const message = `未找到 ${relative(ffmpeg)}（先运行 npm run binaries）`
    if (requireBinaries) {
      console.error(`[licenses] ✗ ${message}`)
      failed = true
    } else {
      console.warn(`[licenses] ! ${message}，跳过 GPL 断言`)
    }
    return
  }

  const result = spawnSync(ffmpeg, ['-version'], { encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    console.error(
      `[licenses] ✗ 无法执行 ffmpeg -version：${result.error?.message || result.status}`
    )
    failed = true
    return
  }

  const banner = `${result.stdout || ''}${result.stderr || ''}`
  const gpl = /--enable-(gpl|nonfree)\b/i.test(banner)
  if (gpl) {
    console.error(
      '[licenses] ✗ ffmpeg 为 GPL/nonfree 构建，禁止分发；请替换为 --disable-gpl 的 LGPL 构建'
    )
    failed = true
  } else {
    console.log('[licenses] ✓ ffmpeg 未启用 GPL / nonfree')
  }

  const mpv = join(binDir, process.platform === 'win32' ? 'mpv.exe' : 'mpv')
  if (!existsSync(mpv)) {
    console.warn('[licenses] ! 未找到 mpv（Tier C 兜底，M2 前可缺失）')
  }
}

function checkDependencies() {
  const nodeModules = join(ROOT, 'node_modules')
  if (!existsSync(nodeModules)) {
    console.error('[licenses] ✗ node_modules 不存在，请先 npm install')
    failed = true
    return
  }

  const packages = new Map()
  scan(nodeModules, packages)

  const violations = []
  for (const [name, info] of packages) {
    if (!isAllowedExpression(info.license)) {
      violations.push(`${name}@${info.version} → ${info.license}`)
    }
  }

  if (violations.length > 0) {
    console.error(`[licenses] ✗ ${violations.length} 个依赖许可证不在白名单：`)
    for (const item of violations.sort()) console.error(`  - ${item}`)
    failed = true
  } else {
    console.log(`[licenses] ✓ ${packages.size} 个依赖许可证全部在白名单内`)
  }
}

function scan(dir, packages) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)

    let isDirectory = entry.isDirectory()
    if (entry.isSymbolicLink()) {
      try {
        isDirectory = statSync(full).isDirectory()
      } catch {
        continue
      }
    }
    if (!isDirectory) continue

    if (entry.name.startsWith('@')) {
      scan(full, packages)
      continue
    }

    const manifest = join(full, 'package.json')
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
        if (pkg && typeof pkg.name === 'string') {
          const declared = licenseOf(pkg)
          packages.set(pkg.name, {
            version: String(pkg.version || '0.0.0'),
            license:
              declared === 'UNKNOWN' && MISSING_LICENSE_OVERRIDES.has(pkg.name)
                ? MISSING_LICENSE_OVERRIDES.get(pkg.name)
                : declared
          })
        }
      } catch {
        // 损坏的 package.json 留给 npm 处理
      }
    }

    const nested = join(full, 'node_modules')
    if (existsSync(nested)) scan(nested, packages)
  }
}

function licenseOf(pkg) {
  if (typeof pkg.license === 'string' && pkg.license.trim()) return pkg.license.trim()
  if (pkg.license && typeof pkg.license.type === 'string') return pkg.license.type
  if (Array.isArray(pkg.licenses)) {
    const items = pkg.licenses
      .map((item) => (typeof item === 'string' ? item : item?.type))
      .filter(Boolean)
    if (items.length > 0) return items.join(' OR ')
  }
  return 'UNKNOWN'
}

function isAllowedExpression(expression) {
  if (!expression || expression === 'UNKNOWN') return false
  const normalized = expression.replace(/[()]/g, ' ')
  const tokens = normalized
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token && !['OR', 'AND', 'WITH'].includes(token.toUpperCase()))
    .map((token) => token.replace(/\*$/, ''))

  if (tokens.length === 0) return false
  return tokens.every((token) => ALLOWED.has(token) || ALLOWED_EXCEPTIONS.has(token))
}

function relative(path) {
  return path.startsWith(ROOT) ? path.slice(ROOT.length + 1) : path
}
