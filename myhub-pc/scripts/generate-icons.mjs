#!/usr/bin/env node
/**
 * 生成应用图标（无需外部图像工具）：
 *   build/icon.png  (512)
 *   build/icon.ico  (16/24/32/48/64/128/256)
 *   build/icon.icns (128/256/512/1024)
 *
 * 图形为品牌主色 #2563EB 圆角方块 + 白色 M，作为占位图标；
 * 正式视觉稿到位后直接覆盖同名文件即可（electron-builder 只认文件名）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = join(ROOT, 'build')
const BASE = 1024

function main() {
  const base = drawIcon(BASE)
  mkdirSync(OUT_DIR, { recursive: true })

  const pngCache = new Map()
  const pngAt = (size) => {
    if (!pngCache.has(size)) pngCache.set(size, encodePng(size, size, resize(base, BASE, size)))
    return pngCache.get(size)
  }

  writeFileSync(join(OUT_DIR, 'icon.png'), pngAt(512))
  writeFileSync(
    join(OUT_DIR, 'icon.ico'),
    buildIco([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, data: pngAt(size) })))
  )
  writeFileSync(
    join(OUT_DIR, 'icon.icns'),
    buildIcns(
      [
        ['ic07', 128],
        ['ic08', 256],
        ['ic09', 512],
        ['ic10', 1024]
      ].map(([type, size]) => ({ type, data: pngAt(size) }))
    )
  )

  console.log(`[icons] 已生成 ${join('build', 'icon.png')} / icon.ico / icon.icns`)
}

function drawIcon(size) {
  const data = new Uint8Array(size * size * 4)
  const radius = size * 0.196
  const barWidth = size * 0.084
  const leftX = size * 0.25
  const rightX = size * 0.666
  const top = size * 0.293
  const bottom = size * 0.707
  const halfBar = barWidth / 2
  const halfStroke = size * 0.042

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const index = (y * size + x) * 4
      if (!insideRoundedRect(x + 0.5, y + 0.5, size, radius)) continue

      // 背景：从左上到右下的主色渐变
      const t = (x / size + y / size) / 2
      data[index] = Math.round(59 - 30 * t)
      data[index + 1] = Math.round(130 - 52 * t)
      data[index + 2] = Math.round(246 - 38 * t)
      data[index + 3] = 255

      const inLeftBar = x >= leftX && x <= leftX + barWidth && y >= top && y <= bottom
      const inRightBar = x >= rightX && x <= rightX + barWidth && y >= top && y <= bottom
      const inLeftDiagonal =
        distanceToSegment(x, y, leftX + halfBar, top, size * 0.5, size * 0.605) <= halfStroke
      const inRightDiagonal =
        distanceToSegment(x, y, rightX + halfBar, top, size * 0.5, size * 0.605) <= halfStroke

      if (inLeftBar || inRightBar || inLeftDiagonal || inRightDiagonal) {
        data[index] = 255
        data[index + 1] = 255
        data[index + 2] = 255
        data[index + 3] = 255
      }
    }
  }
  return data
}

function insideRoundedRect(x, y, size, radius) {
  const r = radius
  if (x >= r && x <= size - r) return y >= 0 && y <= size
  if (y >= r && y <= size - r) return x >= 0 && x <= size
  const cx = x < r ? r : size - r
  const cy = y < r ? r : size - r
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}

function distanceToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1
  const dy = y2 - y1
  const lengthSquared = dx * dx + dy * dy
  let t = lengthSquared === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lengthSquared
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

/** 盒式滤波缩放（预乘 alpha，避免透明边缘发黑） */
function resize(src, srcSize, dstSize) {
  const dst = new Uint8Array(dstSize * dstSize * 4)
  const scale = srcSize / dstSize
  for (let y = 0; y < dstSize; y += 1) {
    const sy0 = Math.floor(y * scale)
    const sy1 = Math.max(sy0 + 1, Math.min(srcSize, Math.ceil((y + 1) * scale)))
    for (let x = 0; x < dstSize; x += 1) {
      const sx0 = Math.floor(x * scale)
      const sx1 = Math.max(sx0 + 1, Math.min(srcSize, Math.ceil((x + 1) * scale)))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let count = 0
      for (let sy = sy0; sy < sy1; sy += 1) {
        for (let sx = sx0; sx < sx1; sx += 1) {
          const i = (sy * srcSize + sx) * 4
          const alpha = src[i + 3] / 255
          r += src[i] * alpha
          g += src[i + 1] * alpha
          b += src[i + 2] * alpha
          a += alpha
          count += 1
        }
      }
      const index = (y * dstSize + x) * 4
      if (a > 0) {
        dst[index] = Math.round(r / a)
        dst[index + 1] = Math.round(g / a)
        dst[index + 2] = Math.round(b / a)
        dst[index + 3] = Math.round((a / count) * 255)
      }
    }
  }
  return dst
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0 // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1)
  }

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuffer = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([length, typeBuffer, data, crc])
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function buildIco(images) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)

  const entries = Buffer.alloc(16 * images.length)
  let offset = 6 + entries.length
  images.forEach((image, index) => {
    const entry = index * 16
    entries[entry] = image.size >= 256 ? 0 : image.size
    entries[entry + 1] = image.size >= 256 ? 0 : image.size
    entries[entry + 2] = 0
    entries[entry + 3] = 0
    entries.writeUInt16LE(1, entry + 4)
    entries.writeUInt16LE(32, entry + 6)
    entries.writeUInt32LE(image.data.length, entry + 8)
    entries.writeUInt32LE(offset, entry + 12)
    offset += image.data.length
  })

  return Buffer.concat([header, entries, ...images.map((image) => image.data)])
}

function buildIcns(images) {
  const chunks = images.map((image) => {
    const header = Buffer.alloc(8)
    header.write(image.type, 0, 'ascii')
    header.writeUInt32BE(8 + image.data.length, 4)
    return Buffer.concat([header, image.data])
  })
  const body = Buffer.concat(chunks)
  const header = Buffer.alloc(8)
  header.write('icns', 0, 'ascii')
  header.writeUInt32BE(8 + body.length, 4)
  return Buffer.concat([header, body])
}

main()
