import { describe, expect, it } from 'vitest'
import {
  classifyComicNames,
  isComicArchiveExt,
  isComicImageName,
  naturalCompare,
  pageSpread,
  resolveComicDirection,
  sortPageNames
} from '@shared/comic'
import type { ComicPage } from '@shared/comic'

function page(index: number, width?: number, height?: number): ComicPage {
  return { index, name: `${index + 1}.jpg`, src: `${index + 1}.jpg`, width, height }
}

describe('naturalCompare', () => {
  it('数字段按数值比较', () => {
    expect(naturalCompare('2.jpg', '10.jpg')).toBeLessThan(0)
    expect(naturalCompare('第2话_003.jpg', '第2话_010.jpg')).toBeLessThan(0)
    expect(naturalCompare('a2', 'a2')).toBe(0)
  })

  it('前导零不影响数值序，仍有确定结果', () => {
    expect(naturalCompare('01.jpg', '2.jpg')).toBeLessThan(0)
    expect(naturalCompare('01.jpg', '1.jpg')).not.toBe(0)
  })

  it('字母忽略大小写', () => {
    expect(naturalCompare('Page1.jpg', 'page2.jpg')).toBeLessThan(0)
  })
})

describe('sortPageNames', () => {
  it('返回自然排序的新数组', () => {
    const input = ['10.jpg', '2.jpg', '1.jpg']
    const sorted = sortPageNames(input)
    expect(sorted).toEqual(['1.jpg', '2.jpg', '10.jpg'])
    expect(input).toEqual(['10.jpg', '2.jpg', '1.jpg'])
  })
})

describe('isComicImageName', () => {
  it('识别常见图片扩展名', () => {
    expect(isComicImageName('001.jpg')).toBe(true)
    expect(isComicImageName('dir/002.JPEG')).toBe(true)
    expect(isComicImageName('003.webp')).toBe(true)
  })

  it('过滤目录、隐藏文件与系统垃圾', () => {
    expect(isComicImageName('pages/')).toBe(false)
    expect(isComicImageName('__MACOSX/001.jpg')).toBe(false)
    expect(isComicImageName('.hidden.jpg')).toBe(false)
    expect(isComicImageName('notes.txt')).toBe(false)
    expect(isComicImageName('noext')).toBe(false)
  })
})

describe('classifyComicNames', () => {
  it('图片占比高且自然序列判定为漫画', () => {
    const names = Array.from({ length: 10 }, (_, index) => `${index + 1}.jpg`)
    const result = classifyComicNames(names)
    expect(result.imageRatio).toBe(1)
    expect(result.sequential).toBe(true)
    expect(result.comic).toBe(true)
  })

  it('图片多但页名无序列时不判定为漫画', () => {
    const names = ['cover.jpg', 'scan-a.jpg', 'scan-b.jpg', 'readme.txt']
    const result = classifyComicNames(names)
    expect(result.imageRatio).toBe(0.75)
    expect(result.comic).toBe(false)
  })

  it('空列表不崩溃', () => {
    expect(classifyComicNames([])).toMatchObject({ imageRatio: 0, comic: false })
  })
})

describe('isComicArchiveExt', () => {
  it('zip/cbz/rar/cbr 视为漫画归档', () => {
    expect(isComicArchiveExt('zip')).toBe(true)
    expect(isComicArchiveExt('CBZ')).toBe(true)
    expect(isComicArchiveExt('rar')).toBe(true)
    expect(isComicArchiveExt('cbr')).toBe(true)
    expect(isComicArchiveExt('epub')).toBe(false)
    expect(isComicArchiveExt('7z')).toBe(false)
  })
})

describe('resolveComicDirection', () => {
  it('auto 时压缩包 / epub 走 RTL，目录走 LTR', () => {
    expect(resolveComicDirection('auto', 'zip')).toBe('rtl')
    expect(resolveComicDirection('auto', 'epub')).toBe('rtl')
    expect(resolveComicDirection('auto', 'dir')).toBe('ltr')
  })

  it('显式偏好优先', () => {
    expect(resolveComicDirection('ltr', 'zip')).toBe('ltr')
    expect(resolveComicDirection('rtl', 'dir')).toBe('rtl')
  })
})

describe('pageSpread', () => {
  it('普通两页成组，末页单独显示', () => {
    const pages = [page(0), page(1), page(2)]
    expect(pageSpread(pages, 0).indexes).toEqual([0, 1])
    expect(pageSpread(pages, 2).indexes).toEqual([2])
  })

  it('宽图单独成页', () => {
    const pages = [page(0), page(1, 1600, 900), page(2)]
    expect(pageSpread(pages, 1).indexes).toEqual([1])
  })

  it('空列表与越界索引安全', () => {
    expect(pageSpread([], 0).indexes).toEqual([])
    expect(pageSpread([page(0)], 99).indexes).toEqual([0])
  })
})
