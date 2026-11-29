import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export const executionInstallFile = '/var/lib/crabot-execution-install.json'
export const executionInstallSteps = ['state', 'account', 'credentials', 'configuration', 'units', 'platform_parent',
  'infrastructure_parent', 'helpers_parent', 'object_capacity', 'security_policy', 'anchor', 'engine', 'images', 'uplink', 'server'] as const
export type ExecutionInstallStep = typeof executionInstallSteps[number]
export interface ExecutionInstallBinding { core_id: string; profile_sha256: string; boot_id: string }
export type ExecutionInstallFacts = Record<string, string | number>
interface StepRecord { step: ExecutionInstallStep; status: 'dispatching' | 'completed'; facts?: ExecutionInstallFacts }
export interface ExecutionPlatformInstallRecord {
  version: 1
  operation_id: string
  binding: ExecutionInstallBinding
  phase: 'preparing' | 'prepared'
  steps: StepRecord[]
}
const maximum = 32768
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)
const hash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const invalid = (): never => { throw Object.assign(new Error('原执行平台准备记录无法核验；保留原材料，检查记录权限、完整性及匹配发行后显式重试。'), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' }) }
const keys = (v: unknown, expected: string) => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== expected) invalid()
}
function binding(v: ExecutionInstallBinding): void {
  keys(v, 'boot_id,core_id,profile_sha256')
  if (!hash(v.core_id) || !hash(v.profile_sha256) || !uuid(v.boot_id)) invalid()
}
function facts(v: ExecutionInstallFacts): void {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.keys(v).length || Object.keys(v).length > 32) invalid()
  for (const [key, value] of Object.entries(v)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || /password|token|api_key|environment|command|argv/.test(key)
      || (typeof value === 'number' ? !Number.isSafeInteger(value) || value < 0
        : typeof value !== 'string' || value.length > 4096 || value.includes('\0'))) invalid()
  }
}
function decode(v: ExecutionPlatformInstallRecord): ExecutionPlatformInstallRecord {
  keys(v, 'binding,operation_id,phase,steps,version');binding(v.binding)
  if (v.version !== 1 || !uuid(v.operation_id) || !['preparing', 'prepared'].includes(v.phase)
    || !Array.isArray(v.steps) || v.steps.length > executionInstallSteps.length) invalid()
  v.steps.forEach((row, index) => {
    keys(row, row.status === 'completed' ? 'facts,status,step' : 'status,step')
    if (row.step !== executionInstallSteps[index] || !['dispatching', 'completed'].includes(row.status)
      || index < v.steps.length - 1 && row.status !== 'completed') invalid()
    if (row.status === 'completed') facts(row.facts!)
  })
  if (v.phase === 'prepared' && (v.steps.length !== executionInstallSteps.length || v.steps.some(row => row.status !== 'completed'))) invalid()
  return structuredClone(v)
}
function parent(file: string): void {
  if (!process.getuid || fs.constants.O_NOFOLLOW === undefined || file !== path.resolve(file) || file === '/') invalid()
  const uid = process.getuid!()
  for (let directory = path.dirname(file);; directory = path.dirname(directory)) {
    const s = fs.lstatSync(directory), sticky = s.uid === 0 && !!(s.mode & 0o1000)
    if (!s.isDirectory() || fs.realpathSync(directory) !== directory || ![0, uid].includes(s.uid)
      || s.mode & 0o022 && !sticky) invalid()
    if (directory === path.dirname(directory)) break
  }
}
function load(file: string) {
  parent(file)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const s = fs.fstatSync(fd, { bigint: true })
    if (!s.isFile() || s.uid !== BigInt(process.getuid!()) || (s.mode & 0o7777n) !== 0o600n || s.nlink !== 1n || s.size > BigInt(maximum)) invalid()
    const bytes = Buffer.alloc(maximum + 1);let size = 0, n = 0
    while (size < bytes.length && (n = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n
    if (size > maximum) invalid()
    const content = bytes.subarray(0, size)
    return { record: decode(JSON.parse(content.toString('utf8'))), identity: [s.dev, s.ino].join(':'), sha256: createHash('sha256').update(content).digest('hex') }
  } finally { fs.closeSync(fd) }
}
function syncParent(file: string): void {
  const fd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

/** The file argument is for filesystem tests. Production supplies only executionInstallFile. */
export class ExecutionPlatformInstallJournal {
  private current?: ReturnType<typeof load>
  constructor(private readonly file: string, private readonly assertOwner: () => void) {
    assertOwner()
    try { this.current = load(file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  read(): ExecutionPlatformInstallRecord | null {
    this.assertOwner()
    if (!this.current) {
      parent(this.file)
      try { fs.lstatSync(this.file);return invalid() } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      return null
    }
    const actual = load(this.file)
    if (actual.identity !== this.current.identity || actual.sha256 !== this.current.sha256) invalid()
    return actual.record
  }
  write(value: ExecutionPlatformInstallRecord): void {
    this.assertOwner();const previous = this.read(), next = decode(value)
    if (previous && (previous.operation_id !== next.operation_id || !isDeepStrictEqual(previous.binding, next.binding))) invalid()
    const bytes = Buffer.from(JSON.stringify(next) + '\n')
    if (bytes.length > maximum) invalid()
    // One fixed exclusive temporary, so interrupted retries cannot accumulate write files.
    const temporary = this.file + '.tmp';let created = false
    try {
      const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
      created = true
      try { fs.writeFileSync(fd, bytes);fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      this.assertOwner();this.read()
      if (previous) fs.renameSync(temporary, this.file)
      else { fs.linkSync(temporary, this.file);fs.unlinkSync(temporary) }
      syncParent(this.file);this.current = load(this.file)
    } finally {
      if (created) try { fs.unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }
}

interface Driver {
  preflight(): Promise<ExecutionInstallBinding>
  assertFresh(): Promise<void>
  apply(step: ExecutionInstallStep): Promise<ExecutionInstallFacts>
  verify(step: ExecutionInstallStep, original: ExecutionInstallFacts): Promise<void>
}

/** Fixed first-install steps only. The driver is internal trusted OS code, never caller-supplied RPC. */
export async function prepareExecutionPlatform(journal: ExecutionPlatformInstallJournal, driver: Driver, assertOwner: () => void) {
  assertOwner();const expected = structuredClone(await driver.preflight());assertOwner();binding(expected)
  let record = journal.read()
  if (record && !isDeepStrictEqual(record.binding, expected)) invalid()
  if (!record) {
    await driver.assertFresh();assertOwner()
    record = { version: 1, operation_id: randomUUID(), binding: { ...expected }, phase: 'preparing', steps: [] }
    journal.write(record)
  }
  // Prepared platforms belong to the runtime's recovery rules; old SQL contents/services may have legitimately changed.
  if (record.phase === 'prepared') return { operation_id: record.operation_id, prepared: true as const }
  const unknown = record.steps.find(row => row.status === 'dispatching')
  if (unknown) throw Object.assign(new Error('平台准备步骤 ' + unknown.step + ' 的原派发结果未知；核查原服务和准备记录，保留现场，不重复创建。'),
    { code: 'CRABOT_EXECUTION_INSTALL_UNKNOWN', install_step: unknown.step })
  for (const step of executionInstallSteps) {
    const previous = record.steps.find(row => row.step === step)
    if (previous) { await driver.verify(step, structuredClone(previous.facts!));assertOwner();journal.read();continue }
    record.steps.push({ step, status: 'dispatching' });journal.write(record)
    const actual = structuredClone(await driver.apply(step));assertOwner();journal.read();facts(actual)
    await driver.verify(step, structuredClone(actual));assertOwner();journal.read()
    record.steps[record.steps.length - 1] = { step, status: 'completed', facts: structuredClone(actual) };journal.write(record)
  }
  for (const row of record.steps) {
    await driver.verify(row.step, structuredClone(row.facts!));assertOwner();journal.read()
  }
  record.phase = 'prepared';journal.write(record)
  return { operation_id: record.operation_id, prepared: true as const }
}

export function assertExecutionPlatformPrepared(journal: ExecutionPlatformInstallJournal, expected: ExecutionInstallBinding): void {
  binding(expected)
  const record = journal.read()
  if (!record || record.phase !== 'prepared' || !isDeepStrictEqual(record.binding, expected)) invalid()
}
