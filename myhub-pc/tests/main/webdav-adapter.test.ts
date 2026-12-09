import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebDAVAdapter } from '@main/storage/webdav'

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void

interface Recorded {
  method: string
  url: string
  destination?: string
  range?: string
  body: Buffer
}

let server: Server
let baseURL = ''
let handler: Handler = (_req, res) => res.writeHead(500).end()
let recorded: Recorded[] = []

function adapter(): WebDAVAdapter {
  return new WebDAVAdapter(
    {
      baseURL,
      username: '',
      rootPath: '/',
      allowInsecureTLS: false
    },
    null
  )
}

const MULTISTATUS = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/</d:href>
    <d:propstat><d:prop><d:displayname>dav</d:displayname><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/a.txt</d:href>
    <d:propstat><d:prop><d:displayname>a.txt</d:displayname><d:resourcetype/><d:getcontentlength>5</d:getcontentlength><d:getlastmodified>Wed, 09 Dec 2026 08:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/sub/</d:href>
    <d:propstat><d:prop><d:displayname>sub</d:displayname><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>`

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      recorded.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body,
        ...(typeof req.headers.destination === 'string'
          ? { destination: req.headers.destination }
          : {}),
        ...(typeof req.headers.range === 'string' ? { range: req.headers.range } : {})
      })
      handler(req, res, body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  baseURL = `http://127.0.0.1:${address.port}/dav/`
})

afterAll(async () => {
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('WebDAVAdapter 目录列举', () => {
  it('解析 multistatus 并跳过自身条目', async () => {
    handler = (_req, res) => {
      res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' })
      res.end(MULTISTATUS)
    }
    const dav = adapter()
    const entries = await dav.list('/')
    dav.dispose()

    expect(entries.map((entry) => entry.path).sort()).toEqual(['/a.txt', '/sub'])
    expect(entries.find((entry) => entry.path === '/sub')?.isDir).toBe(true)
    expect(entries.find((entry) => entry.path === '/a.txt')?.size).toBe(5)
  })

  it('无合法 multistatus 时抛 InvalidResponse，绝不返回假空目录', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><body>login</body></html>')
    }
    const dav = adapter()
    await expect(dav.list('/')).rejects.toMatchObject({ code: 'InvalidResponse' })
    dav.dispose()
  })

  it('XML 合法但缺少 multistatus 同样报错', async () => {
    handler = (_req, res) => {
      res.writeHead(207, { 'content-type': 'application/xml' })
      res.end('<d:foo xmlns:d="DAV:"/>')
    }
    const dav = adapter()
    await expect(dav.list('/')).rejects.toMatchObject({ code: 'InvalidResponse' })
    dav.dispose()
  })

  it('404 映射为 NotFound', async () => {
    handler = (_req, res) => res.writeHead(404).end()
    const dav = adapter()
    await expect(dav.list('/missing')).rejects.toMatchObject({ code: 'NotFound' })
    dav.dispose()
  })
})

describe('WebDAVAdapter 写操作', () => {
  it('PUT / MOVE / COPY / DELETE / MKCOL 全部落到正确方法与目标', async () => {
    recorded = []
    handler = (req, res) => {
      if (req.method === 'MKCOL') {
        res.writeHead(405).end()
        return
      }
      if (req.method === 'DELETE') {
        res.writeHead(204).end()
        return
      }
      res.writeHead(201).end()
    }
    const dav = adapter()
    await dav.write('/a.txt', Readable.from([Buffer.from('hello')]), 5)
    await dav.move('/a.txt', '/b.txt')
    await dav.copy('/b.txt', '/c.txt')
    await dav.remove('/c.txt')
    await dav.mkdir('/sub')
    dav.dispose()

    expect(recorded.map((item) => item.method)).toEqual(['PUT', 'MOVE', 'COPY', 'DELETE', 'MKCOL'])
    expect(recorded[0]?.body.toString('utf8')).toBe('hello')
    expect(recorded[1]?.destination).toContain('/dav/b.txt')
    expect(recorded[2]?.destination).toContain('/dav/c.txt')
  })

  it('写操作失败按业务码抛出（404 不触发换址）', async () => {
    handler = (_req, res) => res.writeHead(404).end()
    const dav = adapter()
    await expect(dav.remove('/gone.txt')).rejects.toMatchObject({ code: 'NotFound' })
    dav.dispose()
  })

  it('目标被占用映射为 Busy', async () => {
    handler = (_req, res) => res.writeHead(423).end()
    const dav = adapter()
    await expect(dav.move('/a.txt', '/b.txt')).rejects.toMatchObject({ code: 'Busy' })
    dav.dispose()
  })
})

describe('WebDAVAdapter Range 读取', () => {
  it('206 返回指定区间', async () => {
    recorded = []
    handler = (_req, res) => {
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': 'bytes 2-5/10'
      })
      res.end('cdef')
    }
    const dav = adapter()
    const chunks: Uint8Array[] = []
    for await (const chunk of dav.readRange('/f.bin', { start: 2, end: 5 })) chunks.push(chunk)
    dav.dispose()

    expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')).toBe('cdef')
    expect(recorded[0]?.range).toBe('bytes=2-5')
  })

  it('服务端忽略 Range 返回 200 时跳过前置字节', async () => {
    const full = 'abcdefghij'
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': String(full.length) })
      res.end(full)
    }
    const dav = adapter()
    const chunks: Uint8Array[] = []
    for await (const chunk of dav.readRange('/f.bin', { start: 4 })) chunks.push(chunk)
    dav.dispose()

    expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')).toBe('efghij')
  })
})
