#!/usr/bin/env node
/**
 * 生成应用图标（无需外部图像工具）：
 *   build/icon.png  (512)
 *   build/icon.ico  (16/24/32/48/64/128/256)
 *   build/icon.icns (128/256/512/1024)
 *
 * 源图统一为 `build/icon-source.png`（当前取自 iOS 的 `AppIcon.png`，1024×1024 方形）。
 * 换视觉稿时直接覆盖该文件后执行 `npm run icons`：
 * - 先裁掉源图四周的白边（iOS 稿插画只占 840/1024，不裁会显得比系统图标小一圈）；
 * - Windows / 通用 PNG：满幅 + 圆角遮罩，四角透明（贴合桌面快捷方式与任务栏）；
 * - macOS：按 Apple 图标栅格留白（内容 824/1024）+ 圆角遮罩，避免满幅方块在 Dock 中显大。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = join(ROOT, 'build')
const SOURCE = join(OUT_DIR, 'icon-source.png')
const BASE = 1024

function main() {
  const source = decodePng(readFileSync(SOURCE))
  const trimmed = trimWhiteBorder(source)
  const art = resize(trimmed.rgba, trimmed.width, BASE)

  // Windows / 通用：满幅圆角方块
  const winCanvas = composeRoundedSquare(art, BASE, 1, 0.196)
  // macOS：内容 824/1024 居中，圆角半径约 22.37%
  const macCanvas = composeRoundedSquare(art, BASE, 0.8047, 0.2237)

  mkdirSync(OUT_DIR, { recursive: true })

  const pngCache = new Map()
  const pngAt = (canvas, size) => {
    const key = `${canvas === winCanvas ? 'w' : 'm'}${size}`
    if (!pngCache.has(key)) pngCache.set(key, encodePng(size, size, resize(canvas, BASE, size)))
    return pngCache.get(key)
  }

  writeFileSync(join(OUT_DIR, 'icon.png'), pngAt(winCanvas, 512))
  writeFileSync(
    join(OUT_DIR, 'icon.ico'),
    buildIco([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, data: pngAt(winCanvas, size) })))
  )
  writeFileSync(
    join(OUT_DIR, 'icon.icns'),
    buildIcns(
      [
        ['ic07', 128],
        ['ic08', 256],
        ['ic09', 512],
        ['ic10', 1024]
      ].map(([type, size]) => ({ type, data: pngAt(macCanvas, size) }))
    )
  )

  console.log(`[icons] 已生成 ${join('build', 'icon.png')} / icon.ico / icon.icns`)
}

/**
 * 裁掉源图四周的纯色留白（iOS 稿为白底 1024，插画实际只占 840）。
 * 不裁会让插画在 32px 任务栏图标里只剩 ~82% 宽度，观感比系统图标小一圈。
 * 裁切后再内缩 1%，让插画略微顶到图块边缘，避免圆形与图块之间留白缝。
 */
function trimWhiteBorder(image) {
  const { width, height, rgba } = image
  const isBackground = (index) => {
    if (rgba[index + 3] < 8) return true
    const r = rgba[index]
    const g = rgba[index + 1]
    const b = rgba[index + 2]
    const max = Math.max(r, g, b)
    return max >= 243 && max - Math.min(r, g, b) <= 8
  }

  let minX = width
  let maxX = -1
  let minY = height
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (isBackground((y * width + x) * 4)) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  // 纯色或全透明稿：没有可裁的留白
  if (maxX < 0) return image

  const side = Math.min(maxX - minX + 1, maxY - minY + 1)
  if (side >= Math.min(width, height) * 0.98) return image

  const inner = Math.max(1, Math.round(side * 0.99))
  const startX = Math.round((minX + maxX + 1) / 2 - inner / 2)
  const startY = Math.round((minY + maxY + 1) / 2 - inner / 2)
  const out = new Uint8Array(inner * inner * 4)
  for (let y = 0; y < inner; y += 1) {
    const sy = Math.min(height - 1, Math.max(0, startY + y))
    for (let x = 0; x < inner; x += 1) {
      const sx = Math.min(width - 1, Math.max(0, startX + x))
      const from = (sy * width + sx) * 4
      const to = (y * inner + x) * 4
      out[to] = rgba[from]
      out[to + 1] = rgba[from + 1]
      out[to + 2] = rgba[from + 2]
      out[to + 3] = rgba[from + 3]
    }
  }
  return { width: inner, height: inner, rgba: out }
}

/** 把方形像素画布裁成圆角方块（contentRatio 控制内容占比，四周留白透明） */
function composeRoundedSquare(art, size, contentRatio, radiusRatio) {
  const inner = Math.round(size * contentRatio)
  const offset = Math.floor((size - inner) / 2)
  const scaled = inner === size ? art : resize(art, size, inner)
  const radius = inner * radiusRatio
  const out = new Uint8Array(size * size * 4)
  for (let y = 0; y < inner; y += 1) {
    for (let x = 0; x < inner; x += 1) {
      const coverage = roundedCoverage(x, y, inner, radius)
      if (coverage <= 0) continue
      const from = (y * inner + x) * 4
      const to = ((y + offset) * size + (x + offset)) * 4
      out[to] = scaled[from]
      out[to + 1] = scaled[from + 1]
      out[to + 2] = scaled[from + 2]
      out[to + 3] = Math.round(scaled[from + 3] * coverage)
    }
  }
  return out
}

/** 圆角矩形覆盖率：4×4 超采样，保证大尺寸边缘平滑 */
function roundedCoverage(x, y, size, radius) {
  let hits = 0
  for (let sy = 0; sy < 4; sy += 1) {
    for (let sx = 0; sx < 4; sx += 1) {
      if (insideRoundedRect(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4, size, radius)) hits += 1
    }
  }
  return hits / 16
}

function insideRoundedRect(x, y, size, radius) {
  const r = radius
  if (x >= r && x <= size - r) return y >= 0 && y <= size
  if (y >= r && y <= size - r) return x >= 0 && x <= size
  const cx = x < r ? r : size - r
  const cy = y < r ? r : size - r
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}

/** 解码 8bit 非隔行 PNG（覆盖灰度/RGB/调色板外的常见 0/2/4/6 类型），输出直通 RGBA */
function decodePng(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (!buffer.subarray(0, 8).equals(signature)) throw new Error('图标源不是 PNG')

  let offset = 8
  let width = 0
  let height = 0
  let depth = 0
  let colorType = 0
  let interlace = 0
  const idat = []

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      depth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }

  if (depth !== 8) throw new Error(`仅支持 8bit PNG（当前 ${depth}bit）`)
  if (interlace !== 0) throw new Error('不支持隔行 PNG')
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType]
  if (!channels) throw new Error(`不支持的 PNG 颜色类型：${colorType}`)

  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const pixels = new Uint8Array(stride * height)

  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const line = y * (stride + 1) + 1
    const row = y * stride
    const prev = row - stride
    for (let i = 0; i < stride; i += 1) {
      const value = raw[line + i]
      const left = i >= channels ? pixels[row + i - channels] : 0
      const up = y > 0 ? pixels[prev + i] : 0
      const upLeft = y > 0 && i >= channels ? pixels[prev + i - channels] : 0
      let restored
      if (filter === 0) restored = value
      else if (filter === 1) restored = value + left
      else if (filter === 2) restored = value + up
      else if (filter === 3) restored = value + ((left + up) >> 1)
      else if (filter === 4) restored = value + paeth(left, up, upLeft)
      else throw new Error(`未知 PNG 行滤波：${filter}`)
      pixels[row + i] = restored & 0xff
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0, j = 0; i < width * height; i += 1, j += channels) {
    const at = i * 4
    if (channels === 1) {
      rgba[at] = pixels[j]
      rgba[at + 1] = pixels[j]
      rgba[at + 2] = pixels[j]
      rgba[at + 3] = 255
    } else if (channels === 2) {
      rgba[at] = pixels[j]
      rgba[at + 1] = pixels[j]
      rgba[at + 2] = pixels[j]
      rgba[at + 3] = pixels[j + 1]
    } else {
      rgba[at] = pixels[j]
      rgba[at + 1] = pixels[j + 1]
      rgba[at + 2] = pixels[j + 2]
      rgba[at + 3] = channels === 4 ? pixels[j + 3] : 255
    }
  }

  return { width, height, rgba }
}

function paeth(left, up, upLeft) {
  const p = left + up - upLeft
  const pa = Math.abs(p - left)
  const pb = Math.abs(p - up)
  const pc = Math.abs(p - upLeft)
  if (pa <= pb && pa <= pc) return left
  return pb <= pc ? up : upLeft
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
