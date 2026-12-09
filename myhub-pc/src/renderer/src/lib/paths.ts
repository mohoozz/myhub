export function parentPath(path: string): string {
  if (path === '/' || !path) return '/'
  const index = path.lastIndexOf('/')
  return index <= 0 ? '/' : path.slice(0, index)
}

export function baseName(path: string): string {
  if (path === '/' || !path) return ''
  return path.slice(path.lastIndexOf('/') + 1)
}

export function segmentsOf(path: string): string[] {
  return path.split('/').filter(Boolean)
}
