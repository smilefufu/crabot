import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type {
  ExecutionResourceCommitment,
  ExecutionResourceBaseline,
  ExecutionResourceLedgerSnapshot,
  ExecutionResourceOwner,
  ExecutionResourceVector,
  ExecutionResourcePoolBaseline,
  ExecutionResourcePoolLease,
  ExecutionControlPoolLease,
  ExecutionWorkPoolLease,
} from './execution-resource-types.js'

type CommitmentRef = Pick<ExecutionResourceCommitment, 'commitment_id' | 'owner' | 'execution_id'>
type ReservationResult = { status: 'reserved'; commitment: ExecutionResourceCommitment }
  | { status: 'capacity_wait'; scope: 'instance' | 'platform' }
type PoolBinding = Pick<ExecutionControlPoolLease, 'boot_id' | 'binding_sha256' | 'uid' | 'gid'>
type ControlClaim = PoolBinding & Pick<ExecutionControlPoolLease, 'instance_id' | 'startup_id'>
type WorkClaim = PoolBinding & Pick<ExecutionWorkPoolLease, 'owner' | 'domain_id' | 'execution_id'>
export interface ExecutionResourcePoolChange {
  before: ExecutionResourcePoolLease | null
  after: ExecutionResourcePoolLease | null
  commitment: { before: ExecutionResourceCommitment | null; after: ExecutionResourceCommitment | null } | null
}
const closed = (value: unknown, fields: string) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === fields
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)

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
  if (!closed(value, 'commitment_id,execution_id,owner,resources,state') || !closed(value.owner, 'instance_id,runtime_id')
    || !closed(value.resources, 'memory_bytes,pids')) throw new Error('Invalid execution resource commitment')
  assertIdentity(value.commitment_id); assertIdentity(value.execution_id)
  if (!['reserved', 'committed', 'unknown'].includes(value.state)) throw new Error('Invalid commitment state')
  return { commitment_id: value.commitment_id, owner: copyOwner(value.owner), execution_id: value.execution_id,
    resources: copyResources(value.resources, true), state: value.state }
}

function copyPoolBaseline(value: ExecutionResourcePoolBaseline): ExecutionResourcePoolBaseline {
  if (!closed(value, 'baseline_id,commitment_resources,kind,pool_id,resources,slot_id') || !uuid(value.baseline_id)
    || !uuid(value.pool_id) || !['control', 'work'].includes(value.kind) || !Number.isSafeInteger(value.slot_id)
    || value.slot_id < 1 || value.slot_id > (value.kind === 'control' ? 200 : 201)
    || !closed(value.resources, 'memory_bytes,pids') || !closed(value.commitment_resources, 'memory_bytes,pids')) throw new Error('Invalid pool baseline')
  return { ...value, resources: copyResources(value.resources, true), commitment_resources: copyResources(value.commitment_resources, true) }
}

/** Closed shape only; this function grants no lease, budget or execution authority. */
export function copyPoolLease(value: ExecutionResourcePoolLease): ExecutionResourcePoolLease {
  const fields = 'baseline_id,binding_sha256,boot_id,gid,kind,lease_id,pool_id,slot_id,uid'
  if (!value || !uuid(value.lease_id) || !uuid(value.baseline_id) || !uuid(value.pool_id) || !uuid(value.boot_id)
    || typeof value.binding_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.binding_sha256)
    || !Number.isSafeInteger(value.slot_id) || value.slot_id < 1 || value.slot_id > 201
    || !Number.isSafeInteger(value.uid) || value.uid < 1 || value.uid > 0xfffffffe
    || !Number.isSafeInteger(value.gid) || value.gid < 0 || value.gid > 0xfffffffe) throw new Error('Invalid pool lease')
  if (value.kind === 'control') {
    if (!closed(value, (fields + ',instance_id,startup_id,state').split(',').sort().join(','))
      || !uuid(value.startup_id) || !['reserved', 'committed', 'unknown'].includes(value.state)) throw new Error('Invalid control pool lease')
    assertIdentity(value.instance_id)
    return { ...value }
  }
  if (value.kind !== 'work' || !closed(value, (fields + ',commitment_id,domain_id,execution_id,owner').split(',').sort().join(','))
    || !uuid(value.domain_id) || !uuid(value.commitment_id) || !closed(value.owner, 'instance_id,runtime_id')) throw new Error('Invalid work pool lease')
  assertIdentity(value.execution_id)
  return { ...value, owner: copyOwner(value.owner) }
}

const leaseInstance = (value: ExecutionResourcePoolLease) => value.kind === 'control' ? value.instance_id : value.owner.instance_id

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
  private readonly poolBaselines = new Map<string, ExecutionResourcePoolBaseline>()
  private readonly leases = new Map<string, ExecutionResourcePoolLease>()
  private changing = false
  private poolPersistenceUnknown = false

  constructor(capacity: ExecutionResourceVector, instanceLimits: ReadonlyMap<string, ExecutionResourceVector>,
    snapshot?: ExecutionResourceLedgerSnapshot, baselines: ReadonlyArray<ExecutionResourceBaseline> = [],
    private readonly persistCommitment?: (before: ExecutionResourceCommitment | null, after: ExecutionResourceCommitment | null) => true,
    poolBaselines: ReadonlyArray<ExecutionResourcePoolBaseline> = [], private readonly persistPool?: (change: ExecutionResourcePoolChange) => true) {
    this.capacity = copyResources(capacity)
    for (const [instance, limit] of instanceLimits) this.setInstanceLimit(instance, limit)
    for (const value of baselines) {
      const item = copyBaseline(value)
      if (this.baselines.has(item.baseline_id)) throw new Error('Duplicate resource baseline identity')
      if (this.capacityScope(item.instance_id, item.resources)) throw new Error('Baseline exceeds resource capacity')
      this.baselines.set(item.baseline_id, item)
    }
    if (!Array.isArray(poolBaselines) || poolBaselines.length > 401 || poolBaselines.length && baselines.length) throw new Error('Invalid pool inventory')
    const slots = new Set<string>(), pools = new Map<string, string>()
    for (const value of poolBaselines) {
      const item = copyPoolBaseline(value), key = item.pool_id + ':' + item.slot_id
      if (this.poolBaselines.has(item.baseline_id) || slots.has(key) || pools.has(item.pool_id) && pools.get(item.pool_id) !== item.kind
        || !fits(item.resources, available(this.capacity, this.used()))) throw new Error('Invalid pool baseline inventory')
      slots.add(key);pools.set(item.pool_id, item.kind);this.poolBaselines.set(item.baseline_id, item)
    }
    if (this.poolBaselines.size && this.instanceLimits.size > 200) throw new Error('Too many registered pool instances')
    if (snapshot !== undefined) {
      if (!snapshot || Object.keys(snapshot).sort().join(',') !== 'baselines,commitments,leases,pool_baselines,version'
        || snapshot.version !== 3 || !Array.isArray(snapshot.baselines) || !Array.isArray(snapshot.commitments)
        || !Array.isArray(snapshot.pool_baselines) || !Array.isArray(snapshot.leases)) {
        throw new Error('Invalid resource ledger snapshot')
      }
      const restored = snapshot.baselines.map(copyBaseline)
      if (restored.length !== this.baselines.size || new Set(restored.map(item => item.baseline_id)).size !== restored.length
        || restored.some(item => JSON.stringify(item) !== JSON.stringify(this.baselines.get(item.baseline_id)))) {
        throw new Error('Resource baseline inventory differs from trusted configuration')
      }
      const restoredPools = snapshot.pool_baselines.map(copyPoolBaseline)
      if (restoredPools.length !== this.poolBaselines.size || new Set(restoredPools.map(row => row.baseline_id)).size !== restoredPools.length
        || restoredPools.some(row => !isDeepStrictEqual(row, this.poolBaselines.get(row.baseline_id)))) throw new Error('Pool baseline inventory changed')
      for (const value of snapshot.commitments) {
        const item = copyCommitment(value)
        this.assertNew(item.owner, item.execution_id)
        if (this.commitments.has(item.commitment_id)) throw new Error('Duplicate commitment identity')
        if (this.capacityScope(item.owner.instance_id, item.resources)) throw new Error('Snapshot exceeds resource capacity')
        item.state = 'unknown'
        this.commitments.set(item.commitment_id, item)
      }
      this.restorePoolLeases(snapshot.leases)
    }
  }

  reserve(owner: ExecutionResourceOwner, execution_id: string, resources: ExecutionResourceVector): ReservationResult {
    this.assertMutable()
    if (this.poolBaselines.size) throw new Error('Pool execution requires an original slot lease')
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
    if (this.workLease(item.commitment_id)) throw new Error('Work pool resources require their original lease settlement')
    if (evidence === 'not_dispatched' && item.state !== 'reserved') throw new Error('Execution may still consume resources')
    this.persistChange(item, null)
    this.commitments.delete(item.commitment_id)
    return true
  }

  /** The SQLite owner stages the exact restored projection, then publishes after its one confirmed transaction. */
  protected stageCommitmentSettlement(originals: readonly ExecutionResourceCommitment[]): () => void {
    this.assertMutable()
    const values = originals.map(copyCommitment)
    if (values.some(row => this.workLease(row.commitment_id))) throw new Error('Pool settlement requires the original lease')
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

  /** Pool recovery publishes both kinds of original lease and their exact work C after one external confirmed transaction. */
  protected stagePoolSettlement(originalLeases: readonly ExecutionResourcePoolLease[], originalCommitments: readonly ExecutionResourceCommitment[]): () => void {
    this.assertMutable()
    const leases = originalLeases.map(copyPoolLease), commitments = originalCommitments.map(copyCommitment)
    if (new Set(leases.map(row => row.lease_id)).size !== leases.length || new Set(leases.map(row => row.baseline_id)).size !== leases.length
      || new Set(commitments.map(row => row.commitment_id)).size !== commitments.length) throw new Error('Duplicate pool settlement identity')
    const work = leases.filter((row): row is ExecutionWorkPoolLease => row.kind === 'work')
    if (work.length !== commitments.length || work.some(lease => {
      const c = commitments.find(row => row.commitment_id === lease.commitment_id)
      return !c || !isDeepStrictEqual(c.owner, lease.owner) || c.execution_id !== lease.execution_id
        || !isDeepStrictEqual(c.resources, this.requirePoolBaseline(lease.baseline_id, 'work').commitment_resources)
    })) throw new Error('Pool settlement commitment differs from original lease')
    const capturedLeases = leases.map(row => {
      const actual = this.leases.get(row.lease_id)
      if (!actual || actual.kind === 'control' && row.kind === 'control' && actual.state !== row.state && actual.state !== 'unknown'
        || !isDeepStrictEqual(actual.kind === 'control' && row.kind === 'control' ? { ...actual, state: row.state } : actual, row)) {
        throw new Error('Pool settlement lease projection differs from original')
      }
      return copyPoolLease(actual)
    })
    const capturedCommitments = commitments.map(row => {
      const actual = copyCommitment(this.requireCommitment(row))
      if (actual.state !== row.state && actual.state !== 'unknown' || !isDeepStrictEqual({ ...actual, state: row.state }, row)) {
        throw new Error('Pool settlement commitment projection differs from original')
      }
      return actual
    })
    return () => {
      this.assertMutable()
      if (capturedLeases.some(row => !isDeepStrictEqual(this.leases.get(row.lease_id), row))
        || capturedCommitments.some(row => !isDeepStrictEqual(this.commitments.get(row.commitment_id), row))) throw new Error('Pool settlement projection changed')
      for (const row of capturedCommitments) this.commitments.delete(row.commitment_id)
      for (const row of capturedLeases) this.leases.delete(row.lease_id)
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
    if (this.instanceLimits.has(instance_id) || !Array.isArray(baselines)
      || (this.poolBaselines.size ? baselines.length !== 0 || this.instanceLimits.size >= 200 : baselines.length === 0)) throw new Error('Invalid new resource instance')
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
    const total = { memory_bytes: 0n, pids: 0n }
    const add = (amount: ExecutionResourceVector) => {
      total.memory_bytes += BigInt(amount.memory_bytes);total.pids += BigInt(amount.pids)
    }
    for (const item of this.baselines.values()) {
      if (instance_id !== undefined && item.instance_id !== instance_id) continue
      add(item.resources)
    }
    if (instance_id === undefined) for (const item of this.poolBaselines.values()) add(item.resources)
    for (const lease of this.leases.values()) {
      if (instance_id !== undefined && leaseInstance(lease) !== instance_id) continue
      const baseline = this.poolBaselines.get(lease.baseline_id)!
      if (instance_id !== undefined) add(baseline.resources)
      if (lease.kind === 'control') add(baseline.commitment_resources)
    }
    for (const item of this.commitments.values()) {
      if (instance_id !== undefined && item.owner.instance_id !== instance_id) continue
      add(item.resources)
    }
    if (Object.values(total).some(value => value > BigInt(Number.MAX_SAFE_INTEGER))) throw new Error('Resource accounting overflow')
    return { memory_bytes: Number(total.memory_bytes), pids: Number(total.pids) }
  }

  /** Remaining committed-budget headroom. Unknown commitments and occupied baselines stay charged. */
  remaining(instance_id?: string): ExecutionResourceVector {
    this.assertMutable()
    const limit = instance_id === undefined ? this.capacity : this.instanceLimits.get(instance_id)
    if (!limit) throw new Error('Unregistered resource owner')
    return available(limit, this.used(instance_id))
  }

  snapshot(): ExecutionResourceLedgerSnapshot {
    return { version: 3, baselines: Array.from(this.baselines.values(), copyBaseline), pool_baselines: Array.from(this.poolBaselines.values(), copyPoolBaseline),
      leases: Array.from(this.leases.values(), copyPoolLease), commitments: Array.from(this.commitments.values(), copyCommitment) }
  }

  getBaseline(baseline_id: string): ExecutionResourceBaseline | null {
    const value = this.baselines.get(baseline_id)
    return value ? copyBaseline(value) : null
  }

  getPoolBaseline(baseline_id: string): ExecutionResourcePoolBaseline | null {
    const value = this.poolBaselines.get(baseline_id)
    return value ? copyPoolBaseline(value) : null
  }

  get persistenceBlocked(): boolean { return this.poolPersistenceUnknown }

  reserveControlSlot(baseline_id: string, claim: ControlClaim): { status: 'reserved'; lease: ExecutionControlPoolLease } | Exclude<ReservationResult, { status: 'reserved' }> {
    this.assertMutable()
    if (!closed(claim, 'binding_sha256,boot_id,gid,instance_id,startup_id,uid')) throw new Error('Invalid control pool claim')
    const baseline = this.requirePoolBaseline(baseline_id, 'control')
    const lease = copyPoolLease({ ...this.poolBinding(baseline, claim), kind: 'control', instance_id: claim.instance_id,
      startup_id: claim.startup_id, state: 'reserved' }) as ExecutionControlPoolLease
    if ([...this.leases.values()].some(row => row.kind === 'control' && row.startup_id === lease.startup_id)) throw new Error('Control startup already has a lease')
    const scope = this.poolCapacityScope(baseline, lease)
    if (scope) return { status: 'capacity_wait', scope }
    this.persistPoolChange(null, lease, null)
    this.leases.set(lease.lease_id, lease)
    return { status: 'reserved', lease: copyPoolLease(lease) as ExecutionControlPoolLease }
  }

  reserveWorkSlot(baseline_id: string, claim: WorkClaim): { status: 'reserved'; lease: ExecutionWorkPoolLease; commitment: ExecutionResourceCommitment } | Exclude<ReservationResult, { status: 'reserved' }> {
    this.assertMutable()
    if (!closed(claim, 'binding_sha256,boot_id,domain_id,execution_id,gid,owner,uid')) throw new Error('Invalid work pool claim')
    const baseline = this.requirePoolBaseline(baseline_id, 'work'), commitment_id = randomUUID()
    const lease = copyPoolLease({ ...this.poolBinding(baseline, claim), kind: 'work', owner: claim.owner,
      domain_id: claim.domain_id, execution_id: claim.execution_id, commitment_id }) as ExecutionWorkPoolLease
    if (this.commitments.has(commitment_id) || [...this.leases.values()].some(row => row.kind === 'work' && row.domain_id === lease.domain_id)) throw new Error('Work domain already has a lease')
    this.assertNew(lease.owner, lease.execution_id)
    const scope = this.poolCapacityScope(baseline, lease)
    if (scope) return { status: 'capacity_wait', scope }
    const commitment = copyCommitment({ commitment_id, owner: lease.owner, execution_id: lease.execution_id,
      resources: baseline.commitment_resources, state: 'reserved' })
    this.persistPoolChange(null, lease, { before: null, after: commitment })
    this.commitments.set(commitment_id, commitment);this.leases.set(lease.lease_id, lease)
    return { status: 'reserved', lease: copyPoolLease(lease) as ExecutionWorkPoolLease, commitment: copyCommitment(commitment) }
  }

  commitControlSlot(reference: ExecutionControlPoolLease): ExecutionControlPoolLease {
    return this.transitionControlSlot(reference, 'committed')
  }

  markControlSlotUnknown(reference: ExecutionControlPoolLease): ExecutionControlPoolLease {
    return this.transitionControlSlot(reference, 'unknown')
  }

  releaseControlSlot(reference: ExecutionControlPoolLease, evidence: 'not_dispatched' | 'stopped'): boolean {
    this.assertMutable()
    const original = this.requirePoolLease(reference, 'control') as ExecutionControlPoolLease | null
    if (!original) return false
    this.assertReleaseEvidence(original.state, evidence)
    this.persistPoolChange(original, null, null)
    this.leases.delete(original.lease_id)
    return true
  }

  releaseWorkSlot(reference: ExecutionWorkPoolLease, evidence: 'not_dispatched' | 'stopped'): boolean {
    this.assertMutable()
    const original = this.requirePoolLease(reference, 'work') as ExecutionWorkPoolLease | null
    if (!original) return false
    const commitment = this.requireCommitment({ commitment_id: original.commitment_id, owner: original.owner, execution_id: original.execution_id })
    this.assertReleaseEvidence(commitment.state, evidence)
    this.persistPoolChange(original, null, { before: commitment, after: null })
    this.commitments.delete(commitment.commitment_id);this.leases.delete(original.lease_id)
    return true
  }

  private assertReleaseEvidence(state: ExecutionResourceCommitment['state'], evidence: 'not_dispatched' | 'stopped'): void {
    if (!['not_dispatched', 'stopped'].includes(evidence) || evidence === 'not_dispatched' && state !== 'reserved') throw new Error('Original pool execution has no release evidence')
  }

  private poolBinding(baseline: ExecutionResourcePoolBaseline, claim: PoolBinding) {
    const lease_id = randomUUID()
    if (this.leases.has(lease_id)) throw new Error('Duplicate pool lease generation')
    return { lease_id, baseline_id: baseline.baseline_id, pool_id: baseline.pool_id, slot_id: baseline.slot_id,
      boot_id: claim.boot_id, binding_sha256: claim.binding_sha256, uid: claim.uid, gid: claim.gid }
  }

  private requirePoolBaseline(id: string, kind: 'control' | 'work'): ExecutionResourcePoolBaseline {
    const value = this.poolBaselines.get(id)
    if (!value || value.kind !== kind) throw new Error('Pool slot role or identity mismatch')
    return value
  }

  private poolCapacityScope(baseline: ExecutionResourcePoolBaseline, lease: ExecutionResourcePoolLease): 'instance' | 'platform' | undefined {
    const instance = leaseInstance(lease), limit = this.instanceLimits.get(instance)
    if (!limit) throw new Error('Unregistered pool owner')
    const own = [...this.leases.values()].filter(row => leaseInstance(row) === instance)
    if (own.some(row => row.uid !== lease.uid || row.gid !== lease.gid || row.binding_sha256 !== lease.binding_sha256)) throw new Error('Pool owner binding changed')
    if (own.filter(row => row.kind === lease.kind).length >= (lease.kind === 'control' ? 1 : 2)) return 'instance'
    if ([...this.leases.values()].some(row => row.baseline_id === baseline.baseline_id)) return 'platform'
    const amount = { memory_bytes: baseline.resources.memory_bytes + baseline.commitment_resources.memory_bytes,
      pids: baseline.resources.pids + baseline.commitment_resources.pids }
    if (!Object.values(amount).every(Number.isSafeInteger) || !fits(amount, available(limit, this.used(instance)))) return 'instance'
    const remaining = available(this.capacity, this.used())
    if (!fits(baseline.commitment_resources, remaining)) return 'platform'
    if (lease.kind === 'control' && !this.hasWorkCapacity(lease.boot_id, available(remaining, baseline.commitment_resources))) return 'platform'
  }

  // A live work reservation already carries its full cost. Uncertain or earlier-boot leases only consume capacity.
  private hasWorkCapacity(boot: string, afterControl: ExecutionResourceVector): boolean {
    const occupied = new Set<string>()
    for (const lease of this.leases.values()) {
      if (lease.kind !== 'work') continue
      const state = this.commitments.get(lease.commitment_id)?.state
      if (lease.boot_id === boot && (state === 'reserved' || state === 'committed')) return true
      occupied.add(lease.baseline_id)
    }
    const slots = [...this.poolBaselines.values()].filter(slot => slot.kind === 'work')
    // Standalone control ledgers have no work pool. Linux system requires K + 1 work slots at composition.
    return slots.length === 0 || slots.some(slot => !occupied.has(slot.baseline_id) && fits(slot.commitment_resources, afterControl))
  }

  private requirePoolLease(reference: ExecutionResourcePoolLease, kind: 'control' | 'work'): ExecutionResourcePoolLease | null {
    const ref = copyPoolLease(reference)
    if (ref.kind !== kind) throw new Error('Pool lease role mismatch')
    const current = this.leases.get(ref.lease_id)
    if (!current) return null
    const comparable = current.kind === 'control' && ref.kind === 'control' ? { ...current, state: ref.state } : current
    if (!isDeepStrictEqual(comparable, ref)) throw new Error('Pool lease identity mismatch')
    return current
  }

  private workLease(commitment_id: string): ExecutionWorkPoolLease | undefined {
    return [...this.leases.values()].find((row): row is ExecutionWorkPoolLease => row.kind === 'work' && row.commitment_id === commitment_id)
  }

  private transitionControlSlot(reference: ExecutionControlPoolLease, state: 'committed' | 'unknown'): ExecutionControlPoolLease {
    this.assertMutable()
    const original = this.requirePoolLease(reference, 'control') as ExecutionControlPoolLease | null
    if (!original || (state === 'committed' ? original.state !== 'reserved' : original.state === 'reserved')) throw new Error('Invalid control pool transition')
    const next = { ...original, state }
    this.persistPoolChange(original, next, null);this.leases.set(next.lease_id, next)
    return copyPoolLease(next) as ExecutionControlPoolLease
  }

  private restorePoolLeases(values: readonly ExecutionResourcePoolLease[]): void {
    if (values.length > this.poolBaselines.size) throw new Error('Too many pool leases')
    const slots = new Set<string>(), commitments = new Set<string>(), executions = new Set<string>()
    for (const raw of values) {
      const lease = copyPoolLease(raw), baseline = this.requirePoolBaseline(lease.baseline_id, lease.kind)
      const execution = lease.kind + ':' + (lease.kind === 'control' ? lease.startup_id : lease.domain_id)
      if (this.leases.has(lease.lease_id) || slots.has(lease.baseline_id) || !this.instanceLimits.has(leaseInstance(lease))
        || executions.has(execution) || baseline.pool_id !== lease.pool_id || baseline.slot_id !== lease.slot_id) throw new Error('Invalid restored pool lease')
      if (lease.kind === 'work') {
        const commitment = this.commitments.get(lease.commitment_id)
        if (!commitment || commitments.has(lease.commitment_id) || !sameExecution(commitment, lease.owner, lease.execution_id)
          || !isDeepStrictEqual(commitment.resources, baseline.commitment_resources)) throw new Error('Pool commitment binding changed')
        commitments.add(lease.commitment_id)
      } else lease.state = 'unknown'
      executions.add(execution);slots.add(lease.baseline_id);this.leases.set(lease.lease_id, lease)
    }
    if (this.poolBaselines.size && commitments.size !== this.commitments.size) throw new Error('Pool commitment has no lease')
    if (!fits(this.used(), this.capacity)) throw new Error('Restored pool exceeds platform capacity')
    for (const [instance, limit] of this.instanceLimits) {
      const own = [...this.leases.values()].filter(row => leaseInstance(row) === instance)
      if (!fits(this.used(instance), limit) || own.filter(row => row.kind === 'control').length > 1 || own.filter(row => row.kind === 'work').length > 2
        || own.some(row => row.uid !== own[0].uid || row.gid !== own[0].gid || row.binding_sha256 !== own[0].binding_sha256)) throw new Error('Restored pool exceeds or changes instance binding')
    }
  }

  private persistPoolChange(before: ExecutionResourcePoolLease | null, after: ExecutionResourcePoolLease | null,
    commitment: ExecutionResourcePoolChange['commitment']): void {
    if (!this.persistPool) throw new Error('Pool lease synchronous persistence is required')
    try {
      this.persistSynchronously(() => this.persistPool!({ before: before && copyPoolLease(before), after: after && copyPoolLease(after),
        commitment: commitment && { before: commitment.before && copyCommitment(commitment.before), after: commitment.after && copyCommitment(commitment.after) } }))
    } catch (error) { this.poolPersistenceUnknown = true;throw error }
  }

  private assertMutable(): void {
    if (this.poolPersistenceUnknown) throw new Error('Pool persistence is unknown; new execution admission is blocked')
    if (this.changing) throw new Error('Execution resource mutation already in progress')
  }

  private persistChange(before: ExecutionResourceCommitment | null, after: ExecutionResourceCommitment | null): void {
    const lease = this.workLease((before || after)!.commitment_id)
    if (lease) return this.persistPoolChange(lease, lease, { before, after })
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
