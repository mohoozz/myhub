import { StorageError } from './errors'

/**
 * 虚拟路径：连接内绝对路径，统一 `/` 分隔，根为 `/`。
 * 禁止 `..` 逃逸与空字节（§4.4 StoragePath）。
 */
export function normalizeVirtualPath(input: string): string {
  if (typeof input !== 'string') throw new StorageError('InvalidPath', '路径必须是字符串')
  if (input.includes('\0')) throw new StorageError('InvalidPath', '路径包含非法字符')

  const raw = input.replace(/\\/g, '/')
  const segments: string[] = []
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') throw new StorageError('InvalidPath', '路径不得包含 ".." 片段')
    segments.push(segment)
  }
  return `/${segments.join('/')}`.replace(/\/{2,}/g, '/')
}

export function isRootPath(path: string): boolean {
  return normalizeVirtualPath(path) === '/'
}

export function joinPath(base: string, child: string): string {
  const normalizedBase = normalizeVirtualPath(base)
  const normalizedChild = normalizeVirtualPath(child)
  if (normalizedChild === '/') return normalizedBase
  return normalizedBase === '/' ? normalizedChild : `${normalizedBase}${normalizedChild}`
}

export function parentPath(path: string): string {
  const normalized = normalizeVirtualPath(path)
  if (normalized === '/') return '/'
  const index = normalized.lastIndexOf('/')
  return index <= 0 ? '/' : normalized.slice(0, index)
}

export function fileNameOf(path: string): string {
  const normalized = normalizeVirtualPath(path)
  if (normalized === '/') return ''
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/** 文件/目录移动或重命名后，把落在 from（或其子路径）下的 path 映射到 to */
export function remapPath(path: string, from: string, to: string): string {
  if (path === from) return to
  if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`
  return path
}

export function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  if (index <= 0 || index === name.length - 1) return ''
  return name.slice(index + 1).toLowerCase()
}

/** 路径的各级片段（根返回空数组） */
export function segmentsOf(path: string): string[] {
  return normalizeVirtualPath(path).split('/').filter(Boolean)
}

/** 把虚拟路径编码为 URL 路径（逐段 encodeURIComponent） */
export function encodeVirtualPath(path: string): string {
  return segmentsOf(path)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

/** 拼接两个 URL 路径片段，保证单斜杠 */
export function joinUrlPath(...parts: string[]): string {
  const filtered = parts
    .filter((part) => part && part !== '/')
    .map((part) => part.replace(/^\/+|\/+$/g, ''))
  return `/${filtered.join('/')}`
}

/**
 * `StoragePath`（§4.4 配套类型）：虚拟路径工具集合。
 * 语义与上面各函数一致，供适配器以命名空间方式引用。
 */
export const StoragePath = {
  normalize: normalizeVirtualPath,
  isRoot: isRootPath,
  join: joinPath,
  parent: parentPath,
  fileName: fileNameOf,
  ext: extensionOf,
  segments: segmentsOf,
  encode: encodeVirtualPath,
  joinUrl: joinUrlPath
} as const
