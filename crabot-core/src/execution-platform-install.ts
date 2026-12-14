import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'

export const executionInstallFile = '/var/lib/crabot-execution-install.json'
export const executionInstallSteps = ['state', 'account', 'credentials', 'configuration', 'units', 'platform_parent',
  'infrastructure_parent', 'helpers_parent', 'object_capacity', 'security_policy', 'anchor', 'engine', 'images', 'uplink', 'server'] as const
export const linuxUserBaseSteps = ['state', 'account', 'credentials', 'configuration', 'units', 'platform_parent',
  'infrastructure_parent', 'helpers_parent', 'object_capacity'] as const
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
export { binding as assertExecutionInstallBinding, facts as assertExecutionInstallFacts }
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
export { decode as parseExecutionPlatformInstallRecord }
/** The file argument is for filesystem tests. Production supplies only executionInstallFile. */
export class ExecutionPlatformInstallJournal {
  private readonly storage: ExecutionPlatformRecordFile<ExecutionPlatformInstallRecord>
  constructor(file: string, assertOwner: () => void) {
    this.storage = new ExecutionPlatformRecordFile(file, maximum, assertOwner, decode, invalid)
  }
  read(): ExecutionPlatformInstallRecord | null {
    return this.storage.read()
  }
  write(value: ExecutionPlatformInstallRecord): void {
    this.storage.write(value, (previous, next) => {
      if (previous && (previous.operation_id !== next.operation_id || !isDeepStrictEqual(previous.binding, next.binding))) invalid()
    })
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
  const record = await prepareInstallationSteps(journal, driver, assertOwner, false)
  return { operation_id: record.operation_id, prepared: true as const }
}

/** Original first-install prefix only; this does not qualify the anchor, Root service, backend or business. */
export async function prepareLinuxUserExecutionPlatformPrefix(journal: ExecutionPlatformInstallJournal, driver: Driver, assertOwner: () => void) {
  return prepareInstallationSteps(journal, driver, assertOwner, true)
}

async function prepareInstallationSteps(journal: ExecutionPlatformInstallJournal, driver: Driver, assertOwner: () => void, personalBase: boolean) {
  const steps = personalBase ? linuxUserBaseSteps : executionInstallSteps
  if (personalBase && !isDeepStrictEqual(executionInstallSteps.slice(0, steps.length), [...steps])) invalid()
  assertOwner();const expected = structuredClone(await driver.preflight());assertOwner();binding(expected)
  let record = journal.read()
  if (record && !isDeepStrictEqual(record.binding, expected)) {
    if (record.phase === 'preparing' && record.binding.core_id === expected.core_id
      && record.binding.profile_sha256 === expected.profile_sha256) {
      const last = record.steps.at(-1)
      throw Object.assign(new Error('未完成的首次准备记录属于此前开机。'), {
        code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED', install_reason: 'incomplete_install_from_another_boot',
        prior_boot_step: last?.step, prior_boot_step_status: last?.status,
      })
    }
    invalid()
  }
  if (!record) {
    await driver.assertFresh();assertOwner()
    record = { version: 1, operation_id: randomUUID(), binding: { ...expected }, phase: 'preparing', steps: [] }
    journal.write(record)
  }
  // Prepared platforms belong to the runtime's recovery rules; old SQL contents/services may have legitimately changed.
  if (record.phase === 'prepared' && !personalBase) return record
  const unknown = record.steps.slice(0, steps.length).find(row => row.status === 'dispatching')
  if (unknown) throw Object.assign(new Error('平台准备步骤 ' + unknown.step + ' 的原派发结果未知；核查原服务和准备记录，保留现场，不重复创建。'),
    { code: 'CRABOT_EXECUTION_INSTALL_UNKNOWN', install_step: unknown.step })
  for (const step of steps) {
    const previous = record.steps.find(row => row.step === step)
    if (previous) { await driver.verify(step, structuredClone(previous.facts!));assertOwner();journal.read();continue }
    record.steps.push({ step, status: 'dispatching' });journal.write(record)
    const actual = structuredClone(await driver.apply(step));assertOwner();journal.read();facts(actual)
    await driver.verify(step, structuredClone(actual));assertOwner();journal.read()
    record.steps[record.steps.length - 1] = { step, status: 'completed', facts: structuredClone(actual) };journal.write(record)
  }
  for (const row of record.steps.slice(0, steps.length)) {
    await driver.verify(row.step, structuredClone(row.facts!));assertOwner();journal.read()
  }
  if (!personalBase) { record.phase = 'prepared';journal.write(record) }
  return structuredClone(record)
}

export function assertExecutionPlatformPrepared(journal: ExecutionPlatformInstallJournal, expected: ExecutionInstallBinding): void {
  binding(expected)
  const record = journal.read()
  if (!record || record.phase !== 'prepared' || !isDeepStrictEqual(record.binding, expected)) invalid()
}
