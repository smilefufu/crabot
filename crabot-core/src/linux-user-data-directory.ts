import fs from 'node:fs'
import path from 'node:path'
import { RuntimeRpcError } from 'crabot-shared/dist/runtime-rpc.js'

const unavailable = () => new RuntimeRpcError('NOT_READY', '本人原数据目录无法核验，请检查原路径、归属和写权限。')
const same = (a: fs.BigIntStats, b: fs.BigIntStats) => ['dev', 'ino', 'uid', 'gid', 'mode'].every(
  key => a[key as keyof fs.BigIntStats] === b[key as keyof fs.BigIntStats])

/** Root's read-only directory facts; not an account, lifecycle, installation or policy authorization. */
export function openLinuxUserDataDirectory(uid: number, data_dir: string) {
  const assertRoot = () => {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw unavailable()
  }
  assertRoot()
  if (!Number.isSafeInteger(uid) || uid <= 0 || uid > 0xfffffffe || typeof data_dir !== 'string' || Buffer.byteLength(data_dir) > 4096
    || data_dir === '/' || data_dir !== path.resolve(data_dir) || /[\u0000-\u001f\u007f]/.test(data_dir)) throw unavailable()
  const open = () => {
    assertRoot()
    let fd = fs.openSync('/', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    try {
      for (const part of data_dir.slice(1).split('/')) {
        const next = fs.openSync('/proc/self/fd/' + fd + '/' + part,
          fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
        const previous = fd; fd = next; fs.closeSync(previous)
        const info = fs.fstatSync(fd, { bigint: true })
        if (!info.isDirectory() || ![0n, BigInt(uid)].includes(info.uid)
          || info.mode & 0o022n && !(info.uid === 0n && info.mode & 0o1000n)) throw unavailable()
      }
      const info = fs.fstatSync(fd, { bigint: true })
      if (info.uid !== BigInt(uid) || (info.mode & 0o700n) !== 0o700n || info.mode & 0o022n) throw unavailable()
      return { fd, info }
    } catch (error) { fs.closeSync(fd);throw error }
  }
  const { fd: original, info: identity } = open()
  let active = true
  return Object.freeze({
    data_dir,
    identity: Object.freeze({ device: identity.dev.toString(), inode: identity.ino.toString() }),
    assertCurrent() {
      assertRoot()
      if (!active) throw unavailable()
      const current = open()
      try {
        if (!same(identity, fs.fstatSync(original, { bigint: true })) || !same(identity, current.info)) throw unavailable()
      } finally { fs.closeSync(current.fd) }
    },
    close() {
      if (!active) return
      active = false
      fs.closeSync(original)
    },
  })
}
