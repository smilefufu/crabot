import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { persistBoundChannelFile } from 'crabot-shared/dist/media-fetch/bound-file.js'
import type { MediaHandleRecord } from 'crabot-shared'

// MediaFetchManager uses this same upper bound for a known attachment size.
const MAX_BYTES = 100 * 1024 * 1024
type CacheMetadata = Pick<MediaHandleRecord, 'filename' | 'size' | 'downloaded_file_path'>

function extension(record: CacheMetadata): string {
  const suffix = extname(record.filename ?? '')
  return /^\.[A-Za-z0-9]{1,8}$/.test(suffix) ? suffix : '.bin'
}

function cacheId(id: string, sha256: string): string {
  return createHash('sha256').update(id + ':' + sha256).digest('hex')
}

export async function checkWechatFileLocation(dir: string, record: CacheMetadata, file: string): Promise<void> {
  const suffix = extension(record)
  if (dirname(file) !== dir || !file.endsWith(suffix) || !/^[a-f0-9]{64}$/.test(basename(file, suffix))) throw new Error('微信原附件缓存位置不符。')
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600
    || stat.size > MAX_BYTES || (record.size !== undefined && stat.size !== record.size) || await realpath(file) !== file)) {
    throw new Error('微信原附件缓存内容或归属不符。')
  }
}

export async function checkWechatCachedFile(dir: string, id: string, record: CacheMetadata, file: string): Promise<void> {
  await checkWechatFileLocation(dir, record, file)
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await fd.stat()
    if (!before.isFile() || before.size > MAX_BYTES) throw new Error('微信原附件不是已保存的文件。')
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of fd.createReadStream({ autoClose: false, highWaterMark: 65536 })) {
      size += chunk.length
      if (size > before.size) throw new Error('微信原附件大小已改变。')
      hash.update(chunk)
    }
    const after = await lstat(file)
    if (size !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.ctimeMs !== before.ctimeMs
      || basename(file) !== cacheId(id, hash.digest('hex')) + extension(record)) throw new Error('微信原附件的保存内容已改变。')
  } finally {
    await fd.close()
  }
}

export async function persistWechatCacheFile(dir: string, id: string, record: CacheMetadata, bytes: Buffer): Promise<string> {
  const key = cacheId(id, createHash('sha256').update(bytes).digest('hex'))
  if (record.downloaded_file_path && record.downloaded_file_path !== join(dir, key + extension(record))) throw new Error('重新获取的微信原附件与已保存的内容不同。')
  return persistBoundChannelFile(dir, key, extension(record), bytes)
}

export async function downloadWechatOriginalFile(url: string, dir: string, id: string, record: MediaHandleRecord,
  signal: AbortSignal, requireCurrent: () => Promise<void>): Promise<{ filePath: string; size: number; mimeType?: string }> {
  const source = new URL(url)
  if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password) throw new Error('微信原附件地址无法核实。')
  const response = await fetch(url, { signal })
  if (!response.ok || !response.body) throw new Error('微信原附件无法下载。')
  const limit = Math.min(record.size ?? MAX_BYTES, MAX_BYTES)
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get('content-length')) > limit) throw new Error('微信原附件大小不符。')
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new Error('微信原附件大小不符。')
      parts.push(value)
    }
  } finally {
    await reader.cancel().catch(() => { })
  }
  if (record.size !== undefined && size !== record.size) throw new Error('微信原附件大小不符。')
  await requireCurrent()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const filePath = await persistWechatCacheFile(dir, id, record, Buffer.concat(parts, size))
  await requireCurrent()
  return { filePath, size, ...(record.mime_type ? { mimeType: record.mime_type } : {}) }
}
