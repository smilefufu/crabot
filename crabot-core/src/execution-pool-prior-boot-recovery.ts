import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { readExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-source.js'
import { readExecutionPoolPriorBootObjects, verifyExecutionPoolPriorBootSavedPlans } from './execution-pool-prior-boot-objects.js'
import { readExecutionOriginalBackendInventory } from './execution-prior-boot-objects.js'
import { readExecutionPoolPriorBootNativeExit } from './execution-pool-prior-boot-native-exit.js'
import { executionPoolPriorBootRemovalTargets, removeExecutionPoolPriorBootObjects } from './execution-pool-prior-boot-removal.js'
import { ExecutionPoolPriorBootSettlementJournal, executionPoolPriorBootSettlementContext, executionPoolPriorBootSettlementSource,
  executionPoolPriorBootSettlementDomains, executionPoolPriorBootSettlementProof, type ExecutionPoolPriorBootSettlementAttempt } from './execution-pool-prior-boot-settlement-journal.js'
import { executionPoolPriorBootSettlementChanges } from './execution-pool-prior-boot-settlement-state.js'
import { readExecutionPoolPriorBootCompletion } from './execution-pool-prior-boot-completion.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { LinuxExecutionPoolAccountPlan } from './execution-pool-account-types.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import type { OpenSandboxCreateReceipt } from './execution-opensandbox-types.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'
import type { ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'
import type { ExecutionPoolInstancePriorBootSettlement } from './execution-platform-state-types.js'
import type { ExecutionInstancePrepared, ExecutionInstanceRecovered } from './execution-startup-types.js'

type NativeInput = Parameters<typeof readExecutionPoolPriorBootNativeExit>[0]
type Source = ExecutionPoolInstancePriorBootSource
type Proof = ExecutionPoolInstancePriorBootSettlement
type Originals = ExecutionPoolPriorBootSettlementAttempt['origin']['objects']['domains']
type CreatedReceipt = Extract<OpenSandboxCreateReceipt, { state: 'created' }>
interface Configuration {
  directory: string
  plans: string
  node: string
  helper: NativeInput['helper']
  profile_bytes: Buffer
  context: ExecutionBootContext
  egressImage: string
  historicalNode?:(source:ExecutionPoolBootSlotSource)=>string
}
interface Dependencies {
  store: ExecutionPlatformState
  platform: Pick<ExecutionOpenSandboxClient, 'containers' | 'sandboxContainers' | 'container' | 'removeStoppedContainer'>
  native: NativeInput['native']
  assertOwner(): void
  resolve(uid: number): LinuxExecutionPoolAccountPlan
  assertAvailable(plan: LinuxExecutionPoolAccountPlan): void
  target(plan: LinuxExecutionPoolAccountPlan): { operation_id: string; phase: 'pending' | 'blocked' | 'prepared' }
  source(baseline_id: string): ExecutionPoolBootSlotSource
  observeStock: NativeInput['observeStock']
  qualify(): Promise<boolean>
  inventory(): { inventory: Buffer; inventory_sha256: string }
  stage(source: Source, proof: Proof): () => void
  publishCompleted(source: Source, proof: Proof): void
  complete(source: Source, proof: Proof): void
  retireOriginal(source: Source, current: () => void, receipts: readonly CreatedReceipt[]): Promise<void>
  prepare(uid: number, current: () => void): Promise<ExecutionInstancePrepared>
  notifyCapacityChanged(): void
}
type RecordFile = NonNullable<ReturnType<ExecutionPoolPriorBootSettlementJournal['read']>>
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const notReady = (): never => { throw new ExecutionControlError('NOT_READY') }

/** Only the installed Root factory supplies these effects; startup holds the authenticated per-UID mutation. */
export class ExecutionPoolPriorBootInstanceRecovery {
  private readonly config: Configuration
  constructor(configuration: Configuration, private readonly dependencies: Dependencies) {
    const {historicalNode,...data}=configuration
    this.config = { ...structuredClone(data), profile_bytes: Buffer.from(data.profile_bytes),historicalNode }
  }

  async recover(uid: number, assertRequest: () => void): Promise<ExecutionInstanceRecovered> {
    const d = this.dependencies, c = this.config
    let stage = 'verify_target'
    try {
      const plan = structuredClone(d.resolve(uid)), target = d.target(plan)
      const check = () => {
        d.assertOwner();d.store.assertAvailable();assertRequest()
        if (plan.account.uid !== uid || !isDeepStrictEqual(d.resolve(uid), plan) || d.target(plan).operation_id !== target.operation_id) {
          throw new ExecutionControlError('STALE_INSTANCE')
        }
      }
      const current = () => { check();d.assertAvailable(plan) }
      check();if (await d.qualify() !== true) return notReady();current()
      let journal = this.open(uid), record = journal?.confirmDurable() ?? null
      if (d.store.read('provision', plan.instance_id)?.pool_prior_boot_settlement && !record) return unknown()
      if (record?.current.phase === 'committing' || record?.current.phase === 'committed' && !this.unsettled(plan)) {
        stage = 'verify_sql_outcome'
        const completed = readExecutionPoolPriorBootCompletion(d.store, uid, plan.instance_id, journal!, plan.profile_sha256)
        if (!completed || completed.attempt.origin.operation_id !== record.current.origin.operation_id) return unknown()
        current();stage = 'publish_memory';d.publishCompleted(completed.source, completed.proof);d.notifyCapacityChanged()
        if (record.current.phase === 'committing') {
          d.assertOwner();d.store.assertAvailable();d.complete(completed.source, completed.proof)
          const done = structuredClone(record);done.current.phase = 'committed';journal!.write(done);record = done
        }
        if (!this.unsettled(plan)) return await this.prepare(plan, completed.source, current, completed.attempt.origin.objects.domains)
      }
      if (record?.current.phase === 'committing' || d.target(plan).phase === 'pending' || !this.unsettled(plan)) return notReady()
      stage = 'read_source'
      const source = this.source(plan)
      const assertSource = () => { current();if (!isDeepStrictEqual(this.source(plan), source)) return unknown() }
      const planInput = () => ({ source, context: c.context, plans: c.plans, egressImage: c.egressImage,
        assertCurrent: assertSource, assertMaterialCurrent: current })
      const objectInput = () => ({ ...planInput(), ...d.inventory() })
      const observeNative = (objects: ExecutionPoolPriorBootSettlementAttempt['origin']['objects'], fresh: () => void) => readExecutionPoolPriorBootNativeExit({
        source, profile_bytes: c.profile_bytes, binding: c.context.binding, node: c.node, helper: c.helper,
        domains: executionPoolPriorBootSettlementDomains(objects), native: d.native, observeStock: d.observeStock, assertCurrent: fresh,
      })
      assertSource()
      if (!record || record.current.phase === 'committed') {
        stage = 'verify_original_objects'
        const objects = await readExecutionPoolPriorBootObjects({ ...objectInput(), platform: d.platform });assertSource()
        stage = 'verify_native_exit'
        const native_exit = await observeNative(objects, assertSource);assertSource()
        verifyExecutionPoolPriorBootSavedPlans({ ...planInput(), assertCurrent: current }, objects);assertSource()
        const attempt: ExecutionPoolPriorBootSettlementAttempt = {
          origin: { uid, gid: plan.account.gid, operation_id: randomUUID(), binding: c.context.binding,
            boot_operation_id: c.context.operation_id, instance_operation_id: target.operation_id, source, objects, native_exit },
          phase: 'removing', final_native_exit: null, targets: executionPoolPriorBootRemovalTargets({ ...planInput(), original: objects }),
        }
        const ready = structuredClone(attempt);ready.phase = 'ready';ready.final_native_exit = native_exit;ready.targets.forEach(row => { row.state = 'absent' })
        d.store.validateChanges(executionPoolPriorBootSettlementChanges(source, executionPoolPriorBootSettlementProof(ready)))
        stage = 'persist_intent';if (!journal) journal = this.open(uid, true)!
        const next: RecordFile = { version: 1, current: attempt, previous: record?.current ?? null }
        assertSource();journal.write(next);record = next
      }
      if (!journal || !record || !['removing', 'ready'].includes(record.current.phase)) return unknown()
      const expected = { binding: c.context.binding, boot_operation_id: c.context.operation_id, instance_operation_id: target.operation_id }
      if (!isDeepStrictEqual(executionPoolPriorBootSettlementContext(record.current), expected)) {
        stage = 'continue_boot_intent'
        const before = executionPoolPriorBootSettlementContext(record.current)
        if (before.binding.boot_id === expected.binding.boot_id || before.binding.core_id !== expected.binding.core_id
          || before.binding.profile_sha256 !== expected.binding.profile_sha256) return unknown()
        const next = structuredClone(record)
        next.current.continuation = { ...expected, stocks: source.slots.map(row => row.stock) }
        if (!isDeepStrictEqual(executionPoolPriorBootSettlementSource(next.current), source)) return unknown()
        verifyExecutionPoolPriorBootSavedPlans(planInput(), next.current.origin.objects)
        next.current.phase = 'removing';next.current.final_native_exit = null;assertSource();journal.write(next);record = next
      }
      if (record.current.origin.uid !== uid || record.current.origin.gid !== plan.account.gid
        || !isDeepStrictEqual(executionPoolPriorBootSettlementSource(record.current), source)) return unknown()
      const owned = journal
      let active = record
      const original = active.current.origin
      const originalCurrent = () => {
        assertSource()
        if (!isDeepStrictEqual(owned.read(), active)) return unknown()
        const inventory = readExecutionOriginalBackendInventory({ ...objectInput(), account: { uid, gid: plan.account.gid },
          source: { instance_id: plan.instance_id, uid, source_boot_id: source.slots[0].source.slot.identity.boot_id, subjects: [] }, assertCurrent: current })
        if (!active.current.continuation && inventory.inventory_sha256 !== original.objects.boot_inventory_sha256) return unknown()
        return inventory.object_ids
      }
      const verifyOriginal = () => {
        originalCurrent();verifyExecutionPoolPriorBootSavedPlans({ ...planInput(), assertCurrent: current }, original.objects);originalCurrent()
      }
      const save = (next: RecordFile) => { verifyOriginal();owned.write(next);active = next }
      verifyOriginal();stage = 'verify_native_exit'
      await observeNative(original.objects, originalCurrent);verifyOriginal()
      const retained = (values: unknown[]) => {
        const inventory = originalCurrent()
        if (!Array.isArray(values) || values.some(value => !inventory.has((value as { Id: string })?.Id))) return unknown()
        return values
      }
      stage = 'remove_original_objects'
      await removeExecutionPoolPriorBootObjects({ ...planInput(), original: original.objects, targets: active.current.targets,
        assertCurrent: originalCurrent, platform: {
          containers: async id => retained(await d.platform.containers(id)), sandboxContainers: async id => retained(await d.platform.sandboxContainers(id)),
          container: async id => { const value = await d.platform.container(id);if (value !== null && !originalCurrent().has(id)) return unknown();return value },
          removeStoppedContainer: id => d.platform.removeStoppedContainer(id),
        }, persist: targets => { const next = structuredClone(active);next.current.targets = structuredClone([...targets]);save(next);return true } })
      verifyOriginal();stage = 'verify_native_exit'
      const final = await observeNative(original.objects, originalCurrent);verifyOriginal()
      if (active.current.phase === 'removing') {
        const next = structuredClone(active);next.current.final_native_exit = final;next.current.phase = 'ready';save(next)
      }
      const proof = executionPoolPriorBootSettlementProof(active.current), changes = executionPoolPriorBootSettlementChanges(source, proof), publish = d.stage(source, proof)
      stage = 'dispatch_sql';const committing = structuredClone(active);committing.current.phase = 'committing';save(committing)
      originalCurrent();stage = 'commit_sql';d.store.commitAndConfirm(changes)
      // Confirmed accounting and old-cache publication finish synchronously even after a client deadline expires.
      stage = 'publish_memory';publish();d.notifyCapacityChanged();d.assertOwner();d.store.assertAvailable();d.complete(source, proof)
      const done = structuredClone(active);done.current.phase = 'committed';owned.write(done)
      return await this.prepare(plan, source, current, done.current.origin.objects.domains)
    } catch (error) {
      console.error('[crabot-execution-pool-recovery] uid=' + uid + ' stage=' + stage + ' code=' + (error instanceof ExecutionControlError ? error.code : 'OUTCOME_UNKNOWN'))
      if (error instanceof ExecutionControlError) throw error
      return unknown()
    }
  }

  private unsettled(plan: LinuxExecutionPoolAccountPlan): boolean {
    const d = this.dependencies, boot = this.config.context.binding.boot_id
    return d.store.list('pool_lease').some(row => row.boot_id !== boot && (row.uid === plan.account.uid
      || (row.kind === 'control' ? row.instance_id : row.owner.instance_id) === plan.instance_id))
      || d.store.list('work_slot').some(row => row.instance_id === plan.instance_id && row.lease !== null && row.identity.boot_id !== boot)
  }
  private source(plan: LinuxExecutionPoolAccountPlan): Source {
    const d = this.dependencies, ids = new Set(d.store.list('pool_lease').filter(row => row.uid === plan.account.uid
      || (row.kind === 'control' ? row.instance_id : row.owner.instance_id) === plan.instance_id).map(row => row.baseline_id))
    for (const row of d.store.list('work_slot')) if (row.instance_id === plan.instance_id && row.lease !== null) ids.add(row.baseline_id)
    const originals = [...ids].sort().map(id => ({ stock: d.store.read('pool_slot', id)!, source: d.source(id) }))
    return readExecutionPoolInstancePriorBootSource(d.store, plan, this.config.context.binding.boot_id, originals, this.config.node, this.config.helper)
  }
  private async prepare(plan: LinuxExecutionPoolAccountPlan, source: Source, current: () => void, originals: Originals): Promise<ExecutionInstanceRecovered> {
    current();let prepared = false, stage = 'retire_metadata'
    try {
      const receipts = originals.map(part => part.objects.domains[0].receipt)
      await this.dependencies.retireOriginal(structuredClone(source), current, structuredClone(receipts));current()
      stage = 'prepare_facilities'
      const result = await this.dependencies.prepare(plan.account.uid, current);current()
      if (!result || Object.keys(result).sort().join(',') !== 'instance_id,prepared,uid' || result.uid !== plan.account.uid
        || result.instance_id !== plan.instance_id || result.prepared !== true) return unknown()
      prepared = true
    } catch { current();console.error('[crabot-execution-pool-recovery] uid=' + plan.account.uid + ' stage=' + stage + ' code=NOT_READY') }
    return { uid: plan.account.uid, instance_id: plan.instance_id, settled: true, prepared }
  }
  private open(uid: number, create = false): ExecutionPoolPriorBootSettlementJournal | null {
    const c = this.config, owner = this.dependencies.assertOwner
    owner()
    try { fs.lstatSync(c.directory) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (!create) return null
      const parent = path.dirname(c.directory), info = fs.lstatSync(parent)
      if (c.directory !== path.resolve(c.directory) || fs.realpathSync(parent) !== parent || !info.isDirectory()
        || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700) return unknown()
      fs.mkdirSync(c.directory, { mode: 0o700 })
      const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    }
    return new ExecutionPoolPriorBootSettlementJournal(c.directory, uid, c.node, c.helper, owner,c.historicalNode)
  }
}
