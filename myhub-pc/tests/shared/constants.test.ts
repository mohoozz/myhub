import { describe, expect, it } from 'vitest'
import { extOf, kindHintOf, mediaTypeOf } from '@shared/constants'

describe('extOf', () => {
  it('取小写扩展名', () => {
    expect(extOf('Movie.MKV')).toBe('mkv')
    expect(extOf('a.b.c.TXT')).toBe('txt')
  })

  it('无扩展名或隐藏文件返回空串', () => {
    expect(extOf('README')).toBe('')
    expect(extOf('.gitignore')).toBe('')
    expect(extOf('trailing.')).toBe('')
  })
})

describe('mediaTypeOf', () => {
  it('按扩展名判定媒体类型', () => {
    expect(mediaTypeOf('第01话.mkv')).toBe('video')
    expect(mediaTypeOf('song.flac')).toBe('audio')
    expect(mediaTypeOf('book.epub')).toBe('novel')
    expect(mediaTypeOf('book.zip')).toBe('comic')
    expect(mediaTypeOf('cover.JPG')).toBe('image')
    expect(mediaTypeOf('notes.txt')).toBe('text')
    expect(mediaTypeOf('archive.7z')).toBe('other')
  })

  it('目录永远是 other', () => {
    expect(mediaTypeOf('Movies', true)).toBe('other')
  })
})

describe('kindHintOf', () => {
  it('漫画 / 小说 / txt 徽标', () => {
    expect(kindHintOf('a.cbz')).toBe('comic')
    expect(kindHintOf('a.epub')).toBe('novel')
    expect(kindHintOf('a.txt')).toBe('novel')
    expect(kindHintOf('a.jpg')).toBeUndefined()
    expect(kindHintOf('folder', true)).toBeUndefined()
  })
})
