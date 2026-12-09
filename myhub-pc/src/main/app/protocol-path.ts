import { isAbsolute, relative, resolve } from 'node:path'

/** 是否位于根目录内部（含根目录本身） */
export function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 把 `app://` 的 URL pathname 解析为根目录下的绝对路径。
 * 先 decodeURIComponent，再 resolve；越界（`..` / 绝对路径 / 编码变体）返回 null。
 */
export function resolveWithinRoot(root: string, pathname: string): string | null {
  if (typeof pathname !== 'string' || pathname.includes('\0')) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  // 编码后的空字节（%00）同样必须拒绝，否则截断路径可能绕过校验
  if (decoded.includes('\0')) return null
  const base = resolve(root)
  // URL pathname 以 `/` 开头；Windows 下反斜杠同样视为分隔符，统一交给 resolve 处理
  const target = resolve(base, `.${decoded}`)
  return isInsideRoot(base, target) ? target : null
}
