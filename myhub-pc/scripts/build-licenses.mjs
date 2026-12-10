#!/usr/bin/env node
/**
 * 生成随包许可产物（PC-607）：
 *   resources/licenses/
 *     LICENSES.chromium.html   Electron / Chromium 全文（关于页可直接打开）
 *     LICENSE.electron.txt     Electron 自身许可
 *     NPM-LICENSES.txt         npm 依赖许可全文合并（含包名 / 版本 / 许可证标识）
 *     FFMPEG-MPV-NOTICE.md     ffmpeg / mpv 的 LGPL 说明与可替换位置
 *
 * 用法：node scripts/build-licenses.mjs（打包前自动执行）
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'resources', 'licenses')
const LICENSE_FILE = /^(licen[cs]e|copying|copyright|notice)(\..*)?$/i

mkdirSync(OUT, { recursive: true })

copyIfExists(
  join(ROOT, 'node_modules', 'electron', 'dist', 'LICENSES.chromium.html'),
  join(OUT, 'LICENSES.chromium.html')
)
copyIfExists(
  join(ROOT, 'node_modules', 'electron', 'dist', 'LICENSE'),
  join(OUT, 'LICENSE.electron.txt')
)

const packages = new Map()
scan(join(ROOT, 'node_modules'), packages)

const sections = [
  '# MyHub 第三方依赖许可全文',
  '',
  `生成时间：${new Date().toISOString()}`,
  `依赖数量：${packages.size}`,
  '',
  '本文件由 `scripts/build-licenses.mjs` 自动生成，内容取自各依赖包自带的许可文件；',
  '未附带许可文件的包仅列出包名与声明的许可证标识。',
  ''
]

for (const info of Array.from(packages.values()).sort((a, b) => a.name.localeCompare(b.name))) {
  sections.push(`## ${info.name}@${info.version}`, `许可证：${info.license}`, '')
  if (info.text) sections.push('```text', info.text.trim(), '```', '')
  else sections.push('（该包未附带许可文件，许可证标识见上）', '')
}

writeFileSync(join(OUT, 'NPM-LICENSES.txt'), sections.join('\n'), 'utf8')

writeFileSync(
  join(OUT, 'FFMPEG-MPV-NOTICE.md'),
  [
    '# ffmpeg / mpv 许可说明',
    '',
    'MyHub 只分发 **LGPL** 构建的 ffmpeg / ffprobe / mpv，且不含 libx264 / libx265 等 GPL 编码器，',
    '因此不提供视频转码功能。',
    '',
    '- 二进制位于 `resources/bin/<platform>-<arch>/`，是**可替换的独立文件**，不进入 asar；',
    '- 替换方式：用同平台的 LGPL 构建覆盖同名文件后重新运行 `npm run licenses` 与 `npm run package`；',
    '- ffmpeg 源码与 LGPL 全文：https://ffmpeg.org/legal.html 、https://www.gnu.org/licenses/lgpl-3.0.html',
    '- mpv 源码与许可：https://github.com/mpv-player/mpv',
    ''
  ].join('\n'),
  'utf8'
)

const missing = Array.from(packages.values()).filter((info) => !info.text).length
console.log(
  `[licenses] ✓ 已生成 ${OUT}（依赖 ${packages.size} 个，其中 ${missing} 个未附带许可文件）`
)

function copyIfExists(from, to) {
  if (!existsSync(from)) {
    console.warn(`[licenses] ! 缺少 ${from}，已跳过`)
    return
  }
  copyFileSync(from, to)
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
          const version = String(pkg.version || '0.0.0')
          const id = `${pkg.name}@${version}`
          if (!packages.has(id)) {
            packages.set(id, {
              name: pkg.name,
              version,
              license: licenseOf(pkg),
              text: readLicenseText(full)
            })
          }
        }
      } catch {
        // 损坏的 package.json 交给 npm 处理
      }
    }

    const nested = join(full, 'node_modules')
    if (existsSync(nested)) scan(nested, packages)
  }
}

function readLicenseText(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return ''
  }
  const file = entries.find((name) => LICENSE_FILE.test(name) && !name.endsWith('.md'))
  if (!file) return ''
  try {
    const text = readFileSync(join(dir, file), 'utf8')
    // 单份超长许可（如 Chromium 汇总）截断，避免合并文件过大
    return text.length > 120_000 ? `${text.slice(0, 120_000)}\n…（已截断）` : text
  } catch {
    return ''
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
