import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'

/** Idempotent writes for an authenticated original resource. A retry may compare the same bytes; it never overwrites a previous original. */
export async function persistBoundFeishuMedia(dir: string, id: string, extension: string, bytes: Buffer): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(id) || !/^\.[a-zA-Z0-9]{1,8}$/.test(extension)
    || await realpath(dir) !== dir) throw Error('不能核实飞书原附件目录。')
  const source = await lstat(dir)
  if (!source.isDirectory() || source.uid !== process.getuid?.() || (source.mode & 0o022)) throw Error('不能核实飞书原附件目录。')
  const file = join(dir, id + extension)
  let created = true
  const fd = await open(file, 'wx', 0o600).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    created = false
    return open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  })
  try {
    if (created) await fd.writeFile(bytes)
    const stat = await fd.stat()
    if (!stat.isFile() || stat.uid !== source.uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size !== bytes.length) throw Error('原附件内容或归属已改变。')
    if (!created) {
      const part = Buffer.alloc(Math.min(64 * 1024, stat.size))
      for (let offset = 0; offset < stat.size;) {
        const { bytesRead } = await fd.read(part, 0, Math.min(part.length, stat.size - offset), offset)
        if (!bytesRead || !part.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead))) throw Error('原附件内容已改变。')
        offset += bytesRead
      }
    }
    await fd.sync()
    const check = await lstat(file)
    if (check.dev !== stat.dev || check.ino !== stat.ino || check.ctimeMs !== stat.ctimeMs || await realpath(file) !== file) throw Error('原附件位置已改变。')
    const folder = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      const unchanged = await folder.stat()
      if (unchanged.dev !== source.dev || unchanged.ino !== source.ino) throw Error('原附件目录已改变。')
      await folder.sync()
    } finally { await folder.close() }
    return file
  } finally { await fd.close() }
}
