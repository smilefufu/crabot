import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { assertExecutionInstallBinding, assertExecutionInstallFacts, type ExecutionInstallBinding, type ExecutionInstallFacts,
  type ExecutionPlatformInstallJournal, type ExecutionPlatformInstallRecord } from './execution-platform-install.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { executionInstallDigest } from './execution-platform-upgrade.js'

export const executionBootRecoveryFile = '/var/lib/crabot-execution/boot-recovery.json'
export const executionBootSteps = ['runtime_directories', 'host_network', 'platform_parent', 'infrastructure_parent', 'helpers_parent',
  'object_capacity', 'security_policy', 'anchor', 'engine', 'backend_images', 'uplink', 'server', 'instances'] as const
export type ExecutionBootStep = typeof executionBootSteps[number]

interface BootStepRecord { step: ExecutionBootStep; status: 'dispatching' | 'completed'; facts?: ExecutionInstallFacts }
interface BootAttempt {
  operation_id: string
  binding: ExecutionInstallBinding
  source_boot_id: string
  phase: 'recovering' | 'prepared'
  steps: BootStepRecord[]
}
interface BootRecordFields {
  initial_install_sha256: string
  previous: BootAttempt | null
  current: BootAttempt
}
type BootRecord = BootRecordFields & ({ version: 1 | 3 } | { version: 2; interrupted: BootAttempt })
export interface ExecutionBootContext {
  operation_id: string
  binding: ExecutionInstallBinding
  source_boot_id: string
}
interface BootDriver {
  preflight(context: ExecutionBootContext): Promise<void>
  preflightInterrupted?(context: ExecutionBootContext, source: { previous: BootAttempt; interrupted: BootAttempt }): Promise<void>
  preflightPoolInterrupted?(context: ExecutionBootContext, source: BootAttempt): Promise<void>
  dispatch(step: ExecutionBootStep, context: ExecutionBootContext): Promise<ExecutionInstallFacts | void>
  /** Only for a nested operation that owns and rechecks its own prior dispatch records. */
  resume?(step: ExecutionBootStep, context: ExecutionBootContext): Promise<void>
  /** Return facts only after identifying an effect of this exact attempt. */
  observe(step: ExecutionBootStep, context: ExecutionBootContext, original?: ExecutionInstallFacts): Promise<ExecutionInstallFacts | null>
}

type InstallReader = Pick<ExecutionPlatformInstallJournal, 'read'>
const uuid = (value: unknown): boolean => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const invalid = (): never => {
  throw Object.assign(new Error('整机恢复记录或原设施无法核验，保留原记录。'), { code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED' })
}
function keys(value: unknown, expected: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== expected) invalid()
}
function decodeAttempt(attempt: BootAttempt): void {
  keys(attempt, 'binding,operation_id,phase,source_boot_id,steps')
  assertExecutionInstallBinding(attempt.binding)
  if (!uuid(attempt.operation_id) || !uuid(attempt.source_boot_id) || attempt.source_boot_id === attempt.binding.boot_id
    || !['recovering', 'prepared'].includes(attempt.phase) || !Array.isArray(attempt.steps)
    || attempt.steps.length > executionBootSteps.length) invalid()
  attempt.steps.forEach((row, index) => {
    keys(row, row?.status === 'completed' || row?.facts !== undefined ? 'facts,status,step' : 'status,step')
    if (row.step !== executionBootSteps[index] || !['dispatching', 'completed'].includes(row.status)
      || index < attempt.steps.length - 1 && row.status !== 'completed') invalid()
    if (row.status === 'completed' || row.facts !== undefined) assertExecutionInstallFacts(row.facts!)
  })
  if (attempt.phase === 'prepared' && (attempt.steps.length !== executionBootSteps.length
    || attempt.steps.some(row => row.status !== 'completed'))) invalid()
}
function sameRelease(a: ExecutionInstallBinding, b: ExecutionInstallBinding): boolean {
  return a.core_id === b.core_id && a.profile_sha256 === b.profile_sha256
}
function sharedInterruption(attempt: BootAttempt): boolean {
  const last = attempt.steps.at(-1)
  return attempt.phase === 'recovering' && (last?.step === 'uplink' || last?.step === 'server')
    && last.status === 'dispatching' && last.facts === undefined
    && attempt.steps.find(row => row.step === 'backend_images')?.facts?.stopped_objects === 0
}
function poolInterruption(attempt: BootAttempt): boolean {
  return attempt.phase === 'recovering' && attempt.steps.length === executionBootSteps.length && attempt.steps.at(-1)?.step === 'instances'
}
function decode(record: BootRecord): BootRecord {
  keys(record, record?.version === 2 ? 'current,initial_install_sha256,interrupted,previous,version' : 'current,initial_install_sha256,previous,version')
  if (![1, 2, 3].includes(record.version) || typeof record.initial_install_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.initial_install_sha256)) invalid()
  decodeAttempt(record.current)
  if (record.previous !== null) {
    decodeAttempt(record.previous)
    if ((record.version === 3 ? !poolInterruption(record.previous) : record.previous.phase !== 'prepared')
      || record.current.source_boot_id !== record.previous.binding.boot_id
      || !sameRelease(record.previous.binding, record.current.binding) || record.previous.operation_id === record.current.operation_id) invalid()
  }
  if (record.version === 3 && !record.previous) invalid()
  if (record.version === 2) {
    decodeAttempt(record.interrupted)
    const previous = record.previous, interrupted = record.interrupted
    if (!previous || !sharedInterruption(interrupted) || !sameRelease(interrupted.binding, record.current.binding)
      || interrupted.source_boot_id !== previous.binding.boot_id || interrupted.binding.boot_id === record.current.binding.boot_id
      || new Set([previous.operation_id, interrupted.operation_id, record.current.operation_id]).size !== 3) invalid()
  }
  return structuredClone(record)
}

export class ExecutionPlatformBootJournal {
  private readonly storage: ExecutionPlatformRecordFile<BootRecord>
  constructor(file: string, assertOwner: () => void) {
    this.storage = new ExecutionPlatformRecordFile(file, 262144, assertOwner, decode, invalid)
  }
  read(): BootRecord | null { return this.storage.read() }
  readForGeneration(first: ExecutionPlatformInstallRecord, sourceBootSha256?: string | null): BootRecord | null {
    const record = this.read()
    if (record?.current.phase === 'prepared' && record.initial_install_sha256 !== executionInstallDigest(first)
      && sourceBootSha256 === bootDigest(record)) return null
    return record
  }
  write(record: BootRecord, sourceBootSha256?: string | null): void {
    this.storage.write(record, (previous, next) => {
      if (!previous || previous.current.phase === 'prepared' && previous.initial_install_sha256 !== next.initial_install_sha256
        && sourceBootSha256 === bootDigest(previous)) {
        if (next.version !== 1 || next.previous !== null || next.current.phase !== 'recovering' || next.current.steps.length !== 0) invalid()
        return
      }
      if (previous.initial_install_sha256 !== next.initial_install_sha256) invalid()
      const old = previous.current, now = next.current
      if (old.binding.boot_id !== now.binding.boot_id) {
        if (now.steps.length !== 0 || now.phase !== 'recovering') invalid()
        if (old.phase === 'prepared') {
          if (next.version !== 1 || !isDeepStrictEqual(next.previous, old)) invalid()
        } else if (next.version === 3) {
          if (!poolInterruption(old) || !isDeepStrictEqual(next.previous,old)) invalid()
        } else if (previous.version !== 1 || next.version !== 2 || !sharedInterruption(old)
          || !isDeepStrictEqual(next.previous, previous.previous) || !isDeepStrictEqual(next.interrupted, old)) invalid()
        return
      }
      if (previous.version !== next.version || previous.version === 2 && (next.version !== 2 || !isDeepStrictEqual(previous.interrupted, next.interrupted))
        || !isDeepStrictEqual(previous.previous, next.previous) || !isDeepStrictEqual(old.binding, now.binding)
        || old.operation_id !== now.operation_id || old.source_boot_id !== now.source_boot_id
        || old.phase === 'prepared' && !isDeepStrictEqual(old, now)
        || now.steps.length < old.steps.length || now.steps.length > old.steps.length + 1
        || now.steps.length > old.steps.length && (old.steps.at(-1)?.status === 'dispatching' || now.steps.at(-1)?.status !== 'dispatching')
        || old.steps.some((row, i) => row.status === 'completed' ? !isDeepStrictEqual(row, now.steps[i])
          : row.facts !== undefined && !isDeepStrictEqual(row.facts, now.steps[i].facts))) invalid()
    })
  }
}

export function bootDigest(record: BootRecord): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex')
}

function firstInstall(journal: InstallReader, target: ExecutionInstallBinding): ExecutionPlatformInstallRecord {
  assertExecutionInstallBinding(target)
  const first = journal.read()
  if (!first || !sameRelease(first.binding, target)) return invalid()
  if (first.phase !== 'prepared') throw Object.assign(new Error('首次准备记录尚未完成。'), {
    code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED', install_reason: 'first_install_incomplete',
  })
  return first
}
function checkOrigin(record: BootRecord, first: ExecutionPlatformInstallRecord): void {
  if (!sameRelease(record.current.binding, first.binding) || record.initial_install_sha256 !== executionInstallDigest(first)
    || !record.previous && record.current.source_boot_id !== first.binding.boot_id) invalid()
}

export function assertExecutionBootPrepared(install: InstallReader, recovery: ExecutionPlatformBootJournal,
  target: ExecutionInstallBinding): ExecutionBootContext | null {
  const first = firstInstall(install, target)
  if (first.binding.boot_id === target.boot_id) return null
  const record = recovery.read()
  if (!record || record.current.phase !== 'prepared' || !isDeepStrictEqual(record.current.binding, target)) return invalid()
  checkOrigin(record, first)
  const { operation_id, binding, source_boot_id } = record.current
  return { operation_id, binding, source_boot_id }
}

/** Runs only while holding the same native platform lock as first install and Root. */
export async function prepareExecutionBoot(install: InstallReader, recovery: ExecutionPlatformBootJournal,
  target: ExecutionInstallBinding, driver: BootDriver, assertOwner: () => void, sourceBootSha256?: string | null): Promise<void> {
  assertOwner()
  target = structuredClone(target)
  const first = firstInstall(install, target)
  if (first.binding.boot_id === target.boot_id) return
  const original = recovery.readForGeneration(first, sourceBootSha256)
  if (original) checkOrigin(original, first)
  if (original?.previous?.binding.boot_id === target.boot_id) return invalid()
  const interrupted = original?.version === 1 && original.previous && original.current.binding.boot_id !== target.boot_id
    && sharedInterruption(original.current) && driver.preflightInterrupted ? original : null
  const poolInterrupted = original && original.current.binding.boot_id !== target.boot_id && poolInterruption(original.current)
    && driver.preflightPoolInterrupted ? original.current : null
  if (original && original.current.binding.boot_id !== target.boot_id && original.current.phase !== 'prepared' && !interrupted && !poolInterrupted) {
    const last = original.current.steps.at(-1)
    throw Object.assign(new Error('上一次开机恢复尚未核验为已完成，保留原记录。'), {
      code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED',
      install_reason: 'incomplete_recovery_from_another_boot',
      prior_boot_step: last?.step,
      prior_boot_step_status: last?.status,
    })
  }
  const resuming = original?.current.binding.boot_id === target.boot_id
  let record: BootRecord
  if (resuming) record = original!
  else if (poolInterrupted) {
    record = {version:3,initial_install_sha256:executionInstallDigest(first),previous:poolInterrupted,
      current:{operation_id:randomUUID(),binding:target,source_boot_id:poolInterrupted.binding.boot_id,phase:'recovering',steps:[]}}
  } else if (interrupted) {
    record = {
      version: 2, initial_install_sha256: executionInstallDigest(first), previous: interrupted.previous!, interrupted: interrupted.current,
      current: { operation_id: randomUUID(), binding: target, source_boot_id: interrupted.previous!.binding.boot_id, phase: 'recovering', steps: [] },
    }
  } else {
    record = {
      version: 1, initial_install_sha256: executionInstallDigest(first), previous: original?.current ?? null,
      current: { operation_id: randomUUID(), binding: target, source_boot_id: original?.current.binding.boot_id ?? first.binding.boot_id,
        phase: 'recovering', steps: [] },
    }
  }
  if (record.version === 2 && !driver.preflightInterrupted) return invalid()
  if (record.version === 3 && !driver.preflightPoolInterrupted) return invalid()
  const { current } = record
  const context = () => ({ operation_id: current.operation_id, binding: { ...current.binding }, source_boot_id: current.source_boot_id })
  const verifyOwner = () => {
    assertOwner()
    if (executionInstallDigest(firstInstall(install, target)) !== record.initial_install_sha256) invalid()
    recovery.read()
  }
  await driver.preflight(context());verifyOwner()
  if (poolInterrupted) { await driver.preflightPoolInterrupted!(context(),structuredClone(poolInterrupted));verifyOwner() }
  if (interrupted) {
    await driver.preflightInterrupted!(context(), { previous: interrupted.previous!, interrupted: interrupted.current });verifyOwner()
  }
  if (!resuming) recovery.write(record, sourceBootSha256)
  for (const [index, step] of executionBootSteps.entries()) {
    let originalStep = current.steps[index]
    if (!originalStep) {
      originalStep = { step, status: 'dispatching' }
      current.steps.push(originalStep);recovery.write(record)
      const receipt = await driver.dispatch(step, context());verifyOwner()
      if (receipt !== undefined) {
        assertExecutionInstallFacts(receipt)
        originalStep.facts = structuredClone(receipt)
        recovery.write(record)
      }
    } else if (originalStep.status === 'dispatching' && originalStep.facts === undefined && driver.resume) {
      await driver.resume(step, context());verifyOwner()
    }
    const actual = await driver.observe(step, context(), structuredClone(originalStep.facts));verifyOwner()
    if (!actual) throw Object.assign(new Error('原整机恢复步骤结果未知，保留派发及原设施。'), { code: 'CRABOT_EXECUTION_BOOT_UNKNOWN', boot_step: step })
    assertExecutionInstallFacts(actual)
    if (originalStep.facts !== undefined && !isDeepStrictEqual(originalStep.facts, actual)) invalid()
    if (originalStep.status === 'completed') continue
    current.steps[index] = { step, status: 'completed', facts: structuredClone(actual) }
    recovery.write(record)
  }
  if (current.phase !== 'prepared') {
    for (const row of current.steps) {
      const actual = await driver.observe(row.step, context(), structuredClone(row.facts));verifyOwner()
      if (!isDeepStrictEqual(row.facts, actual)) invalid()
    }
    current.phase = 'prepared'
    recovery.write(record)
  }
}
