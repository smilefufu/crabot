import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionResourceCommitment, ExecutionResourceOwner } from './execution-resource-types.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord, ExecutionDomainSnapshot } from './execution-domain-types.js'
import { copyResourceFloor } from './execution-resource-floor.js'

type DomainRef = Pick<ExecutionDomainRecord, 'domain_id' | 'owner' | 'execution_id' | 'commitment_id'>

function identity(value: string): void {
  if (typeof value !== 'string' || !value.length || value.length > 256 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('Invalid execution domain identity')
  }
}

function sameOwner(left: ExecutionResourceOwner, right: ExecutionResourceOwner): boolean {
  return !!left && !!right && left.instance_id === right.instance_id && left.runtime_id === right.runtime_id
}

export function referencesDomainWork(reference: DomainRef,
  value: Pick<ExecutionResourceCommitment,'commitment_id'|'owner'|'execution_id'> & { domain_id?: string }): boolean {
  return value.domain_id === reference.domain_id || value.commitment_id === reference.commitment_id
    || sameOwner(value.owner, reference.owner) && value.execution_id === reference.execution_id
}

function copy(record: ExecutionDomainRecord): ExecutionDomainRecord {
  if (!record || !record.owner) throw new Error('Missing execution domain identity')
  for (const value of [record.domain_id, record.owner.instance_id, record.owner.runtime_id, record.execution_id, record.commitment_id]) identity(value)
  if (record.sandbox_id !== null) identity(record.sandbox_id)
  if (!['preparing','ready','stopping','unknown','stopped'].includes(record.state) || typeof record.stop_requested !== 'boolean') {
    throw new Error('Invalid execution domain state')
  }
  return { domain_id: record.domain_id, owner: { instance_id: record.owner.instance_id, runtime_id: record.owner.runtime_id }, execution_id: record.execution_id,
    commitment_id: record.commitment_id, sandbox_id: record.sandbox_id, state: record.state, stop_requested: record.stop_requested }
}
export { copy as copyExecutionDomainRecord }

/** Ownership metadata only. Evidence must come from the trusted real backend, never an Agent request. */
export class ExecutionDomainRegistry {
  private readonly records = new Map<string, ExecutionDomainRecord>()
  private blocked = false
  private changing = false

  constructor(private readonly ledger: ExecutionResourceLedger, private readonly persist: (snapshot: ExecutionDomainSnapshot, changed: ExecutionDomainRecord) => true,
    snapshot: ExecutionDomainSnapshot = { version: 1, domains: [] }) {
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.domains)) throw new Error('Invalid execution domain snapshot')
    for (const value of snapshot.domains) {
      const record = copy(value)
      this.assertUnique(record)
      if (record.state !== 'stopped') {
        this.requireCommitment(record)
        record.state = 'unknown'
      }
      this.records.set(record.domain_id, record)
    }
  }

  register(commitment: ExecutionResourceCommitment): ExecutionDomainRecord {
    this.assertWritable()
    const snapshot = this.ledger.snapshot(), lease = snapshot.leases.find(value => value.kind === 'work' && value.commitment_id === commitment.commitment_id)
    if (snapshot.pool_baselines.length && (!lease || lease.kind !== 'work')) throw new Error('Original work pool lease is required')
    const record: ExecutionDomainRecord = { domain_id: lease?.kind === 'work' ? lease.domain_id : randomUUID(), owner: { ...commitment.owner },
      execution_id: commitment.execution_id, commitment_id: commitment.commitment_id,
      sandbox_id: null, state: 'preparing', stop_requested: false }
    const actual = this.requireCommitment(record)
    if (actual.state !== 'reserved') throw new Error('Domain must be registered before creation is committed')
    record.owner = { ...actual.owner }
    this.assertUnique(record)
    this.save(record)
    return copy(record)
  }

  attachSandbox(reference: DomainRef, sandbox_id: string): ExecutionDomainRecord {
    this.assertWritable(); identity(sandbox_id)
    const record = this.requireRecord(reference)
    if (this.requireCommitment(record).state === 'reserved') throw new Error('Sandbox creation was not committed')
    if (record.state === 'stopped') throw new Error('Cannot attach a sandbox to a stopped domain')
    if (record.sandbox_id !== null && record.sandbox_id !== sandbox_id) throw new Error('Cannot replace a domain sandbox identity')
    if (Array.from(this.records.values()).some(item => item.domain_id !== record.domain_id && item.sandbox_id === sandbox_id)) {
      throw new Error('Sandbox identity already belongs to another domain')
    }
    record.sandbox_id = sandbox_id
    this.save(record)
    return copy(record)
  }

  acceptReady(evidence: ExecutionDomainEvidence): ExecutionDomainRecord {
    this.assertWritable()
    const record = this.requireEvidence(evidence)
    const actual = this.requireCommitment(record)
    if (record.state !== 'preparing' || record.stop_requested || record.sandbox_id === null
      || actual.state !== 'committed' || evidence.state !== 'running' || evidence.creation_settled !== true || evidence.ownership_verified !== true
      || evidence.isolation_verified !== true || evidence.resource_limits_verified !== true) throw new Error('Execution domain protection is not verified')
    record.state = 'ready'
    this.save(record)
    return copy(record)
  }

  requestStop(reference: DomainRef): ExecutionDomainRecord {
    const record = this.requireRecord(reference)
    if (record.state === 'stopped') return copy(record)
    record.stop_requested = true; record.state = 'stopping'
    this.save(record)
    return copy(record)
  }

  markUnknown(reference: DomainRef): ExecutionDomainRecord {
    const record = this.requireRecord(reference)
    if (record.state !== 'stopped') { record.state = 'unknown'; this.save(record) }
    return copy(record)
  }

  confirmStopped(evidence: ExecutionDomainEvidence): ExecutionDomainRecord {
    const record = this.requireEvidence(evidence)
    if (evidence.state !== 'stopped' || evidence.creation_settled !== true || evidence.ownership_verified !== true || evidence.resources_reclaimed !== true) {
      throw new Error('Execution domain exit is not confirmed')
    }
    record.state = 'stopped'
    this.save(record)
    return this.returnStoppedResources(record)
  }

  private returnStoppedResources(reference: DomainRef): ExecutionDomainRecord {
    this.assertWritable()
    const record = this.requireRecord(reference)
    if (record.state !== 'stopped') throw new Error('Execution domain exit is not confirmed')
    try {
      const lease = this.ledger.snapshot().leases.find(value => value.kind === 'work' && value.commitment_id === record.commitment_id)
      if (lease?.kind === 'work') {
        if (lease.domain_id !== record.domain_id || !sameOwner(lease.owner, record.owner) || lease.execution_id !== record.execution_id) throw new Error('Original work pool domain differs')
        this.ledger.releaseWorkSlot(lease, 'stopped')
      } else this.ledger.release(record, 'stopped')
    }
    catch { this.blocked = true; throw new Error('Execution domain resource return failed; new execution admission is blocked') }
    return copy(record)
  }

  snapshot(): ExecutionDomainSnapshot {
    return { version: 1, domains: Array.from(this.records.values(), copy) }
  }

  get persistenceBlocked(): boolean { return this.blocked }

  /** Coupled publication after the Root store confirms both original domains and their exact commitments. */
  protected stageDomainSettlement(originals: readonly ExecutionDomainRecord[], publishCommitments: () => void): () => void {
    this.assertWritable()
    const values = originals.map(copy)
    if (new Set(values.map(row => row.domain_id)).size !== values.length) throw new Error('Duplicate settlement domain')
    const captured = values.map(row => {
      const actual = this.requireRecord(row)
      if (actual.state !== row.state && actual.state !== 'unknown'
        || !isDeepStrictEqual({ ...actual, state: row.state }, row)) throw new Error('Settlement domain differs from original')
      return actual
    })
    const completed = values.map(row => ({ ...row, state: 'stopped' as const, stop_requested: true }))
    return () => {
      this.assertWritable()
      if (captured.some(row => !isDeepStrictEqual(this.records.get(row.domain_id), row))) throw new Error('Settlement domain projection changed')
      publishCommitments()
      for (const row of completed) this.records.set(row.domain_id, row)
    }
  }

  /** Metadata owner only: its independent backend/file retirement proof precedes this synchronous publication. */
  protected consumeStoppedRecord(original: ExecutionDomainRecord, persistDeletion: () => true): void {
    this.assertWritable()
    const record = this.requireRecord(original), snapshot = this.ledger.snapshot()
    if (record.state !== 'stopped' || !isDeepStrictEqual(record, original) || this.ledger.persistenceBlocked
      || snapshot.commitments.some(value => referencesDomainWork(record, value))
      || snapshot.leases.some(value => value.kind === 'work' && referencesDomainWork(record, value))) {
      throw new Error('Original stopped domain still holds work or differs from its qualified row')
    }
    this.changing = true
    try {
      const receipt: unknown = persistDeletion()
      if (receipt !== true) {
        if (receipt && typeof (receipt as PromiseLike<unknown>).then === 'function') void Promise.resolve(receipt).catch(() => {})
        throw new Error('Domain consumption requires a synchronous durable receipt')
      }
      this.records.delete(record.domain_id)
    } catch {
      this.blocked = true
      throw new Error('Execution domain consumption is unconfirmed; new execution admission is blocked')
    } finally { this.changing = false }
  }

  private requireCommitment(record: ExecutionDomainRecord): ExecutionResourceCommitment {
    const actual = this.ledger.snapshot().commitments.find(item => item.commitment_id === record.commitment_id)
    if (!actual || !sameOwner(actual.owner, record.owner) || actual.execution_id !== record.execution_id) {
      throw new Error('Execution domain resource identity mismatch')
    }
    return actual
  }

  private requireRecord(reference: DomainRef): ExecutionDomainRecord {
    const record = this.records.get(reference.domain_id)
    if (!record || !sameOwner(record.owner, reference.owner) || record.execution_id !== reference.execution_id
      || record.commitment_id !== reference.commitment_id) throw new Error('Execution domain ownership mismatch')
    return copy(record)
  }

  private requireEvidence(evidence: ExecutionDomainEvidence): ExecutionDomainRecord {
    const record = this.requireRecord(evidence)
    if (record.sandbox_id !== evidence.sandbox_id) throw new Error('Execution domain observation belongs to another sandbox')
    if (!['running','stopped','unknown'].includes(evidence.state)
      || ![evidence.creation_settled,evidence.ownership_verified,evidence.isolation_verified,evidence.resource_limits_verified,evidence.resources_reclaimed].every(value => typeof value === 'boolean')) {
      throw new Error('Invalid execution domain evidence')
    }
    if (evidence.resource_floor !== null) {
      if (evidence.state !== 'stopped' || evidence.resources_reclaimed !== true) throw new Error('Invalid resource floor state')
      const id = evidence.resource_floor?.baseline_id, pooled = this.ledger.getPoolBaseline(id)
      if (pooled) {
        const lease = this.ledger.snapshot().leases.find(row => row.lease_id === evidence.resource_floor!.lease_id)
        if (pooled.kind !== 'work' || lease?.kind !== 'work' || lease.baseline_id !== id || lease.domain_id !== record.domain_id
          || lease.commitment_id !== record.commitment_id || lease.execution_id !== record.execution_id || !sameOwner(lease.owner, record.owner)
          || evidence.resource_floor.identity?.boot_id !== lease.boot_id) throw new Error('Invalid resource floor owner')
        copyResourceFloor(evidence.resource_floor, pooled)
      } else {
        const base = this.ledger.getBaseline(id)
        if (base?.instance_id !== record.owner.instance_id) throw new Error('Invalid resource floor owner')
        copyResourceFloor(evidence.resource_floor, base)
      }
    }
    return record
  }

  private assertUnique(record: ExecutionDomainRecord): void {
    if (this.records.has(record.domain_id) || Array.from(this.records.values()).some(item => item.commitment_id === record.commitment_id
      || sameOwner(item.owner, record.owner) && item.execution_id === record.execution_id
      || record.sandbox_id !== null && record.sandbox_id === item.sandbox_id)) throw new Error('Duplicate execution domain identity')
  }

  private assertWritable(): void {
    if (this.blocked || this.changing) throw new Error('Execution domain journal unavailable; new execution admission is blocked')
  }

  private save(record: ExecutionDomainRecord): void {
    this.assertWritable()
    this.changing = true
    try {
      const next = this.snapshot(), changed = copy(record)
      const index = next.domains.findIndex(item => item.domain_id === changed.domain_id)
      if (index < 0) next.domains.push(changed)
      else next.domains[index] = changed
      const receipt: unknown = this.persist(next, copy(changed))
      if (receipt !== true) {
        // A Promise is not a durable receipt. Do not let an invalid async writer
        // create an unhandled rejection, and freeze this registry permanently.
        if (receipt && typeof (receipt as PromiseLike<unknown>).then === 'function') void Promise.resolve(receipt).catch(() => {})
        throw new Error('Execution domain writer did not return a synchronous durable receipt')
      }
      this.records.set(changed.domain_id, copy(changed))
    }
    catch { this.blocked = true; throw new Error('Execution domain journal update failed; new execution admission is blocked') }
    finally { this.changing = false }
  }
}
