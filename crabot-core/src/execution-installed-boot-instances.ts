import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { installedExecutionProvisioning } from './execution-installed-provisioning.js'
import { installedExecutionInstancePlan } from './execution-installed-catalog.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { assertExecutionBootLedgerSettled, executionBootInstanceDigest, executionBootInstanceReplacement, readExecutionBootInstance } from './execution-boot-instance-state.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { readExecutionPriorBootCompletionSource } from './execution-prior-boot-completion.js'
import { ExecutionPriorBootSettlementJournal, executionPriorBootSettlementsDirectory } from './execution-prior-boot-settlement-journal.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { LinuxExecutionInstancePlan, LinuxExecutionPreparedInstance } from './execution-linux-instance-provisioner.js'

type Provisioning = Parameters<typeof installedExecutionProvisioning>
interface Input {
  context: ExecutionBootContext
  profile: Provisioning[0]
  objects: Provisioning[1]
  registry: Provisioning[2]
  assertOwner: Provisioning[3]
  blockedUids: readonly number[]
}
type Retirement = ReturnType<typeof executionBootInstanceReplacement>['retirement_proofs'][number]
type Reason = 'MAINTENANCE' | 'ACCOUNT_UNVERIFIED' | 'SOURCE_UNSETTLED' | 'WORKSPACE_UNVERIFIED' | 'OS_EFFECT_UNKNOWN'
interface Entry {
  uid: number
  instance_id: string
  operation_id: string
  phase: 'pending' | 'blocked' | 'dispatching' | 'observed' | 'applied'
  reason: Reason | null
  autostart: 'off' | 'pending' | 'attempted'
  before_sha256: string | null
  after_sha256: string | null
  retirement_proofs: Retirement[]
}
interface Attempt { boot_id: string; source_boot_id: string; operation_id: string; autostart_invocation_id: string | null; entries: Entry[] }
interface RecordFile { version: 1; current: Attempt; previous: Attempt | null }

const state = '/var/lib/crabot-execution', file = state + '/boot-instances.json'
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hash = (value: unknown): boolean => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const invalid = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const stable = (value: LinuxExecutionPreparedInstance) => ({
  control: { ...value.control, identity: null }, work_slots: value.work_slots.map(row => ({ ...row, identity: null })),
})
function keys(value: unknown, expected: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== expected) invalid()
}
function decodeAttempt(attempt: Attempt): void {
  keys(attempt, 'autostart_invocation_id,boot_id,entries,operation_id,source_boot_id')
  if (!controlUuid(attempt.boot_id) || !controlUuid(attempt.source_boot_id) || attempt.boot_id === attempt.source_boot_id
    || !controlUuid(attempt.operation_id) || attempt.autostart_invocation_id !== null && !/^[a-f0-9]{32}$/.test(attempt.autostart_invocation_id)
    || !Array.isArray(attempt.entries) || attempt.entries.length > 200) invalid()
  const ids = new Set<string>()
  for (const [index, entry] of attempt.entries.entries()) {
    keys(entry, 'after_sha256,autostart,before_sha256,instance_id,operation_id,phase,reason,retirement_proofs,uid')
    if (!Number.isSafeInteger(entry.uid) || entry.uid < 1 || entry.uid > 0xfffffffe
      || index > 0 && entry.uid <= attempt.entries[index - 1].uid || ids.has(entry.instance_id)
      || !hash(entry.instance_id) || !controlUuid(entry.operation_id)
      || !['pending', 'blocked', 'dispatching', 'observed', 'applied'].includes(entry.phase)
      || !['off', 'pending', 'attempted'].includes(entry.autostart)
      || entry.autostart !== 'off' && (entry.phase !== 'applied' || attempt.autostart_invocation_id === null)
      || entry.reason !== null && !['MAINTENANCE', 'ACCOUNT_UNVERIFIED', 'SOURCE_UNSETTLED', 'WORKSPACE_UNVERIFIED', 'OS_EFFECT_UNKNOWN'].includes(entry.reason)
      || !Array.isArray(entry.retirement_proofs) || entry.retirement_proofs.length > 65) invalid()
    ids.add(entry.instance_id)
    const attempted = ['dispatching', 'observed', 'applied'].includes(entry.phase)
    const verified = entry.phase === 'observed' || entry.phase === 'applied'
    if (attempted ? !hash(entry.before_sha256) : entry.before_sha256 !== null) invalid()
    if (verified ? !hash(entry.after_sha256) : entry.after_sha256 !== null || entry.retirement_proofs.length > 0) invalid()
    for (const proof of entry.retirement_proofs) {
      keys(proof, 'helper_invocation_id,key,kind,operation_id,sha256')
      if (!['control_dispatch', 'work_dispatch'].includes(proof.kind) || !controlUuid(proof.key)
        || !controlUuid(proof.operation_id) || !hash(proof.sha256)
        || proof.helper_invocation_id !== null && !/^[a-f0-9]{32}$/.test(proof.helper_invocation_id)) invalid()
    }
  }
}
function decode(value: RecordFile): RecordFile {
  keys(value, 'current,previous,version')
  if (value.version !== 1) return invalid()
  decodeAttempt(value.current)
  if (value.previous !== null) {
    decodeAttempt(value.previous)
    if (value.current.source_boot_id !== value.previous.boot_id || value.current.operation_id === value.previous.operation_id) return invalid()
  }
  return structuredClone(value)
}
const open = (assertOwner: Input['assertOwner']) => new ExecutionPlatformRecordFile(file, 1048576, assertOwner, decode, invalid)
const owns = (current: Attempt, context: ExecutionBootContext) => current.operation_id === context.operation_id
  && current.boot_id === context.binding.boot_id && current.source_boot_id === context.source_boot_id

function originalAttempt(input: Input, journal: ReturnType<typeof open>): RecordFile {
  const previous = journal.read(), context = input.context
  if (previous && owns(previous.current, context)) return previous
  if (previous && previous.current.boot_id !== context.source_boot_id) return invalid()
  const entries = input.registry.read().filter(account => account.enabled).map(account => ({
    uid: account.uid, instance_id: installedExecutionInstancePlan(account, input.profile).instance_id, operation_id: randomUUID(),
    phase: 'pending' as const, reason: null, autostart: 'off' as const, before_sha256: null, after_sha256: null, retirement_proofs: [],
  })).sort((a, b) => a.uid - b.uid)
  const record: RecordFile = { version: 1, previous: previous?.current ?? null,
    current: { boot_id: context.binding.boot_id, source_boot_id: context.source_boot_id, operation_id: context.operation_id, autostart_invocation_id: null, entries } }
  journal.write(record)
  return record
}

/** Source eligibility belongs to the original registration and SQLite ledger. */
function source(plan: LinuxExecutionInstancePlan, store: ExecutionPlatformState, input: Input, sourceBootId: string, previousEntries: readonly Entry[],
  facilities: ReturnType<typeof installedExecutionProvisioning>) {
  const completedSource = () => {
    if (!store.read('provision', plan.instance_id)?.prior_boot_settlement) return null
    return readExecutionPriorBootCompletionSource(store, plan.account.uid, plan.instance_id,
      new ExecutionPriorBootSettlementJournal(executionPriorBootSettlementsDirectory, plan.account.uid, input.assertOwner), plan.profile_sha256)
  }
  let originalBoot = sourceBootId, settled = false
  const control = store.read('control_slot', plan.control_baseline_id)
  if (control?.identity.boot_id !== originalBoot) {
    const proved = completedSource()
    if (!proved || control?.identity.boot_id !== proved) return invalid()
    originalBoot = proved;settled = true
  }
  const original = readExecutionBootInstance(store, plan, input.profile, originalBoot)
  const provisioned = facilities.boot.source(plan, original.provision)
  const previous = previousEntries.find(row => row.instance_id === plan.instance_id && row.phase === 'applied')
  if (!provisioned || !isDeepStrictEqual(stable(provisioned), stable(original))) return invalid()
  if (provisioned.control.identity.boot_id !== originalBoot && !previous && !settled && completedSource() !== originalBoot) return invalid()
  return original
}

type Stage = (plan: LinuxExecutionInstancePlan, prepared: LinuxExecutionPreparedInstance) => () => void

async function recoverEntry(input: Input, store: ExecutionPlatformState, journal: ReturnType<typeof open>, record: RecordFile, entry: Entry,
  assertRequest: () => void, stage: Stage): Promise<boolean> {
  const facilities = installedExecutionProvisioning(input.profile, input.objects, input.registry, input.assertOwner)
  let writeFailed = false
  const save = () => {
    try { journal.write(record) } catch (error) { writeFailed = true;throw error }
  }
  let reason: Reason = 'ACCOUNT_UNVERIFIED'
  try {
    const plan = facilities.resolve(entry.uid)
    if (plan.instance_id !== entry.instance_id) invalid()
    const current = () => {
      input.assertOwner();store.assertAvailable();journal.read();assertRequest()
      if (!isDeepStrictEqual(facilities.resolve(entry.uid), plan)) invalid()
    }
    current()
    reason = 'SOURCE_UNSETTLED'
    if (entry.phase === 'observed' && store.read('control_slot', plan.control_baseline_id)?.identity.boot_id === record.current.boot_id) {
      const actual = readExecutionBootInstance(store, plan, input.profile, record.current.boot_id)
      if (executionBootInstanceDigest(actual) !== entry.after_sha256) invalid()
      reason = 'OS_EFFECT_UNKNOWN'
      const resources = await facilities.boot.observe(plan, entry.operation_id, current)
      if (!isDeepStrictEqual(resources, { control: actual.control, work_slots: actual.work_slots })) invalid()
      const publish = stage(plan, resources)
      current();entry.phase = 'applied';entry.reason = null;save();publish()
      return true
    }
    const original = source(plan, store, input, record.current.source_boot_id, record.previous?.entries ?? [], facilities), before = executionBootInstanceDigest(original)
    let prepared
    if (entry.phase === 'pending' || entry.phase === 'blocked') {
      reason = 'WORKSPACE_UNVERIFIED'
      facilities.boot.verifySource(plan, current)
      entry.before_sha256 = before;entry.phase = 'dispatching';entry.reason = 'OS_EFFECT_UNKNOWN';save()
      reason = 'OS_EFFECT_UNKNOWN'
      prepared = await facilities.boot.prepare(plan, entry.operation_id, current)
    } else {
      if (entry.before_sha256 !== before) invalid()
      reason = 'OS_EFFECT_UNKNOWN'
      prepared = await facilities.boot.observe(plan, entry.operation_id, current)
    }
    current()
    if (executionBootInstanceDigest(source(plan, store, input, record.current.source_boot_id, record.previous?.entries ?? [], facilities)) !== before) invalid()
    const changed = executionBootInstanceReplacement(original, prepared, record.current.boot_id)
    if (entry.phase === 'observed' && (entry.after_sha256 !== changed.after_sha256
      || !isDeepStrictEqual(entry.retirement_proofs, changed.retirement_proofs))) invalid()
    const publish = stage(plan, prepared)
    entry.phase = 'observed';entry.after_sha256 = changed.after_sha256;entry.retirement_proofs = changed.retirement_proofs;save()
    current()
    store.commit(changed.changes)
    const actual = readExecutionBootInstance(store, plan, input.profile, record.current.boot_id)
    if (executionBootInstanceDigest(actual) !== changed.after_sha256) invalid()
    entry.phase = 'applied';entry.reason = null;save();publish()
    return true
  } catch (error) {
    input.assertOwner();store.assertAvailable()
    if (writeFailed || entry.phase === 'applied') throw error
    if (entry.phase === 'pending') entry.phase = 'blocked'
    entry.reason = reason;save()
    console.error('[crabot-execution-boot] uid=' + entry.uid + ' code=' + reason)
    return false
  }
}

async function restore(input: Input): Promise<void> {
  const journal = open(input.assertOwner), record = originalAttempt(input, journal)
  const store = new ExecutionPlatformState(state, input.profile.state_limits, input.assertOwner)
  try {
    for (const entry of record.current.entries) {
      if (entry.phase === 'applied' || entry.phase === 'blocked') continue
      if (entry.phase === 'pending' && input.blockedUids.includes(entry.uid)) {
        entry.phase = 'blocked';entry.reason = 'MAINTENANCE';journal.write(record);continue
      }
      await recoverEntry(input, store, journal, record, entry, () => {}, () => () => {})
    }
  } finally { store.close() }
}

/** Read the full predecessor's receipt and original SQL only; no intent or replacement is published. */
function verifyInterruptedSource(input: Input, previous: ExecutionBootContext): void {
  input.assertOwner()
  const journal = open(input.assertOwner), record = journal.read()
  if (!record || input.context.source_boot_id !== previous.binding.boot_id
    || record.current.boot_id !== previous.binding.boot_id || record.current.source_boot_id !== previous.source_boot_id
    || record.current.operation_id !== previous.operation_id) return invalid()
  const store = new ExecutionPlatformState(state, input.profile.state_limits, input.assertOwner, true)
  try {
    const facilities = installedExecutionProvisioning(input.profile, input.objects, input.registry, input.assertOwner)
    assertExecutionBootLedgerSettled(store)
    const accounts = input.registry.read().filter(account => account.enabled)
    if (accounts.length !== record.current.entries.length) return invalid()
    for (const account of accounts) {
      const plan = facilities.resolve(account.uid), entry = record.current.entries.find(row => row.uid === account.uid)
      if (!entry || entry.phase !== 'applied' || entry.instance_id !== plan.instance_id) return invalid()
      const original = source(plan, store, input, input.context.source_boot_id, record.current.entries, facilities)
      if (executionBootInstanceDigest({ ...original, retired: [] }) !== entry.after_sha256) return invalid()
      input.assertOwner();journal.read()
    }
    assertExecutionBootLedgerSettled(store)
    input.assertOwner();journal.read()
  } finally { store.close() }
}

function readCurrent(journal: ReturnType<typeof open>, context: ExecutionBootContext): RecordFile {
  const record = journal.read()
  if (!record || !owns(record.current, context)) return invalid()
  return record
}

function armAutostart(input: Input, invocationId: string): void {
  const journal = open(input.assertOwner), record = readCurrent(journal, input.context)
  const targets = record.current.entries
  if (!/^[a-f0-9]{32}$/.test(invocationId) || record.current.autostart_invocation_id !== null) return invalid()
  record.current.autostart_invocation_id = invocationId
  const accounts = input.registry.read()
  for (const entry of targets) {
    const account = accounts.find(a => a.uid === entry.uid)
    if (entry.phase === 'applied' && account?.enabled && account.autostart
      && installedExecutionInstancePlan(account, input.profile).instance_id === entry.instance_id) entry.autostart = 'pending'
  }
  journal.write(record)
}

function openRepair(input: Input) {
  const journal = open(input.assertOwner), record = readCurrent(journal, input.context)
  const blocked = () => {
    journal.read()
    return new Set(record.current.entries.filter(entry => entry.phase !== 'applied').map(entry => entry.instance_id))
  }
  return {
    blocked,
    settlementTarget: (plan: LinuxExecutionInstancePlan) => {
      journal.read()
      const entry = record.current.entries.find(row => row.uid === plan.account.uid && row.instance_id === plan.instance_id)
      if (!entry) return invalid()
      return { operation_id: entry.operation_id, phase: entry.phase, reason: entry.reason }
    },
    autostartTargets: (invocationId: string) => {
      journal.read()
      if (record.current.autostart_invocation_id !== invocationId) return []
      return record.current.entries.filter(entry => entry.autostart === 'pending').map(entry => entry.uid)
    },
    claimAutostart: (invocationId: string, uid: number): boolean => {
      journal.read()
      if (record.current.autostart_invocation_id !== invocationId) return false
      const entry = record.current.entries.find(item => item.uid === uid && item.autostart === 'pending')
      if (!entry) return false
      const account = input.registry.read().find(a => a.uid === uid)
      if (!account?.enabled || !account.autostart || installedExecutionInstancePlan(account, input.profile).instance_id !== entry.instance_id) return false
      entry.autostart = 'attempted';journal.write(record)
      return true
    },
    repair: async (store: ExecutionPlatformState, plan: LinuxExecutionInstancePlan, current: () => void, stage: Stage): Promise<boolean> => {
      journal.read()
      const entry = record.current.entries.find(item => item.instance_id === plan.instance_id && item.uid === plan.account.uid)
      if (!entry || entry.phase === 'applied') return false
      // The existing startup surface already owns this UID mutation and checks the live maintenance gate.
      current()
      if (!await recoverEntry(input, store, journal, record, entry, current, stage)) return invalid()
      return true
    },
  }
}

async function verify(input: Input) {
  const journal = open(input.assertOwner), original = readCurrent(journal, input.context)
  if (original.current.entries.some(entry => entry.phase === 'pending' || entry.phase === 'observed')) return invalid()
  const store = new ExecutionPlatformState(state, input.profile.state_limits, input.assertOwner, true)
  const facilities = installedExecutionProvisioning(input.profile, input.objects, input.registry, input.assertOwner)
  try {
    for (const entry of original.current.entries) {
      if (entry.phase !== 'applied') continue
      const plan = facilities.resolve(entry.uid)
      if (plan.instance_id !== entry.instance_id) return invalid()
      const actual = readExecutionBootInstance(store, plan, input.profile, input.context.binding.boot_id)
      const prepared = await facilities.boot.observe(plan, entry.operation_id, () => { input.assertOwner();journal.read();store.assertAvailable() })
      if (!isDeepStrictEqual(prepared, { control: actual.control, work_slots: actual.work_slots })) return invalid()
    }
  } finally { store.close() }
  const { boot_id, source_boot_id, operation_id, entries } = original.current
  const targets = entries.map(({ uid, instance_id, operation_id }) => ({ uid, instance_id, operation_id }))
  return { instances: entries.length, restored: entries.filter(entry => entry.phase === 'applied').length,
    instances_sha256: digest({ boot_id, source_boot_id, operation_id, targets }) }
}

/** Root-only diagnostic projection. A status read does not confer readiness. */
export function readExecutionBootInstanceIssues(bootId: string) {
  if (!controlUuid(bootId)) return invalid()
  const journal = open(() => {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) invalid()
  }).read()
  if (journal?.current.boot_id !== bootId) return []
  return journal.current.entries.filter(entry => entry.phase !== 'applied').map(({ uid, instance_id, phase, reason }) => ({
    uid, instance_id, phase, reason: reason ?? 'OS_EFFECT_UNKNOWN',
  }))
}

export const installedBootInstances = { restore, verify, openRepair, armAutostart, verifyInterruptedSource }
