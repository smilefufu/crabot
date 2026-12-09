import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type {
  ExecutionResourceCommitment,
  ExecutionResourceBaseline,
  ExecutionResourceLedgerSnapshot,
  ExecutionResourceOwner,
  ExecutionResourceVector,
} from './execution-resource-types.js'

type CommitmentRef = Pick<ExecutionResourceCommitment, 'commitment_id' | 'owner' | 'execution_id'>
type ReservationResult = { status: 'reserved'; commitment: ExecutionResourceCommitment }
  | { status: 'capacity_wait'; scope: 'instance' | 'platform' }

function assertIdentity(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256
    || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error('Invalid execution resource identity')
}

function copyResources(value: ExecutionResourceVector, positive = false): ExecutionResourceVector {
  if (!value || ![value.memory_bytes, value.pids].every(number =>
    Number.isSafeInteger(number) && number >= (positive ? 1 : 0))) throw new Error('Invalid execution resource quantity')
  return { memory_bytes: value.memory_bytes, pids: value.pids }
}

function copyOwner(value: ExecutionResourceOwner): ExecutionResourceOwner {
  if (!value) throw new Error('Missing execution resource owner')
  assertIdentity(value.instance_id); assertIdentity(value.runtime_id)
  return { instance_id: value.instance_id, runtime_id: value.runtime_id }
}

function copyCommitment(value: ExecutionResourceCommitment): ExecutionResourceCommitment {
  if (!value) throw new Error('Missing execution resource commitment')
  assertIdentity(value.commitment_id); assertIdentity(value.execution_id)
  if (!['reserved', 'committed', 'unknown'].includes(value.state)) throw new Error('Invalid commitment state')
  return { commitment_id: value.commitment_id, owner: copyOwner(value.owner), execution_id: value.execution_id,
    resources: copyResources(value.resources, true), state: value.state }
}

function copyBaseline(value: ExecutionResourceBaseline): ExecutionResourceBaseline {
  if (!value || Object.keys(value).sort().join(',') !== 'baseline_id,instance_id,resources'
    || !value.resources || Object.keys(value.resources).sort().join(',') !== 'memory_bytes,pids') {
    throw new Error('Invalid execution resource baseline')
  }
  assertIdentity(value.baseline_id); assertIdentity(value.instance_id)
  return { baseline_id: value.baseline_id, instance_id: value.instance_id, resources: copyResources(value.resources, true) }
}

function fits(requested: ExecutionResourceVector, available: ExecutionResourceVector): boolean {
  return requested.memory_bytes <= available.memory_bytes && requested.pids <= available.pids
}

function available(limit: ExecutionResourceVector, used: ExecutionResourceVector): ExecutionResourceVector {
  return { memory_bytes: limit.memory_bytes - used.memory_bytes, pids: limit.pids - used.pids }
}

function sameExecution(item: CommitmentRef, owner: ExecutionResourceOwner, execution_id: string): boolean {
  return item.owner.instance_id === owner.instance_id && item.owner.runtime_id === owner.runtime_id
    && item.execution_id === execution_id
}

/**
 * Trusted control-plane accounting only. This class neither verifies OS limits
 * nor persists records, schedules a queue, authenticates callers or runs work.
 * The execution owner must durably commit before dispatch and supply actual
 * backend evidence before releasing anything that may have started.
 */
export class ExecutionResourceLedger {
  private capacity: ExecutionResourceVector
  private readonly instanceLimits = new Map<string, ExecutionResourceVector>()
  private readonly commitments = new Map<string, ExecutionResourceCommitment>()
  private readonly baselines = new Map<string, ExecutionResourceBaseline>()
  private changing = false

  constructor(capacity: ExecutionResourceVector, instanceLimits: ReadonlyMap<string, ExecutionResourceVector>,
    snapshot?: ExecutionResourceLedgerSnapshot, baselines: ReadonlyArray<ExecutionResourceBaseline> = [],
    private readonly persistCommitment?: (before: ExecutionResourceCommitment | null, after: ExecutionResourceCommitment | null) => true) {
    this.capacity = copyResources(capacity)
    for (const [instance, limit] of instanceLimits) this.setInstanceLimit(instance, limit)
    for (const value of baselines) {
      const item = copyBaseline(value)
      if (this.baselines.has(item.baseline_id)) throw new Error('Duplicate resource baseline identity')
      if (this.capacityScope(item.instance_id, item.resources)) throw new Error('Baseline exceeds resource capacity')
      this.baselines.set(item.baseline_id, item)
    }
    if (snapshot !== undefined) {
      if (!snapshot || Object.keys(snapshot).sort().join(',') !== 'baselines,commitments,version'
        || snapshot.version !== 2 || !Array.isArray(snapshot.baselines) || !Array.isArray(snapshot.commitments)) {
        throw new Error('Invalid resource ledger snapshot')
      }
      const restored = snapshot.baselines.map(copyBaseline)
      if (restored.length !== this.baselines.size || new Set(restored.map(item => item.baseline_id)).size !== restored.length
        || restored.some(item => JSON.stringify(item) !== JSON.stringify(this.baselines.get(item.baseline_id)))) {
        throw new Error('Resource baseline inventory differs from trusted configuration')
      }
      for (const value of snapshot.commitments) {
        const item = copyCommitment(value)
        this.assertNew(item.owner, item.execution_id)
        if (this.commitments.has(item.commitment_id)) throw new Error('Duplicate commitment identity')
        if (this.capacityScope(item.owner.instance_id, item.resources)) throw new Error('Snapshot exceeds resource capacity')
        item.state = 'unknown'
        this.commitments.set(item.commitment_id, item)
      }
    }
  }

  reserve(owner: ExecutionResourceOwner, execution_id: string, resources: ExecutionResourceVector): ReservationResult {
    this.assertMutable()
    const actualOwner = copyOwner(owner), amount = copyResources(resources, true)
    this.assertNew(actualOwner, execution_id)
    const limit = this.instanceLimits.get(actualOwner.instance_id)!
    if (!fits(amount, limit)) throw new Error('Request exceeds instance resource limit')
    const scope = this.capacityScope(actualOwner.instance_id, amount)
    if (scope) return { status: 'capacity_wait', scope }
    const item: ExecutionResourceCommitment = {
      commitment_id: randomUUID(), owner: actualOwner, execution_id, resources: amount, state: 'reserved',
    }
    if (this.commitments.has(item.commitment_id)) throw new Error('Duplicate commitment identity')
    this.persistChange(null, item)
    this.commitments.set(item.commitment_id, item)
    return { status: 'reserved', commitment: copyCommitment(item) }
  }

  commit(reference: CommitmentRef): ExecutionResourceCommitment {
    this.assertMutable()
    const item = this.requireCommitment(reference)
    if (item.state !== 'reserved') throw new Error('Execution was already committed or is unknown')
    const next = { ...copyCommitment(item), state: 'committed' as const }
    this.persistChange(item, next)
    this.commitments.set(item.commitment_id, next)
    return copyCommitment(next)
  }

  markUnknown(reference: CommitmentRef): ExecutionResourceCommitment {
    this.assertMutable()
    const item = this.requireCommitment(reference)
    if (item.state === 'reserved') throw new Error('Execution was not committed before dispatch')
    const next = { ...copyCommitment(item), state: 'unknown' as const }
    this.persistChange(item, next)
    this.commitments.set(item.commitment_id, next)
    return copyCommitment(next)
  }

  /** 'stopped' is an assertion by the trusted backend observer, never a tool cancellation result. */
  release(reference: CommitmentRef, evidence: 'not_dispatched' | 'stopped'): boolean {
    this.assertMutable()
    if (evidence !== 'not_dispatched' && evidence !== 'stopped') throw new Error('Missing release evidence')
    if (!this.commitments.has(reference.commitment_id)) return false
    const item = this.requireCommitment(reference)
    if (evidence === 'not_dispatched' && item.state !== 'reserved') throw new Error('Execution may still consume resources')
    this.persistChange(item, null)
    this.commitments.delete(item.commitment_id)
    return true
  }

  /** The SQLite owner stages the exact restored projection, then publishes after its one confirmed transaction. */
  protected stageCommitmentSettlement(originals: readonly ExecutionResourceCommitment[]): () => void {
    this.assertMutable()
    const values = originals.map(copyCommitment)
    if (new Set(values.map(row => row.commitment_id)).size !== values.length) throw new Error('Duplicate settlement commitment')
    const captured = values.map(row => {
      const actual = copyCommitment(this.requireCommitment(row))
      if (actual.state !== row.state && actual.state !== 'unknown'
        || !isDeepStrictEqual({ ...actual, state: row.state }, row)) throw new Error('Settlement commitment differs from original')
      return actual
    })
    return () => {
      this.assertMutable()
      if (captured.some(row => !isDeepStrictEqual(this.commitments.get(row.commitment_id), row))) throw new Error('Settlement commitment projection changed')
      for (const row of captured) this.commitments.delete(row.commitment_id)
    }
  }

  setCapacity(capacity: ExecutionResourceVector): void {
    this.assertMutable()
    const next = copyResources(capacity)
    if (!fits(this.used(), next)) throw new Error('Cannot reduce capacity below live commitments')
    this.capacity = next
  }

  setInstanceLimit(instance_id: string, limit: ExecutionResourceVector): void {
    this.assertMutable()
    assertIdentity(instance_id)
    const next = copyResources(limit)
    if (!fits(this.used(instance_id), next)) throw new Error('Cannot reduce instance limit below live commitments')
    this.instanceLimits.set(instance_id, next)
  }

  /** Register new fixed B without reconstructing or projecting any existing commitment. */
  protected registerResourceInstance(instance_id: string, limit: ExecutionResourceVector,
    baselines: ReadonlyArray<ExecutionResourceBaseline>, persist: () => true): { status: 'registered' } | { status: 'capacity_wait'; scope: 'instance' | 'platform' } {
    this.assertMutable();assertIdentity(instance_id)
    if (this.instanceLimits.has(instance_id) || !Array.isArray(baselines) || baselines.length === 0) throw new Error('Invalid new resource instance')
    const next = copyResources(limit), values = baselines.map(copyBaseline), ids = new Set<string>()
    const total = { memory_bytes: 0, pids: 0 }
    for (const item of values) {
      if (item.instance_id !== instance_id || ids.has(item.baseline_id) || this.baselines.has(item.baseline_id)) throw new Error('Invalid new resource baseline')
      ids.add(item.baseline_id);total.memory_bytes += item.resources.memory_bytes;total.pids += item.resources.pids
      if (![total.memory_bytes, total.pids].every(Number.isSafeInteger)) throw new Error('Invalid resource baseline quantity')
    }
    if (!fits(total, next)) return { status: 'capacity_wait', scope: 'instance' }
    if (!fits(total, available(this.capacity, this.used()))) return { status: 'capacity_wait', scope: 'platform' }
    this.persistSynchronously(persist)
    this.instanceLimits.set(instance_id, next)
    for (const item of values) this.baselines.set(item.baseline_id, item)
    return { status: 'registered' }
  }

  used(instance_id?: string): ExecutionResourceVector {
    const total = { memory_bytes: 0, pids: 0 }
    for (const item of this.baselines.values()) {
      if (instance_id !== undefined && item.instance_id !== instance_id) continue
      total.memory_bytes += item.resources.memory_bytes
      total.pids += item.resources.pids
    }
    for (const item of this.commitments.values()) {
      if (instance_id !== undefined && item.owner.instance_id !== instance_id) continue
      total.memory_bytes += item.resources.memory_bytes
      total.pids += item.resources.pids
    }
    return total
  }

  snapshot(): ExecutionResourceLedgerSnapshot {
    return { version: 2, baselines: Array.from(this.baselines.values(), copyBaseline), commitments: Array.from(this.commitments.values(), copyCommitment) }
  }

  getBaseline(baseline_id: string): ExecutionResourceBaseline | null {
    const value = this.baselines.get(baseline_id)
    return value ? copyBaseline(value) : null
  }

  private assertMutable(): void {
    if (this.changing) throw new Error('Execution resource mutation already in progress')
  }

  private persistChange(before: ExecutionResourceCommitment | null, after: ExecutionResourceCommitment | null): void {
    if (!this.persistCommitment) return
    this.persistSynchronously(() => this.persistCommitment!(before && copyCommitment(before), after && copyCommitment(after)))
  }

  private persistSynchronously(persist: () => true): void {
    this.changing = true
    try {
      const receipt: unknown = persist()
      if (receipt !== true) {
        if (receipt && typeof (receipt as PromiseLike<unknown>).then === 'function') void Promise.resolve(receipt).catch(() => {})
        throw new Error('Execution resource persistence did not complete synchronously')
      }
    } finally { this.changing = false }
  }

  private assertNew(owner: ExecutionResourceOwner, execution_id: string): void {
    assertIdentity(execution_id)
    if (!this.instanceLimits.has(owner.instance_id)) throw new Error('Unregistered resource owner')
    for (const item of this.commitments.values()) {
      if (sameExecution(item, owner, execution_id)) throw new Error('Execution already has a commitment')
    }
  }

  private capacityScope(instance: string, amount: ExecutionResourceVector): 'instance' | 'platform' | undefined {
    const limit = this.instanceLimits.get(instance)
    if (!limit) throw new Error('Unregistered resource owner')
    if (!fits(amount, available(limit, this.used(instance)))) return 'instance'
    if (!fits(amount, available(this.capacity, this.used()))) return 'platform'
  }

  private requireCommitment(reference: CommitmentRef): ExecutionResourceCommitment {
    const actualOwner = copyOwner(reference.owner)
    assertIdentity(reference.commitment_id); assertIdentity(reference.execution_id)
    const item = this.commitments.get(reference.commitment_id)
    if (!item || !sameExecution(item, actualOwner, reference.execution_id)) throw new Error('Execution resource identity mismatch')
    return item
  }
}
