import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

function verifyDirectory(directory: string): void {
  if (typeof process.getuid !== 'function' || fs.constants.O_NOFOLLOW === undefined) throw new Error('Private execution journal requires a qualified Unix host')
  if (directory !== path.resolve(directory) || directory === path.parse(directory).root || fs.realpathSync(directory) !== directory) {
    throw new Error('Execution journal directory is not canonical')
  }
  const uid = process.getuid(), own = fs.lstatSync(directory)
  if (!own.isDirectory() || own.uid !== uid || own.mode & 0o077) throw new Error('Execution journal directory is not private')
  for (let parent = path.dirname(directory);; parent = path.dirname(parent)) {
    const info = fs.lstatSync(parent)
    const trustedTemp = info.uid === 0 && (info.mode & 0o1000) !== 0
    if (!info.isDirectory() || ![0, uid].includes(info.uid) || ((info.mode & 0o022) !== 0 && !trustedTemp)) {
      throw new Error('Execution journal directory has an untrusted ancestor')
    }
    if (parent === path.dirname(parent)) break
  }
}

function openRecord(directory: string, file: string, maxBytes: number): number {
  verifyDirectory(directory)
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > 64*1024*1024) throw new Error('Execution journal requires a finite byte limit')
  const fd = fs.openSync(path.join(directory, file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile() || info.uid !== process.getuid!() || info.mode & 0o077 || info.nlink !== 1 || info.size > maxBytes) {
      throw new Error('Execution journal record is not private or exceeds its byte limit')
    }
    return fd
  } catch (error) { fs.closeSync(fd); throw error }
}

function load<T>(directory: string, file: string, maxBytes: number, sync = false): { snapshot: T; sha256: string; bytes: Buffer; mode: number } {
  const fd = openRecord(directory, file, maxBytes)
  try {
    const bytes = Buffer.alloc(maxBytes+1)
    let length = 0, read: number
    while (length < bytes.length && (read = fs.readSync(fd, bytes, length, bytes.length-length, null)) > 0) length += read
    if (length > maxBytes) throw new Error('Execution journal record exceeds its byte limit')
    const content = bytes.subarray(0, length)
    if (sync) fs.fsyncSync(fd)
    return { snapshot: JSON.parse(content.toString('utf8')), sha256: createHash('sha256').update(content).digest('hex'), bytes: content, mode: fs.fstatSync(fd).mode }
  } finally { fs.closeSync(fd) }
}

function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

/** Fixed private snapshots; one trusted writer holds the platform OS lock. */
export class PrivateExecutionJournal<T> {
  readonly initial: T
  private recordHash: string

  constructor(private readonly directory: string, private readonly file: string, private readonly maxBytes: number) {
    checkName(file)
    const loaded=load<T>(directory,file,maxBytes)
    this.initial=loaded.snapshot;this.recordHash=loaded.sha256
  }

  static initialize<T>(directory: string, file: string, snapshot: T): void {
    checkName(file);verifyDirectory(directory)
    const fd=fs.openSync(path.join(directory,file),fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600)
    try{fs.writeFileSync(fd,JSON.stringify(snapshot)+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
    syncDirectory(directory)
  }

  write(snapshot: T): void {
    this.requireCurrent()
    this.replace(Buffer.from(JSON.stringify(snapshot)+'\n'))
  }

  /** Recharges only this original private record; never serializes its parsed snapshot. */
  republish(): void {
    const original = this.requireCurrent()
    this.replace(original.bytes)
    if ((this.requireCurrent().mode & 0o777) !== 0o600) throw new Error('Republished execution journal mode changed')
  }

  private replace(bytes: Buffer): void {
    const temporary=path.join(this.directory,'.'+this.file+'.'+randomUUID()+'.tmp')
    let created=false
    try {
      if(bytes.length>this.maxBytes)throw new Error('Execution journal exceeds byte limit')
      const fd=fs.openSync(temporary,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600)
      created=true
      try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
      fs.renameSync(temporary,path.join(this.directory,this.file))
      this.recordHash=createHash('sha256').update(bytes).digest('hex')
      syncDirectory(this.directory)
    }finally{
      if(created)try{fs.unlinkSync(temporary)}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
    }
  }

  confirmDurable(): void {
    this.requireCurrent(true)
    syncDirectory(this.directory)
  }

  remove(): void {
    this.requireCurrent()
    fs.unlinkSync(path.join(this.directory, this.file))
    syncDirectory(this.directory)
  }

  private requireCurrent(sync = false) {
    const loaded = load<T>(this.directory, this.file, this.maxBytes, sync)
    if (loaded.sha256 !== this.recordHash) throw new Error('Execution journal changed outside its owner')
    return loaded
  }
}

function checkName(file: string): void {
  if(!/^(?:[a-z][a-z0-9-]{0,63}|[a-f0-9]{64})\.json$/.test(file))throw new Error('Execution journal filename must be fixed')
}

export { verifyDirectory as verifyPrivateExecutionJournalDirectory, syncDirectory as syncPrivateExecutionJournalDirectory }
