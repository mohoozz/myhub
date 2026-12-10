import { writeFile } from 'node:fs/promises'
import { clipboard, ClipboardItem, dialog, nativeImage, type BrowserWindow } from 'electron'
import type { ImagePreview } from '@shared/types'
import { IMAGE_MAX_BYTES, extOf } from '@shared/constants'
import { mimeOfExtension, parseDataUrl } from '../utils/bytes'
import { fileNameOf, normalizeVirtualPath } from '../storage/path'
import { StorageError } from '../storage/errors'
import { fileOps } from './file-ops-service'
import { logger } from '../utils/logger'

/** 图片预览：仅当前页与相邻页按需加载，离开即 abort（PC-108） */
class ImageService {
  private readonly inflight = new Map<string, AbortController>()

  async read(requestId: string, connId: string, rawPath: string): Promise<ImagePreview> {
    const previous = this.inflight.get(requestId)
    previous?.abort()
    const controller = new AbortController()
    this.inflight.set(requestId, controller)

    const path = normalizeVirtualPath(rawPath)
    try {
      const bytes = await fileOps.readBytes(connId, path, IMAGE_MAX_BYTES, controller.signal)
      const ext = extOf(fileNameOf(path))
      const mime = mimeOfExtension(ext)
      return {
        connId,
        path,
        mime,
        size: bytes.length,
        dataUrl: `data:${mime};base64,${bytes.toString('base64')}`
      }
    } catch (error) {
      if (controller.signal.aborted) throw new StorageError('Cancelled', '预览已取消')
      throw error
    } finally {
      if (this.inflight.get(requestId) === controller) this.inflight.delete(requestId)
    }
  }

  cancel(requestId: string): void {
    const controller = this.inflight.get(requestId)
    if (!controller) return
    controller.abort()
    this.inflight.delete(requestId)
  }

  copy(dataUrl: string): void {
    const image = nativeImage.createFromDataURL(dataUrl)
    if (image.isEmpty()) throw new Error('图片解码失败')
    // Electron 45 起剪贴板统一为异步 ClipboardItem API（writeImage 已移除）
    const png = image.toPNG()
    const bytes = new Uint8Array(png.length)
    bytes.set(png)
    const item = new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })
    void clipboard.write([item]).catch((error: unknown) => {
      logger.warn(
        'app',
        `图片复制到剪贴板失败：${error instanceof Error ? error.message : String(error)}`
      )
    })
    logger.info('app', '图片已复制到剪贴板')
  }

  async saveAs(
    getWindow: () => BrowserWindow | null,
    dataUrl: string,
    defaultName: string
  ): Promise<{ path: string | null }> {
    const { bytes } = parseDataUrl(dataUrl)
    const window = getWindow()
    const options = {
      title: '另存为',
      defaultPath: defaultName || 'image.png',
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
    }
    const result = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { path: null }
    await writeFile(result.filePath, bytes)
    logger.info('app', `图片已另存为 ${result.filePath}`)
    return { path: result.filePath }
  }
}

export const images = new ImageService()
