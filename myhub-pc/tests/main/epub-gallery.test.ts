import { describe, expect, it } from 'vitest'
import { classifyEpubGallery } from '@main/novel/epub'

function pages(
  count: number,
  text: number,
  images: number
): Array<{ text: number; images: number }> {
  return Array.from({ length: count }, () => ({ text, images }))
}

describe('epub 图集判定', () => {
  it('逐页一图的漫画（每章 1 图、几乎无正文）判为图集', () => {
    expect(classifyEpubGallery(pages(5, 2, 1))).toBe(true)
  })

  it('每章一张插图但有正文的小说不算图集', () => {
    expect(classifyEpubGallery(pages(5, 1200, 1))).toBe(false)
  })

  it('只有封面有图的纯文字小说不算图集', () => {
    expect(
      classifyEpubGallery([
        { text: 8, images: 1 },
        { text: 1500, images: 0 },
        { text: 1500, images: 0 },
        { text: 1500, images: 0 },
        { text: 1500, images: 0 }
      ])
    ).toBe(false)
  })

  it('文字极少但多数页无图时不算图集', () => {
    expect(
      classifyEpubGallery([
        { text: 10, images: 1 },
        { text: 10, images: 1 },
        { text: 10, images: 0 },
        { text: 10, images: 0 },
        { text: 10, images: 0 }
      ])
    ).toBe(false)
  })

  it('每章多图且文字极少判为图集（保留旧判定）', () => {
    expect(classifyEpubGallery(pages(5, 10, 4))).toBe(true)
  })

  it('没有抽样样本时不判为图集', () => {
    expect(classifyEpubGallery([])).toBe(false)
  })
})
