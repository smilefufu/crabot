import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { readExecutionPriorBootSource } from './execution-prior-boot-source.js'
import { readExecutionPriorBootObjects, readExecutionPriorBootInventory, verifyExecutionPriorBootSavedPlans } from './execution-prior-boot-objects.js'
import { readExecutionPriorBootNativeExit } from './execution-prior-boot-native-exit.js'
import { executionPriorBootRemovalTargets, removeExecutionPriorBootObjects } from './execution-prior-boot-removal.js'
import { ExecutionPriorBootSettlementJournal, executionPriorBootSettlementContext, executionPriorBootSettlementProof, type ExecutionPriorBootSettlementAttempt } from './execution-prior-boot-settlement-journal.js'
import { executionPriorBootSettlementChanges } from './execution-prior-boot-settlement-state.js'
import { readExecutionPriorBootCompletion } from './execution-prior-boot-completion.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import type { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import type { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { LinuxExecutionInstancePlan, LinuxExecutionPreparedInstance } from './execution-linux-instance-provisioner.js'
import type { ExecutionInstancePrepared, ExecutionInstanceRecovered } from './execution-startup-types.js'
import type { ExecutionInstanceProvision } from './execution-platform-state-types.js'
import type { installedBootInstances } from './execution-installed-boot-instances.js'

interface Configuration {
  directory: string
  plans: string
  node: string
  helpers_parent: string
  context: ExecutionBootContext
  profile: LinuxExecutionInstalledProfile
  egressImage: string
}
interface Dependencies {
  store: ExecutionPlatformState
  ledger: SqliteExecutionResourceLedger
  domains: SqliteExecutionDomainRegistry
  platform: Pick<ExecutionOpenSandboxClient, 'containers' | 'sandboxContainers' | 'container' | 'removeStoppedContainer'>
  native: Parameters<typeof readExecutionPriorBootNativeExit>[0]['native']
  assertOwner(): void
  resolve(uid: number): LinuxExecutionInstancePlan
  assertAvailable(plan: LinuxExecutionInstancePlan): void
  target(plan: LinuxExecutionInstancePlan): ReturnType<ReturnType<typeof installedBootInstances.openRepair>['settlementTarget']>
  qualify(): Promise<boolean>
  inventory(): { inventory: Buffer; inventory_sha256: string }
  sourceReceipt(plan: LinuxExecutionInstancePlan, original: ExecutionInstanceProvision): LinuxExecutionPreparedInstance | null
  prepare(uid: number, assertCurrent: () => void): Promise<ExecutionInstancePrepared>
  notifyCapacityChanged(): void
}
type RecordFile = NonNullable<ReturnType<ExecutionPriorBootSettlementJournal['read']>>
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const notReady = (): never => { throw new ExecutionControlError('NOT_READY') }
const stable = (value: LinuxExecutionPreparedInstance) => ({ control: { ...value.control, identity: null },
  work_slots: value.work_slots.map(row => ({ ...row, identity: null, lease: null })) })

/** The authenticated startup surface holds this UID's mutation. Only the installed Root factory supplies these dependencies. */
export class ExecutionPriorBootInstanceRecovery {
  private readonly config: Configuration
  constructor(configuration: Configuration, private readonly dependencies: Dependencies) { this.config = structuredClone(configuration) }

  async recover(uid: number, assertRequest: () => void): Promise<ExecutionInstanceRecovered> {
    const d = this.dependencies, c = this.config
    let stage = 'verify_target'
    try {
      const plan = structuredClone(d.resolve(uid))
      const assertTarget = () => {
        d.assertOwner();d.store.assertAvailable();assertRequest()
        if (plan.account.uid !== uid || !isDeepStrictEqual(d.resolve(uid), plan)) throw new ExecutionControlError('STALE_INSTANCE')
        d.target(plan)
      }
      const current = () => { assertTarget();d.assertAvailable(plan) }
      // Qualification claims the shared backend peers before the availability gate uses them.
      assertTarget()
      if (await d.qualify() !== true) return notReady()
      current()
      const target = d.target(plan)
      let journal = this.open(uid), record = journal?.read() ?? null
      if (d.store.read('provision', plan.instance_id)?.prior_boot_settlement && !record) return unknown()
      if (record && ['committing', 'committed'].includes(record.current.phase)) {
        stage = 'verify_sql_outcome'
        const completed = readExecutionPriorBootCompletion(d.store, uid, plan.instance_id, journal!, plan.profile_sha256)
        if (!completed || completed.proof.operation_id !== record.current.origin.operation_id) return unknown()
        const changes = executionPriorBootSettlementChanges(completed.attempt.origin.source, completed.proof)
        const exact = changes.every(row => isDeepStrictEqual(d.store.read(row.kind, row.key),
          row.kind === 'provision' ? { ...row.after, profile_sha256: plan.profile_sha256 } : row.after))
        if (target.phase === 'applied' || exact || d.store.read('control_slot', plan.control_baseline_id)?.identity.boot_id === c.context.binding.boot_id) {
          stage = 'publish_memory';this.publishCompleted(completed)
          if (record.current.phase === 'committing') {
            current();record.current.phase = 'committed';journal!.write(record)
          }
          stage = 'prepare_facilities'
          return await this.prepare(plan, current)
        }
        if (record.current.phase !== 'committed') return unknown()
      }
      if (record?.current.phase === 'committing') return unknown()
      if (target.phase !== 'blocked' || target.reason !== 'SOURCE_UNSETTLED') return notReady()
      stage = 'read_source'
      const source = readExecutionPriorBootSource(d.store, plan, c.profile, c.context.binding.boot_id, c.node)
      const assertSource = () => {
        current()
        if (!isDeepStrictEqual(readExecutionPriorBootSource(d.store, plan, c.profile, c.context.binding.boot_id, c.node), source)) return unknown()
        const receipt = d.sourceReceipt(plan, source.provision)
        if (!receipt || !isDeepStrictEqual(stable(receipt), stable({ control: source.control, work_slots: source.work_slots }))) return unknown()
      }
      assertSource()
      const planInput = () => ({ source, context: c.context, account: plan.account, plans: c.plans, egressImage: c.egressImage })
      const objectInput = () => ({ ...planInput(), ...d.inventory() })
      const observeNative = (objects: ExecutionPriorBootSettlementAttempt['origin']['objects'], check: () => void) => readExecutionPriorBootNativeExit({
        source, binding: c.context.binding, domains: objects.domains, helpers_parent: c.helpers_parent, native: d.native, assertCurrent: check,
      })
      if (!record || record.current.phase === 'committed') {
        stage = 'verify_original_objects'
        const objects = await readExecutionPriorBootObjects({ ...objectInput(), platform: d.platform, assertCurrent: assertSource });assertSource()
        stage = 'verify_native_exit'
        const native_exit = await observeNative(objects, assertSource);assertSource()
        const attempt: ExecutionPriorBootSettlementAttempt = {
          origin: { uid, gid: plan.account.gid, operation_id: randomUUID(), binding: c.context.binding,
            boot_operation_id: c.context.operation_id, instance_operation_id: target.operation_id, source, objects, native_exit },
          phase: 'removing', final_native_exit: null,
          targets: executionPriorBootRemovalTargets({ instance_id: plan.instance_id, uid, gid: plan.account.gid,
            source_boot_id: source.source_boot_id, core_id: c.context.binding.core_id }, objects),
        }
        const completed = structuredClone(attempt)
        completed.phase = 'ready';completed.final_native_exit = structuredClone(native_exit)
        for (const row of completed.targets) row.state = 'absent'
        d.store.validateChanges(executionPriorBootSettlementChanges(source, executionPriorBootSettlementProof(completed)))
        stage = 'persist_intent'
        if (!journal) journal = this.open(uid, true)!
        const next: RecordFile = { version: 1, current: attempt, previous: record?.current ?? null }
        assertSource();journal.write(next);record = next
      }
      if (!journal || !record || !['removing', 'ready'].includes(record.current.phase)) return unknown()
      if (record.current.origin.uid !== uid || record.current.origin.gid !== plan.account.gid || !isDeepStrictEqual(record.current.origin.source, source)) return unknown()
      const expectedContext = { binding: c.context.binding, boot_operation_id: c.context.operation_id, instance_operation_id: target.operation_id }
      const previousContext = executionPriorBootSettlementContext(record.current)
      if (!isDeepStrictEqual(previousContext, expectedContext)) {
        stage = 'continue_boot_intent'
        if (previousContext.binding.boot_id === expectedContext.binding.boot_id
          || previousContext.binding.core_id !== expectedContext.binding.core_id
          || previousContext.binding.profile_sha256 !== expectedContext.binding.profile_sha256) return unknown()
        verifyExecutionPriorBootSavedPlans({ ...planInput(), assertCurrent: assertSource }, record.current.origin.objects)
        const next = structuredClone(record)
        next.current.continuation = expectedContext;next.current.phase = 'removing';next.current.final_native_exit = null
        assertSource();journal.write(next);record = next
      }
      const ownedJournal = journal
      let active = record
      const original = active.current.origin, context = executionPriorBootSettlementContext(active.current)
      if (!isDeepStrictEqual(context, expectedContext)) return unknown()
      const originalCurrent = () => {
        assertSource()
        if (d.target(plan).operation_id !== context.instance_operation_id || !isDeepStrictEqual(ownedJournal.read(), active)) return unknown()
        verifyExecutionPriorBootSavedPlans({ ...planInput(), assertCurrent: current }, original.objects)
        const inventory = readExecutionPriorBootInventory({ ...objectInput(), assertCurrent: current })
        if (!active.current.continuation && inventory.inventory_sha256 !== original.objects.boot_inventory_sha256) return unknown()
        return inventory.object_ids
      }
      const save = (next: RecordFile) => { originalCurrent();ownedJournal.write(next);active = next }
      originalCurrent();stage = 'verify_native_exit'
      await observeNative(original.objects, originalCurrent);originalCurrent()
      stage = 'remove_original_objects'
      const retained = (values: unknown[]) => {
        const inventory = originalCurrent()
        if (values.some(value => !inventory.has((value as { Id: string }).Id))) return unknown()
        return values
      }
      await removeExecutionPriorBootObjects({ scope: { instance_id: plan.instance_id, uid, gid: plan.account.gid,
        source_boot_id: source.source_boot_id, core_id: c.context.binding.core_id }, original: original.objects, targets: active.current.targets,
        platform: {
          containers: async id => retained(await d.platform.containers(id)),
          sandboxContainers: async id => retained(await d.platform.sandboxContainers(id)),
          container: async id => {
            const value = await d.platform.container(id), inventory = originalCurrent()
            if (value !== null && !inventory.has(id)) return unknown()
            return value
          },
          removeStoppedContainer: id => d.platform.removeStoppedContainer(id),
        }, assertCurrent: originalCurrent, persist: targets => {
          const next = structuredClone(active);next.current.targets = structuredClone([...targets]);save(next);return true
        } })
      originalCurrent();stage = 'verify_native_exit'
      const final = await observeNative(original.objects, originalCurrent);originalCurrent()
      if (active.current.phase === 'removing') {
        const next = structuredClone(active);next.current.final_native_exit = final;next.current.phase = 'ready';save(next)
      }
      const proof = executionPriorBootSettlementProof(active.current), changes = executionPriorBootSettlementChanges(source, proof)
      const publish = d.domains.stagePriorBootSettlement(source, proof)
      originalCurrent();stage = 'dispatch_sql'
      const next = structuredClone(active);next.current.phase = 'committing';save(next)
      originalCurrent();stage = 'commit_sql'
      d.store.commitAndConfirm(changes)
      // Finish the confirmed accounting fact synchronously even if the client expires before its response.
      stage = 'publish_memory';publish();d.notifyCapacityChanged()
      d.assertOwner();d.store.assertAvailable()
      const done = structuredClone(active);done.current.phase = 'committed';ownedJournal.write(done);active = done
      stage = 'prepare_facilities'
      return await this.prepare(plan, current)
    } catch (error) {
      console.error('[crabot-execution-recovery] uid=' + uid + ' stage=' + stage + ' code=' + (error instanceof ExecutionControlError ? error.code : 'OUTCOME_UNKNOWN'))
      if (error instanceof ExecutionControlError) throw error
      return unknown()
    }
  }

  private publishCompleted(completed: NonNullable<ReturnType<typeof readExecutionPriorBootCompletion>>): void {
    const d = this.dependencies, source = completed.attempt.origin.source
    const commitments = d.ledger.snapshot().commitments, domains = d.domains.snapshot().domains
    if (!source.commitments.some(row => commitments.some(actual => actual.commitment_id === row.commitment_id))
      && source.domains.every(row => isDeepStrictEqual(domains.find(actual => actual.domain_id === row.domain_id), { ...row, state: 'stopped', stop_requested: true }))) return
    d.domains.stagePriorBootSettlement(source, completed.proof)();d.notifyCapacityChanged()
  }

  private async prepare(plan: LinuxExecutionInstancePlan, current: () => void): Promise<ExecutionInstanceRecovered> {
    current()
    let prepared = false
    try {
      const result = await this.dependencies.prepare(plan.account.uid, current);current()
      if (!result || Object.keys(result).sort().join(',') !== 'instance_id,prepared,uid' || result.uid !== plan.account.uid
        || result.instance_id !== plan.instance_id || result.prepared !== true) return unknown()
      prepared = true
    } catch { current();console.error('[crabot-execution-recovery] uid=' + plan.account.uid + ' stage=prepare_facilities code=NOT_READY') }
    return { uid: plan.account.uid, instance_id: plan.instance_id, settled: true, prepared }
  }

  private open(uid: number, create = false): ExecutionPriorBootSettlementJournal | null {
    const directory = this.config.directory
    this.dependencies.assertOwner()
    try { fs.lstatSync(directory) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (!create) return null
      const parent = path.dirname(directory), info = fs.lstatSync(parent)
      if (directory !== path.resolve(directory) || fs.realpathSync(parent) !== parent || !info.isDirectory()
        || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700) return unknown()
      fs.mkdirSync(directory, { mode: 0o700 })
      const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    }
    return new ExecutionPriorBootSettlementJournal(directory, uid, this.dependencies.assertOwner)
  }
}
