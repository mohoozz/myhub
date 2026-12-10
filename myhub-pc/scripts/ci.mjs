#!/usr/bin/env node
/**
 * 本地/CI 一键门禁：tsc --noEmit → ESLint → Vitest(+覆盖率) → 构建 → electron-builder --dir。
 * 用法：npm run ci [--skip-package]
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skipPackage = process.argv.includes('--skip-package')
const shell = process.platform === 'win32'

const steps = [
  ['TypeScript', 'npm', ['run', 'typecheck']],
  ['Prettier', 'npm', ['run', 'format:check']],
  ['ESLint', 'npm', ['run', 'lint']],
  // 只审计随应用分发的依赖：node-gyp / app-builder-lib 等打包工具需要的 tar@7 存在 high 级
  // 告警（tar@8 才修复），但 tar@8 会破坏 node-gyp@12 的头文件解包，导致 electron-builder 无法重建
  // better-sqlite3。生产依赖目前 0 漏洞，故按 --omit=dev 收敛范围。
  ['npm audit', 'npm', ['audit', '--omit=dev', '--audit-level=high']],
  ['Vitest', 'npx', ['vitest', 'run', '--coverage']],
  ['electron-vite build', 'npm', ['run', 'build']]
]

if (!skipPackage) {
  // Windows 上杀毒软件可能短暂占用 release 目录中的 exe，导致 "Unable to commit changes"，重试即可
  steps.push(['electron-builder --dir', 'npx', ['electron-builder', '--dir'], 3])
}

const startedAt = Date.now()
for (const [label, command, args, attempts = 1] of steps) {
  console.log(`\n[ci] ▶ ${label}`)
  let succeeded = false
  for (let attempt = 1; attempt <= attempts && !succeeded; attempt += 1) {
    if (attempt > 1) {
      console.warn(`[ci] 重试 ${label}（第 ${attempt}/${attempts} 次）`)
      sleep(2000)
    }
    const result = spawnSync(command, args, {
      cwd: ROOT,
      stdio: 'inherit',
      shell,
      env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
    })
    if (result.error) {
      console.error(`[ci] ✗ ${label} 无法执行：${result.error.message}`)
      process.exit(1)
    }
    if (result.status === 0) {
      succeeded = true
    } else if (attempt === attempts) {
      console.error(`[ci] ✗ ${label} 失败（退出码 ${result.status ?? 'unknown'}）`)
      process.exit(result.status || 1)
    }
  }
  console.log(`[ci] ✓ ${label}`)
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

console.log(`\n[ci] 全部通过，用时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
