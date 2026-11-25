import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionResourceCommitment, ExecutionResourceLedgerSnapshot, ExecutionResourceOwner, ExecutionResourceVector } from './execution-resource-types.js'

const FILE = 'resource-commitments.json'
type CommitmentRef = Pick<ExecutionResourceCommitment, 'commitment_id' | 'owner' | 'execution_id'>

function verifyDirectory(directory: string): void {
  if (typeof process.getuid !== 'function' || fs.constants.O_NOFOLLOW === undefined) throw new Error('Private resource journal requires a qualified Unix host')
  if (directory !== path.resolve(directory) || directory === path.parse(directory).root || fs.realpathSync(directory) !== directory) {
    throw new Error('Resource journal directory is not canonical')
  }
  const uid = process.getuid(), own = fs.lstatSync(directory)
  if (!own.isDirectory() || own.uid !== uid || own.mode & 0o077) throw new Error('Resource journal directory is not private')
  for (let parent = path.dirname(directory);; parent = path.dirname(parent)) {
    const info = fs.lstatSync(parent)
    const trustedTemp = info.uid === 0 && (info.mode & 0o1000) !== 0
    if (!info.isDirectory() || ![0, uid].includes(info.uid) || ((info.mode & 0o022) !== 0 && !trustedTemp)) {
      throw new Error('Resource journal directory has an untrusted ancestor')
    }
    if (parent === path.dirname(parent)) break
  }
}

function openRecord(directory: string, maxBytes: number): number {
  verifyDirectory(directory)
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > 64*1024*1024) throw new Error('Resource journal requires a finite byte limit')
  const fd = fs.openSync(path.join(directory, FILE), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile() || info.uid !== process.getuid!() || info.mode & 0o077 || info.nlink !== 1 || info.size > maxBytes) {
      throw new Error('Resource journal record is not private or exceeds its byte limit')
    }
    return fd
  } catch (error) { fs.closeSync(fd); throw error }
}

function load(directory: string, maxBytes: number): { snapshot: ExecutionResourceLedgerSnapshot; sha256: string } {
  const fd = openRecord(directory, maxBytes)
  try {
    const bytes = Buffer.alloc(maxBytes+1)
    let length = 0, read: number
    while (length < bytes.length && (read = fs.readSync(fd, bytes, length, bytes.length-length, null)) > 0) length += read
    if (length > maxBytes) throw new Error('Resource journal record exceeds its byte limit')
    const content = bytes.subarray(0, length)
    return { snapshot: JSON.parse(content.toString('utf8')), sha256: createHash('sha256').update(content).digest('hex') }
  } finally { fs.closeSync(fd) }
}

function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

/** Single trusted writer only. Filesystem durability does not prove an OS execution stopped. */
export class DurableExecutionResourceLedger extends ExecutionResourceLedger {
  private blocked = false
  private recordHash: string

  constructor(private readonly directory: string, capacity: ExecutionResourceVector,
    instanceLimits: ReadonlyMap<string, ExecutionResourceVector>, private readonly maxBytes: number) {
    const loaded = load(directory, maxBytes)
    super(capacity, instanceLimits, loaded.snapshot)
    this.recordHash = loaded.sha256
  }

  /** Explicit fresh-platform initialization; normal recovery never calls this on ENOENT. */
  static initialize(directory: string): void {
    verifyDirectory(directory)
    const fd = fs.openSync(path.join(directory, FILE), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
    try { fs.writeFileSync(fd, JSON.stringify({ version: 1, commitments: [] })+'\n'); fs.fsyncSync(fd) }
    finally { fs.closeSync(fd) }
    syncDirectory(directory)
  }

  get persistenceBlocked(): boolean { return this.blocked }

  override reserve(owner: ExecutionResourceOwner, execution_id: string, resources: ExecutionResourceVector) {
    this.assertWritable()
    const result = super.reserve(owner, execution_id, resources)
    if (result.status === 'reserved') this.persist()
    return result
  }

  override commit(reference: CommitmentRef): ExecutionResourceCommitment {
    this.assertWritable()
    const result = super.commit(reference)
    this.persist()
    return result
  }

  override markUnknown(reference: CommitmentRef): ExecutionResourceCommitment {
    const result = super.markUnknown(reference)
    this.persist()
    return result
  }

  override release(reference: CommitmentRef, evidence: 'not_dispatched' | 'stopped'): boolean {
    const result = super.release(reference, evidence)
    if (result) this.persist()
    return result
  }

  private assertWritable(): void {
    if (this.blocked) throw new Error('Resource journal unavailable; new execution admission is blocked')
  }

  private persist(): void {
    const temporary = path.join(this.directory, '.'+FILE+'.'+randomUUID()+'.tmp')
    let created = false
    try {
      // A deleted, replaced or newly insecure journal is a fault, not a fresh install.
      if (load(this.directory, this.maxBytes).sha256 !== this.recordHash) throw new Error('Resource journal changed outside its owner')
      const bytes = Buffer.from(JSON.stringify(this.snapshot())+'\n')
      if (bytes.length > this.maxBytes) throw new Error('Resource journal exceeds byte limit')
      const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
      created = true
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.renameSync(temporary, path.join(this.directory, FILE))
      this.recordHash = createHash('sha256').update(bytes).digest('hex')
      syncDirectory(this.directory)
    } catch {
      this.blocked = true
      throw new Error('Resource journal update failed; new execution admission is blocked')
    } finally {
      if (created) {
        try { fs.unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.blocked = true }
      }
    }
  }
}
