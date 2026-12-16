import { constants, promises as fs } from 'fs'

export function boundedReceiptReader() {
  let remaining = 8 * 1024 * 1024
  const readOriginal = async (file: string): Promise<string | undefined> => {
    let handle
    try {
      handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = await handle.stat()
      if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size > remaining) throw new Error('unavailable')
      remaining -= stat.size
      const bytes = Buffer.alloc(stat.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== stat.size) throw new Error('unavailable')
      return bytes.toString('utf8', 0, offset)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    } finally { await handle?.close() }
  }
  return readOriginal
}
