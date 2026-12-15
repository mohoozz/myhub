/**
 * 文件关联打开（PC-607 可选）：系统用 MyHub 打开视频 / 漫画 / 小说时，
 * 把本地绝对路径映射到已配置的「本地」连接源，再走对应的播放器 / 阅读器。
 * 渲染层不接触 Node：只用字符串比较做路径前缀匹配。
 */
import { extOf, mediaTypeOf } from '@shared/constants'
import type { LocalConfig } from '@shared/types'
import { api } from './api'
import { baseName } from './paths'
import { useApp } from '../store/app-store'
import { usePlayer } from '../store/player-store'

function normalize(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '')
}

/** 文件是否在根目录内；命中返回连接内虚拟路径（`/a/b.mp4`） */
function toVirtualPath(root: string, file: string): string | null {
  const base = normalize(root)
  const target = normalize(file)
  const caseInsensitive = api.platform.isWindows
  const prefix = caseInsensitive ? `${base.toLowerCase()}/` : `${base}/`
  const probe = caseInsensitive ? target.toLowerCase() : target
  if (!probe.startsWith(prefix)) return null
  return `/${target.slice(base.length + 1)}`
}

export function openLocalFiles(files: string[]): void {
  const app = useApp.getState()
  const locals = app.connections.filter(
    (connection) =>
      connection.type === 'local' &&
      connection.enabled &&
      typeof (connection.config as LocalConfig).path === 'string'
  )

  let opened = 0
  let missed: string | null = null

  for (const file of files) {
    const ext = extOf(file)
    if (!ext) {
      missed ??= file
      continue
    }
    let matched = false
    for (const connection of locals) {
      const path = toVirtualPath((connection.config as LocalConfig).path, file)
      if (!path) continue
      matched = true
      opened += 1
      const mediaType = mediaTypeOf(file)
      if (mediaType === 'video' || mediaType === 'audio') {
        void usePlayer.getState().open(connection.id, path)
      } else if (mediaType === 'comic') {
        app.openViewer({ kind: 'comic', connId: connection.id, path })
      } else if (mediaType === 'novel') {
        app.openViewer({ kind: 'novel', connId: connection.id, path })
      } else if (mediaType === 'image') {
        app.openViewer({ kind: 'image', connId: connection.id, path })
      } else if (mediaType === 'html') {
        app.openViewer({ kind: 'html', connId: connection.id, path })
      } else {
        app.openViewer({ kind: 'text', connId: connection.id, path })
      }
      break
    }
    if (!matched) missed ??= file
  }

  if (missed) {
    app.toast(
      opened > 0
        ? `部分文件不在任何本地连接源内：${baseName(missed)}`
        : `未找到包含「${baseName(missed)}」的本地连接源，请先在设置里添加该目录`,
      'error'
    )
  }
}
