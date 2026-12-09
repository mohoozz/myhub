/**
 * RAR / CBR 读取（PC-207）。
 *
 * 约束：不引入 UnRAR（许可风险）。这里走系统 libarchive（bsdtar：Windows `tar.exe` /
 * macOS 自带 `tar`）读取 RAR4/RAR5：`-tf` 列条目、`-xOf` 单条目输出到 stdout，
 * 不整包解压到磁盘。远程源先流式落地临时文件（带下载进度），再交给 bsdtar。
 */
import { spawn } from 'node:child_process'

const MAX_ENTRY_BYTES = 48 * 1024 * 1024

function tarBinary(): string {
  if (process.env.MYHUB_TAR_PATH) return process.env.MYHUB_TAR_PATH
  return process.platform === 'win32' ? 'tar.exe' : 'tar'
}

function runTar(args: string[], limit = MAX_ENTRY_BYTES): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(tarBinary(), args, { windowsHide: true })
    const chunks: Buffer[] = []
    const errors: Buffer[] = []
    let total = 0
    let settled = false

    const fail = (message: string): void => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error(message))
    }

    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > limit) {
        fail(`压缩包条目过大（超过 ${Math.round(limit / 1024 / 1024)} MB）`)
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (errors.length < 8) errors.push(chunk)
    })
    child.on('error', (error) => {
      fail(
        error.message.includes('ENOENT')
          ? '未找到系统 libarchive（bsdtar），无法解析 RAR/CBR'
          : `RAR 解析失败：${error.message}`
      )
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (code === 0) {
        resolve(Buffer.concat(chunks))
        return
      }
      const detail = Buffer.concat(errors).toString('utf8').trim().split(/\r?\n/).slice(-1)[0]
      reject(
        new Error(
          detail ? `RAR 解析失败：${detail}` : 'RAR 解析失败：系统 libarchive 可能不支持该压缩格式'
        )
      )
    })
  })
}

export class RarArchive {
  private namesCache: string[] | null = null

  constructor(readonly file: string) {}

  async names(): Promise<string[]> {
    if (this.namesCache) return this.namesCache
    const output = await runTar(['-tf', this.file], 16 * 1024 * 1024)
    const names = output
      .toString('utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    this.namesCache = names
    return names
  }

  async read(name: string): Promise<Buffer> {
    return runTar(['-x', '-O', '-f', this.file, '--', name])
  }
}
