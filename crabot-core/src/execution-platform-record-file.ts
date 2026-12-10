import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

/** Fixed private record storage for the sole holder of the platform's native write lock. */
export class ExecutionPlatformRecordFile<T> {
  private current?: { record: T; identity: string; sha256: string }

  constructor(private readonly file: string, private readonly maximum: number, private readonly assertOwner: () => void,
    private readonly decode: (value: T) => T, private readonly invalid: () => never, recoverTemporary = false) {
    assertOwner()
    if (recoverTemporary) this.recoverTemporary()
    try { this.current = this.load() } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }

  read(): T | null {
    this.assertOwner()
    if (!this.current) {
      this.verifyParent()
      try { fs.lstatSync(this.file);return this.invalid() } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      return null
    }
    const actual = this.load()
    if (actual.identity !== this.current.identity || actual.sha256 !== this.current.sha256) this.invalid()
    return actual.record
  }

  /** A new sole writer must confirm a published record before accepting an earlier unknown write. */
  confirmDurable(): T | null {
    if (this.read() === null) return null
    const actual = this.load(true)
    if (actual.identity !== this.current!.identity || actual.sha256 !== this.current!.sha256) this.invalid()
    const parent = fs.openSync(path.dirname(this.file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
    return this.read()
  }

  write(value: T, validate?: (previous: T | null, next: T) => void): void {
    this.assertOwner()
    const previous = this.read(), next = this.decode(value)
    validate?.(previous, next)
    const bytes = Buffer.from(JSON.stringify(next) + '\n')
    if (bytes.length > this.maximum) this.invalid()
    // Only one fixed, exclusive temporary record can survive an interrupted write.
    const temporary = this.file + '.tmp'
    let created = false
    try {
      const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
      created = true
      try { fs.writeFileSync(fd, bytes);fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      this.assertOwner();this.read()
      if (previous) fs.renameSync(temporary, this.file)
      else { fs.linkSync(temporary, this.file);fs.unlinkSync(temporary) }
      const parent = fs.openSync(path.dirname(this.file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
      try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
      this.current = this.load()
    } finally {
      if (created) try { fs.unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }

  private verifyParent(): void {
    if (!process.getuid || fs.constants.O_NOFOLLOW === undefined || this.file !== path.resolve(this.file) || this.file === '/') this.invalid()
    const uid = process.getuid!()
    for (let directory = path.dirname(this.file);; directory = path.dirname(directory)) {
      const s = fs.lstatSync(directory), sticky = s.uid === 0 && !!(s.mode & 0o1000)
      if (!s.isDirectory() || fs.realpathSync(directory) !== directory || ![0, uid].includes(s.uid)
        || s.mode & 0o022 && !sticky) this.invalid()
      if (directory === path.dirname(directory)) break
    }
  }

  /** Opt-in scratch recovery under the original native write lease; canonical policy is never reconstructed. */
  private recoverTemporary(): void {
    this.verifyParent()
    const directory = path.dirname(this.file), parent = fs.lstatSync(directory)
    if (parent.uid !== process.getuid!() || parent.mode & 0o022) this.invalid()
    const temporary = this.file + '.tmp'
    let fd: number
    try { fd = fs.openSync(temporary, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;throw error }
    try {
      const original = fs.fstatSync(fd, { bigint: true }), identity = [original.dev, original.ino].join(':')
      if (!original.isFile() || original.uid !== BigInt(process.getuid!()) || (original.mode & 0o7777n) !== 0o600n
        || original.size > BigInt(this.maximum) || ![1n, 2n].includes(original.nlink)) this.invalid()
      let canonical: ReturnType<ExecutionPlatformRecordFile<T>['load']> | undefined
      try { canonical = this.load(original.nlink === 2n, original.nlink) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        if (original.nlink !== 1n) this.invalid()
      }
      if (original.nlink === 2n && canonical?.identity !== identity) this.invalid()
      this.assertOwner();this.verifyParent()
      const current = fs.lstatSync(temporary, { bigint: true })
      if (['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].some(
        key => current[key as keyof typeof current] !== original[key as keyof typeof original])) this.invalid()
      if (canonical) {
        const checked = this.load(false, original.nlink)
        if (checked.identity !== canonical.identity || checked.sha256 !== canonical.sha256) this.invalid()
      } else {
        try { fs.lstatSync(this.file);this.invalid() }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      }
      this.assertOwner()
      fs.unlinkSync(temporary)
      const parentFd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
      try { fs.fsyncSync(parentFd);this.assertOwner() } finally { fs.closeSync(parentFd) }
    } finally { fs.closeSync(fd) }
  }

  private load(sync = false, links = 1n) {
    this.verifyParent()
    const fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const info = fs.fstatSync(fd, { bigint: true })
      if (!info.isFile() || info.uid !== BigInt(process.getuid!()) || (info.mode & 0o7777n) !== 0o600n
        || info.nlink !== links || info.size > BigInt(this.maximum)) this.invalid()
      const bytes = Buffer.alloc(this.maximum + 1);let size = 0, n = 0
      while (size < bytes.length && (n = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n
      if (size > this.maximum) this.invalid()
      const content = bytes.subarray(0, size)
      const record = this.decode(JSON.parse(content.toString('utf8')))
      if (sync) fs.fsyncSync(fd)
      return { record, identity: [info.dev, info.ino].join(':'),
        sha256: createHash('sha256').update(content).digest('hex') }
    } finally { fs.closeSync(fd) }
  }
}
