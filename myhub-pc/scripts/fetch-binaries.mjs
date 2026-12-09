#!/usr/bin/env node
/**
 * 下载清单内二进制（当前为 ffmpeg / ffprobe，必须 LGPL 构建）到 `resources/bin/<platform>-<arch>/`。
 *
 * 清单：scripts/binaries.manifest.json
 *   { "<platform>-<arch>": [{ url, archive, sha256, files: { 归档内文件名: 落地文件名 } }] }
 *
 * 首次配置：
 *   node scripts/fetch-binaries.mjs --update-hashes   # 下载并回填 SHA256 到清单
 *   git add scripts/binaries.manifest.json            # 提交固定哈希
 * 之后：
 *   npm run binaries                                  # 只接受哈希匹配的下载
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_MANIFEST = join(ROOT, 'scripts', 'binaries.manifest.json')
const SUPPORTED_ARCHIVES = new Set(['zip', 'tar', 'tar.xz', 'tar.gz', 'raw'])

const args = parseArgs(process.argv.slice(2))

if (args.help) {
  printHelp()
  process.exit(0)
}

const platform = args.platform || `${process.platform}-${process.arch}`
const manifestPath = resolve(ROOT, args.manifest || DEFAULT_MANIFEST)
const outDir = join(ROOT, 'resources', 'bin', platform)

main().catch((error) => {
  console.error(`[binaries] 失败：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})

async function main() {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const entries = manifest[platform]
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`清单中没有 ${platform} 的下载项（${relativeFromRoot(manifestPath)}）`)
  }
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })

  const tempDir = mkdtempSync(join(tmpdir(), 'myhub-binaries-'))
  let failed = false
  let manifestChanged = false

  try {
    for (const [index, entry] of entries.entries()) {
      if (!entry || typeof entry.url !== 'string' || !entry.url) {
        console.warn(`[binaries] 跳过第 ${index + 1} 项：缺少 url`)
        failed = true
        continue
      }
      const archive = entry.archive || 'raw'
      if (!SUPPORTED_ARCHIVES.has(archive)) {
        console.warn(`[binaries] 跳过 ${entry.url}：不支持的归档格式 ${archive}`)
        failed = true
        continue
      }

      const downloadPath = join(tempDir, `download-${index}${suffixFor(entry, archive)}`)
      console.log(`[binaries] 下载 ${entry.url}`)
      await download(entry.url, downloadPath)

      const actual = await sha256File(downloadPath)
      const expected = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : ''

      if (args.updateHashes) {
        if (entry.sha256 !== actual) {
          entry.sha256 = actual
          manifestChanged = true
        }
        console.log(`[binaries] SHA256 已记录：${actual}`)
      } else if (!expected) {
        console.error(
          `[binaries] ${entry.url} 未固定 SHA256；先执行 node scripts/fetch-binaries.mjs --update-hashes`
        )
        failed = true
        continue
      } else if (expected !== actual) {
        console.error(`[binaries] SHA256 不匹配：\n  期望 ${expected}\n  实际 ${actual}`)
        failed = true
        continue
      } else {
        console.log(`[binaries] SHA256 校验通过：${actual}`)
      }

      const extractDir = join(tempDir, `extract-${index}`)
      mkdirSync(extractDir, { recursive: true })
      extract(downloadPath, archive, extractDir)

      for (const [sourceName, targetName] of Object.entries(entry.files || {})) {
        if (!targetName || typeof targetName !== 'string') continue
        const source = archive === 'raw' ? downloadPath : findFile(extractDir, sourceName)
        if (!source) {
          console.error(`[binaries] 归档中找不到 ${sourceName}`)
          failed = true
          continue
        }
        const target = join(outDir, targetName)
        copyFileSync(source, target)
        try {
          chmodSync(target, 0o755)
        } catch {
          // Windows 上 chmod 仅部分生效
        }
        console.log(`[binaries] 落地 ${relativeFromRoot(target)}`)
      }
    }

    if (args.updateHashes && manifestChanged) {
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      console.log(`[binaries] 已回填哈希：${relativeFromRoot(manifestPath)}`)
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }

  if (failed) {
    process.exitCode = 1
  } else {
    console.log(`[binaries] ${platform} 完成`)
  }
}

function parseArgs(argv) {
  const result = { platform: '', manifest: '', updateHashes: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--platform') result.platform = argv[++i] || ''
    else if (arg === '--manifest') result.manifest = argv[++i] || ''
    else if (arg === '--update-hashes') result.updateHashes = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error(`未知参数：${arg}`)
  }
  return result
}

function printHelp() {
  console.log(`用法：node scripts/fetch-binaries.mjs [选项]

  --platform <p>-<a>   目标平台（默认 ${process.platform}-${process.arch}）
  --manifest <path>    清单路径（默认 scripts/binaries.manifest.json）
  --update-hashes      下载后把 SHA256 回填清单（首次配置用）
  -h, --help           显示帮助`)
}

function suffixFor(entry, archive) {
  const fromUrl = extname(new URL(entry.url).pathname)
  if (archive === 'raw') return fromUrl || '.bin'
  if (archive === 'tar.xz') return '.tar.xz'
  if (archive === 'tar.gz') return '.tar.gz'
  return `${archive === 'zip' ? '.zip' : '.tar'}`
}

async function download(url, target) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`)
  }
  const total = Number(response.headers.get('content-length') || 0)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(target))
  console.log(`[binaries] 已下载 ${(total / 1024 / 1024).toFixed(1)} MB`)
}

async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function extract(archivePath, archive, targetDir) {
  if (archive === 'raw') {
    copyFileSync(archivePath, join(targetDir, basename(archivePath)))
    return
  }
  if (archive === 'zip' && process.platform !== 'win32') {
    run('unzip', ['-q', archivePath, '-d', targetDir])
    return
  }
  run(tarCommand(), ['-xf', archivePath, '-C', targetDir])
}

/**
 * Windows 上必须用系统自带 bsdtar：Git Bash 的路径里通常有 GNU tar，
 * 它会把 `C:\...` 当远程主机解析（Cannot connect to C: resolve failed）。
 */
function tarCommand() {
  if (process.platform === 'win32') {
    const systemTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    if (existsSync(systemTar)) return systemTar
  }
  return 'tar'
}

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { stdio: 'inherit' })
  if (result.error) throw new Error(`无法执行 ${command}：${result.error.message}`)
  if (result.status !== 0) throw new Error(`${command} 退出码 ${result.status ?? 'unknown'}`)
}

function findFile(dir, name) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const hit = findFile(full, name)
      if (hit) return hit
    } else if (entry.name === name) {
      return full
    }
  }
  return null
}

function relativeFromRoot(path) {
  return path.startsWith(ROOT) ? path.slice(ROOT.length + 1) : path
}
