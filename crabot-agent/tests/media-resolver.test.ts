import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fetchRemoteImage, MAX_IMAGE_SIZE, resolveImageBlocks, formatMessageContent } from '../src/agent/media-resolver.js'
import * as protection from '../src/engine/execution-protection.js'
import type { ChannelMessage } from '../src/types.js'

const TMP = './test-data/media-resolver-test'

describe('remote image execution boundary', () => {
  const url = 'https://example.invalid/image.png'
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('refuses unqualified host downloads before making the request', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => { throw new Error('host connection unavailable') })
    await expect(fetchRemoteImage(url)).resolves.toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('cancels the response when the decoded body crosses the byte limit', async () => {
    const chunk = new Uint8Array(MAX_IMAGE_SIZE / 2)
    let remaining = 3
    const cancel = vi.fn()
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (remaining-- > 0) controller.enqueue(chunk)
      else controller.close()
    })
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 })
    // A small header cannot be used as proof of the actual content length.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-length': '42' } })))
    try {
      await expect(fetchRemoteImage(url)).resolves.toBeNull()
      expect(pull).toHaveBeenCalledTimes(3)
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      if (!body.locked) await body.cancel()
    }
  })
})

function msg(content: ChannelMessage['content']): ChannelMessage {
  return {
    platform_message_id: 'm1',
    session: { session_id: 's', channel_id: 'admin-web', type: 'private' },
    sender: { platform_user_id: 'master', platform_display_name: 'Master' },
    content,
    platform_timestamp: '2026-06-11T00:00:00Z',
  } as ChannelMessage
}

describe('media[] 多图注入', () => {
  let img1: string
  let img2: string

  beforeAll(async () => {
    await fs.mkdir(TMP, { recursive: true })
    img1 = path.resolve(TMP, 'a.png')
    img2 = path.resolve(TMP, 'b.jpg')
    await fs.writeFile(img1, Buffer.from('89504e470d0a1a0a', 'hex'))
    await fs.writeFile(img2, Buffer.from('ffd8ffe0', 'hex'))
  })
  afterAll(async () => {
    await fs.rm(TMP, { recursive: true, force: true })
  })

  it('一条消息 media[] 两张图 → 两个 ImageBlock', async () => {
    const blocks = await resolveImageBlocks([
      msg({
        type: 'image',
        text: '两张图',
        media: [
          { media_url: img1, mime_type: 'image/png' },
          { media_url: img2, mime_type: 'image/jpeg' },
        ],
        media_url: img1,
      }),
    ])
    expect(blocks).toHaveLength(2)
    expect(blocks[0].source.media_type).toBe('image/png')
    expect(blocks[1].source.media_type).toBe('image/jpeg')
  })

  it('media[] 混合图片+文件 → 只注入图片', async () => {
    const blocks = await resolveImageBlocks([
      msg({
        type: 'image',
        media: [
          { media_url: img1, mime_type: 'image/png' },
          { media_url: path.resolve(TMP, 'doc.pdf'), mime_type: 'application/pdf', filename: 'doc.pdf' },
        ],
        media_url: img1,
      }),
    ])
    expect(blocks).toHaveLength(1)
  })

  it('遗留单 media_url 路径不回归', async () => {
    const blocks = await resolveImageBlocks([
      msg({ type: 'image', media_url: img1, mime_type: 'image/png' }),
    ])
    expect(blocks).toHaveLength(1)
  })

  it('formatMessageContent：media[] 渲染多行标记', () => {
    const out = formatMessageContent(
      msg({
        type: 'image',
        text: '看这些',
        media: [
          { media_url: img1, mime_type: 'image/png', filename: 'a.png' },
          { media_url: '/x/doc.pdf', mime_type: 'application/pdf', filename: 'doc.pdf' },
        ],
        media_url: img1,
      })
    )
    expect(out).toContain('看这些')
    expect(out).toContain('[图片: a.png]')
    expect(out).toContain('[文件: doc.pdf]')
  })
})

describe('惰性媒体：图片从 file_path 注入 + 文件 status/handle 渲染', () => {
  beforeAll(async () => {
    await fs.mkdir(TMP, { recursive: true })
  })
  afterAll(async () => {
    await fs.rm(TMP, { recursive: true, force: true })
  })

  it('图片用 file_path（无 media_url）也能注入 ImageBlock', async () => {
    const img = path.resolve(TMP, 'c.png')
    await fs.writeFile(img, Buffer.from('89504e470d0a1a0a', 'hex'))
    const blocks = await resolveImageBlocks([
      msg({ type: 'image', file_path: img, status: 'ready', mime_type: 'image/png' }),
    ])
    expect(blocks).toHaveLength(1)
    expect(blocks[0].source.media_type).toBe('image/png')
  })

  it('未下载文件渲染含文件名 + 未下载提示 + handle', () => {
    const out = formatMessageContent(
      msg({ type: 'file', filename: 'report.pdf', size: 12_000_000, status: 'not_fetched', handle: 'fm_abc123' }),
    )
    expect(out).toContain('report.pdf')
    expect(out).toContain('未下载')
    expect(out).toContain('load_tool_family("messaging")')
    expect(out).toContain('fm_abc123')
  })

  it('已就绪文件渲染暴露可读路径', () => {
    const out = formatMessageContent(
      msg({ type: 'file', filename: 'a.pdf', status: 'ready', file_path: '/data/media/om.pdf' }),
    )
    expect(out).toContain('/data/media/om.pdf')
  })
})
