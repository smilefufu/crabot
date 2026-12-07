import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { readExecutionBootInstance } from './execution-boot-instance-state.js'
import { installedExecutionInstancePlan } from './execution-installed-catalog.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionInstancePlan } from './execution-linux-instance-provisioner.js'
import type { ExecutionPlatformState, ExecutionPlatformStateChange } from './execution-platform-state.js'
import {
  assertExecutionInstallBinding, executionInstallSteps, parseExecutionPlatformInstallRecord,
  type ExecutionInstallBinding, type ExecutionInstallFacts, type ExecutionInstallStep, type ExecutionPlatformInstallRecord,
} from './execution-platform-install.js'

export const executionPlatformUpgradeFile = '/var/lib/crabot-execution/platform-upgrade.json'

export interface ExecutionPlatformUpgradeRecord {
  version: 1
  initial_install_sha256: string
  source_boot_sha256: string | null
  source: ExecutionPlatformInstallRecord
  target: ExecutionPlatformInstallRecord
}
type InstallReader = { read(): ExecutionPlatformInstallRecord | null }
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const invalid = (): never => {
  throw Object.assign(new Error('执行保护代交接无法核验，保留原设施和维护记录。'),
    { code: 'CRABOT_EXECUTION_PLATFORM_UPGRADE_UNVERIFIED' })
}
export function executionInstallDigest(record: ExecutionPlatformInstallRecord): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex')
}

function parse(value: ExecutionPlatformUpgradeRecord): ExecutionPlatformUpgradeRecord {
  if (!value || Object.keys(value).sort().join(',') !== 'initial_install_sha256,source,source_boot_sha256,target,version'
    || value.version !== 1 || !hash(value.initial_install_sha256)
    || value.source_boot_sha256 !== null && !hash(value.source_boot_sha256)) invalid()
  const source = parseExecutionPlatformInstallRecord(value.source)
  const target = parseExecutionPlatformInstallRecord(value.target)
  if (source.phase !== 'prepared' || source.binding.core_id === target.binding.core_id
    || source.operation_id === target.operation_id) return invalid()
  return { ...value, source, target }
}

export class ExecutionPlatformUpgradeJournal {
  private readonly storage: ExecutionPlatformRecordFile<ExecutionPlatformUpgradeRecord>

  constructor(file: string, assertOwner: () => void) {
    this.storage = new ExecutionPlatformRecordFile(file, 131072, assertOwner, parse, invalid)
  }

  read(): ExecutionPlatformUpgradeRecord | null { return this.storage.read() }

  begin(first: ExecutionPlatformInstallRecord, source: ExecutionPlatformInstallRecord, binding: ExecutionInstallBinding,
    operationId: string, sourceBootSha256: string | null): ExecutionPlatformUpgradeRecord {
    assertExecutionInstallBinding(binding)
    if (first.phase !== 'prepared') return invalid()
    const target: ExecutionPlatformInstallRecord = { version: 1, operation_id: operationId,
      binding: structuredClone(binding), phase: 'preparing', steps: [] }
    const value: ExecutionPlatformUpgradeRecord = { version: 1, initial_install_sha256: executionInstallDigest(first),
      source_boot_sha256: sourceBootSha256, source, target }
    this.storage.write(value, (old, next) => {
      if (old && (old.target.phase !== 'prepared' || old.initial_install_sha256 !== next.initial_install_sha256)) invalid()
      if (!isDeepStrictEqual(old?.target ?? first, next.source)) invalid()
      if (old && old.target.operation_id === next.target.operation_id) invalid()
    })
    return this.read()!
  }

  writeTarget(target: ExecutionPlatformInstallRecord): void {
    const current = this.read()
    if (!current) return invalid()
    this.storage.write({ ...current, target }, (previous, next) => {
      if (!previous) return invalid()
      const before = previous.target, after = next.target
      if (before.phase !== 'preparing' || before.operation_id !== after.operation_id
        || !isDeepStrictEqual(before.binding, after.binding)
        || after.steps.length < before.steps.length || after.steps.length > before.steps.length + 1
        || before.steps.some((row, index) => row.status === 'completed' && !isDeepStrictEqual(after.steps[index], row))
        || after.steps.length > before.steps.length && (before.steps.at(-1)?.status === 'dispatching'
          || after.steps.at(-1)?.status !== 'dispatching')
        || after.phase === 'prepared' && before.steps.some(row => row.status !== 'completed')) invalid()
    })
  }
}

/** Only a completed target with an unchanged chain can be read as the effective installed generation. */
export function activeExecutionPlatformInstall(first: InstallReader, upgrade: ExecutionPlatformUpgradeJournal, binding: ExecutionInstallBinding) {
  return {
    read(): ExecutionPlatformInstallRecord {
      const initial = first.read()
      if (initial?.phase === 'preparing' && initial.binding.core_id === binding.core_id
        && initial.binding.profile_sha256 === binding.profile_sha256) {
        const last = initial.steps.at(-1)
        throw Object.assign(new Error('首次准备记录尚未完成。'), {
          code: 'CRABOT_EXECUTION_PLATFORM_UPGRADE_UNVERIFIED', install_reason: 'first_install_incomplete',
          prior_boot_step: last?.step, prior_boot_step_status: last?.status,
        })
      }
      if (!initial || initial.phase !== 'prepared') return invalid()
      const handoff = upgrade.read()
      if (handoff && handoff.initial_install_sha256 !== executionInstallDigest(initial)) return invalid()
      const active = handoff?.target ?? initial
      if (active.phase !== 'prepared' || active.binding.core_id !== binding.core_id
        || active.binding.profile_sha256 !== binding.profile_sha256) return invalid()
      return active
    },
  }
}

/** Common read-only source proof. The caller separately checks these exact parent and mount identities. */
export function readExecutionUpgradeLedger(store: ExecutionPlatformState, accounts: ReadonlyArray<LinuxExecutionInstancePlan['account']>,
  profile: LinuxExecutionInstalledProfile, boot: string) {
  if (store.list('core').some(row => row.phase !== 'idle' || row.birth !== null || row.launch !== null)
    || store.list('domain').some(row => row.state !== 'stopped') || store.list('commitment').length
    || store.list('work_slot').some(row => row.lease !== null)) return invalid()
  const original = new Map(store.list('provision').map(row => [row.instance_id, row]))
  const result = []
  for (const entry of accounts) {
    const plan = installedExecutionInstancePlan(entry, profile)
    if (!original.delete(plan.instance_id) && !entry.enabled) continue
    result.push({ plan, ...readExecutionBootInstance(store, plan, profile, boot) })
  }
  if (original.size) return invalid()
  return result
}

/** Rebinds prepared slots to the target profile while preserving the initial provision receipt reference. */
export function rebindExecutionUpgradeLedger(store: ExecutionPlatformState, original: ReturnType<typeof readExecutionUpgradeLedger>,
  target: LinuxExecutionInstalledProfile): void {
  const changes: ExecutionPlatformStateChange[] = []
  for (const { provision, plan } of original) {
    const next = installedExecutionInstancePlan(plan.account, target)
    if (!isDeepStrictEqual(next, { ...plan, profile_sha256: next.profile_sha256, wait_ms: next.wait_ms })) return invalid()
    if (next.profile_sha256 !== provision.profile_sha256) changes.push({ kind: 'provision', key: plan.instance_id,
      before: provision, after: { ...provision, profile_sha256: next.profile_sha256,
        prepared_profile_sha256: provision.prepared_profile_sha256 ?? provision.profile_sha256 } })
  }
  if (changes.length) store.commit(changes)
}

/** Continue against the same, durably bound target. The driver owns the exact original OS effects. */
export async function prepareExecutionUpgrade(journal: ExecutionPlatformUpgradeJournal, operationId: string,
  binding: ExecutionInstallBinding, driver: {
    apply(step: ExecutionInstallStep): Promise<void>
    observe(step: ExecutionInstallStep): Promise<ExecutionInstallFacts>
  }, assertOwner: () => void): Promise<void> {
  const original = journal.read()
  if (!original || original.target.operation_id !== operationId || !isDeepStrictEqual(original.target.binding, binding)) return invalid()
  const target = original.target
  for (const [index, step] of executionInstallSteps.entries()) {
    let previous = target.steps[index]
    if (!previous) {
      previous = { step, status: 'dispatching' }
      target.steps.push(previous)
      journal.writeTarget(target)
      await driver.apply(step)
    }
    assertOwner()
    const facts = await driver.observe(step)
    assertOwner()
    if (previous.status === 'completed') {
      if (!isDeepStrictEqual(facts, previous.facts)) return invalid()
    } else {
      target.steps[index] = { step, status: 'completed', facts }
      journal.writeTarget(target)
    }
  }
  if (target.phase === 'prepared') return
  for (const row of target.steps) {
    if (!isDeepStrictEqual(await driver.observe(row.step), row.facts)) return invalid()
    assertOwner()
  }
  target.phase = 'prepared'
  journal.writeTarget(target)
}
