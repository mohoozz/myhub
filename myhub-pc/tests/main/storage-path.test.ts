import { describe, expect, it } from 'vitest'
import {
  encodeVirtualPath,
  fileNameOf,
  isRootPath,
  joinPath,
  normalizeVirtualPath,
  parentPath,
  remapPath,
  segmentsOf
} from '@main/storage/path'
import { StorageError } from '@main/storage/errors'

describe('normalizeVirtualPath', () => {
  it('统一分隔符与多余斜杠', () => {
    expect(normalizeVirtualPath('a\\b')).toBe('/a/b')
    expect(normalizeVirtualPath('//a///b/')).toBe('/a/b')
    expect(normalizeVirtualPath('')).toBe('/')
    expect(normalizeVirtualPath('/a/./b')).toBe('/a/b')
  })

  it('拒绝 .. 逃逸与空字节', () => {
    expect(() => normalizeVirtualPath('/a/../b')).toThrow(StorageError)
    expect(() => normalizeVirtualPath('/a/\0b')).toThrow(StorageError)
  })
})

describe('path helpers', () => {
  it('joinPath 拼接', () => {
    expect(joinPath('/', '/a')).toBe('/a')
    expect(joinPath('/a', '/b/c')).toBe('/a/b/c')
    expect(joinPath('/a', '/')).toBe('/a')
  })

  it('parentPath / fileNameOf', () => {
    expect(parentPath('/a/b/c')).toBe('/a/b')
    expect(parentPath('/a')).toBe('/')
    expect(parentPath('/')).toBe('/')
    expect(fileNameOf('/a/b.mkv')).toBe('b.mkv')
    expect(fileNameOf('/')).toBe('')
  })

  it('segmentsOf / encodeVirtualPath', () => {
    expect(segmentsOf('/a b/中文')).toEqual(['a b', '中文'])
    expect(encodeVirtualPath('/a b/中文')).toBe('a%20b/%E4%B8%AD%E6%96%87')
  })

  it('isRootPath', () => {
    expect(isRootPath('/')).toBe(true)
    expect(isRootPath('/a')).toBe(false)
  })

  it('remapPath 只改写精确路径或子路径', () => {
    expect(remapPath('/videos/a.mp4', '/videos/a.mp4', '/movies/a.mp4')).toBe('/movies/a.mp4')
    expect(remapPath('/videos/sub/a.mp4', '/videos', '/movies')).toBe('/movies/sub/a.mp4')
    expect(remapPath('/videos2/a.mp4', '/videos', '/movies')).toBe('/videos2/a.mp4')
    expect(remapPath('/videos/a.mp4', '/other', '/movies')).toBe('/videos/a.mp4')
  })
})
