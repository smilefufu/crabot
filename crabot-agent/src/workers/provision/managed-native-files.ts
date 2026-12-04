import { constants } from 'node:fs'
import fs, { type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { ExecutionWorkerRuntimeBinding } from 'crabot-shared/dist/execution-terminal.js'

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const unverified = () => new Error('无法核对工作域的原 CLI 记录。')

/** Resolve Work's mutable directory names through the same pinned original runtime. */
export async function withManagedNativeDirectory<T>(
  runtimeRoot: string,
  original: ExecutionWorkerRuntimeBinding,
  target: string,
  visit: (directory: string) => Promise<T>,
): Promise<T> {
  const uid = process.getuid?.()
  const relative = path.relative(runtimeRoot, target)
  if (process.platform !== 'linux' || !uid || runtimeRoot === '/' || runtimeRoot !== path.resolve(runtimeRoot)
    || target !== path.resolve(target) || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) throw unverified()

  const components = target.slice(1).split('/')
  const runtimeDepth = runtimeRoot.slice(1).split('/').length
  const owner = BigInt(uid)
  let directory = await fs.open('/', directoryFlags)
  try {
    for (const [index, name] of components.entries()) {
      const next = await fs.open('/proc/self/fd/' + directory.fd + '/' + name, directoryFlags)
      const parent = directory
      directory = next
      await parent.close()
      const stat = await directory.stat({ bigint: true })
      const atRuntime = index + 1 === runtimeDepth
      const inRuntime = index + 1 >= runtimeDepth
      if ((stat.uid !== owner && (inRuntime || stat.uid !== 0n))
        || ((stat.mode & 0o022n) !== 0n && !(stat.uid === 0n && (stat.mode & 0o1000n) !== 0n))
        || (atRuntime && ((stat.mode & 0o7777n) !== 0o700n
          || String(stat.dev) !== original.device || String(stat.ino) !== original.inode))) throw unverified()
    }
    return await visit('/proc/self/fd/' + directory.fd)
  } finally {
    await directory.close()
  }
}

export async function openManagedNativeFile(runtimeRoot: string, original: ExecutionWorkerRuntimeBinding, file: string): Promise<FileHandle> {
  if (file !== path.resolve(file)) throw unverified()
  return withManagedNativeDirectory(runtimeRoot, original, path.dirname(file), async directory => {
    const handle = await fs.open(path.join(directory, path.basename(file)), fileFlags)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0) throw unverified()
      return handle
    } catch (error) {
      await handle.close()
      throw error
    }
  })
}
