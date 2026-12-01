import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ExecutionDomainRecord, ExecutionResourceFloorEvidence } from './execution-domain-types.js'
import type { LinuxExecutionResourceLease, LinuxExecutionResourceSlot, LinuxExecutionResourceSlotSnapshot } from './execution-opensandbox-types.js'
import type { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { copyLinuxResourceIdentity, copyResourceFloor } from './execution-resource-floor.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'

type Configuration = Omit<LinuxExecutionResourceSlot, 'lease'>
const FILE = 'resource-slots.json'
const keys = (value: unknown, expected: string): void => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== expected) {
    throw new Error('Invalid execution resource slot record')
  }
}
const identifier = (value: string): void => {
  if (typeof value !== 'string' || !value.length || value.length > 256 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('Invalid execution resource slot identity')
  }
}

/** Fixed bounded ownership journal. Kernel checks belong to the Linux resource factory. */
export class LinuxExecutionSlots {
  private readonly journal: { initial: LinuxExecutionResourceSlotSnapshot; write(snapshot: LinuxExecutionResourceSlotSnapshot, changed: LinuxExecutionResourceSlot): void }
  private readonly slots = new Map<string, LinuxExecutionResourceSlot>()
  private readonly persisted = new Map<string, LinuxExecutionResourceSlot>()
  private blocked = false

  constructor(directory: string, private readonly ledger: Pick<ExecutionResourceLedger, 'getBaseline' | 'snapshot'> & { persistenceBlocked: boolean },
    configuration: ReadonlyArray<Configuration>, maxBytes: number, private readonly store?: ExecutionPlatformState, bootId?: string,
    withheld?: ReadonlySet<string>) {
    if (bootId !== undefined && !controlUuid(bootId)) throw new Error('Invalid execution resource slot boot')
    if (store) {
      const values = store.list('work_slot')
      for (const slot of values) this.persisted.set(slot.baseline_id, slot)
      this.journal = { initial: { version: 1, slots: values }, write: (_snapshot, changed) => {
        store.commit([{ kind: 'work_slot', key: changed.baseline_id, before: this.persisted.get(changed.baseline_id) ?? null, after: changed }])
        this.persisted.set(changed.baseline_id, structuredClone(changed))
      } }
    } else this.journal = new PrivateExecutionJournal(directory, FILE, maxBytes)
    const expected = new Map<string, LinuxExecutionResourceSlot>()
    for (const value of configuration) {
      const slot = this.copy({ ...value, lease: null })
      if (expected.has(slot.baseline_id)) throw new Error('Duplicate execution resource slot')
      expected.set(slot.baseline_id, slot)
    }
    const snapshot = this.journal.initial
    keys(snapshot, 'slots,version')
    if (snapshot.version !== 1 || !Array.isArray(snapshot.slots) || snapshot.slots.length !== expected.size) {
      throw new Error('Execution resource slot inventory differs from trusted configuration')
    }
    const domains = new Set<string>(), commitments = new Set<string>(), leases = new Set<string>(), groups = new Set<string>(), ids = new Set<string>()
    for (const value of snapshot.slots) {
      const slot = this.copy(value), configured = expected.get(slot.baseline_id)
      if (!configured || ids.has(slot.baseline_id) || groups.has(slot.parent.cgroup_path)
        || JSON.stringify({ ...slot, lease: null }) !== JSON.stringify(configured)) throw new Error('Execution resource slot configuration changed')
      groups.add(slot.parent.cgroup_path);ids.add(slot.baseline_id)
      if (slot.lease) {
        const lease = slot.lease
        if (domains.has(lease.domain_id) || commitments.has(lease.commitment_id) || leases.has(lease.lease_id)) {
          throw new Error('Duplicate execution resource slot lease')
        }
        domains.add(lease.domain_id);commitments.add(lease.commitment_id);leases.add(lease.lease_id)
        this.verifyRestoredCommitment(lease)
        lease.state = 'unknown'
      }
      // A prior-boot lease still has to agree with the ledger, but its slot cannot participate in this boot's admission.
      if ((bootId === undefined || slot.identity.boot_id === bootId) && !withheld?.has(slot.instance_id)) this.slots.set(slot.baseline_id, slot)
    }
  }

  static initialize(directory: string, configuration: ReadonlyArray<Configuration>): void {
    const snapshot: LinuxExecutionResourceSlotSnapshot = { version: 1, slots: configuration.map(slot => ({ ...structuredClone(slot), lease: null })) }
    PrivateExecutionJournal.initialize(directory, FILE, snapshot)
  }

  get persistenceBlocked(): boolean { return this.blocked || this.ledger.persistenceBlocked }
  snapshot(): LinuxExecutionResourceSlotSnapshot { return { version: 1, slots: [...this.slots.values()].map(slot => this.copy(slot)) } }

  /** Validate before the completion transaction; publish only its exact new rows afterward. */
  stageProvision(values: ReadonlyArray<LinuxExecutionResourceSlot>): () => void {
    this.writable()
    if (!this.store || !Array.isArray(values)) throw new ExecutionControlError('NOT_READY')
    const additions = values.map(value => this.copy(value)), ids = new Set<string>()
    const immutable = (slot: LinuxExecutionResourceSlot) => ({ ...slot, lease: null })
    const roots = [...this.slots.values()].map(slot => slot.parent.cgroup_path)
    for (const slot of additions) {
      if (ids.has(slot.baseline_id)) throw new ExecutionControlError('NOT_READY')
      ids.add(slot.baseline_id)
      const existing = this.slots.get(slot.baseline_id), root = slot.parent.cgroup_path
      if (existing) {
        if (!isDeepStrictEqual(immutable(existing), immutable(slot))) throw new ExecutionControlError('NOT_READY')
      } else {
        if (slot.lease !== null || roots.some(other => root === other || root.startsWith(other + '/') || other.startsWith(root + '/'))) {
          throw new ExecutionControlError('NOT_READY')
        }
        roots.push(root)
      }
    }
    return () => {
      this.writable();this.store!.assertAvailable()
      for (const slot of additions) {
        const actual = this.store!.read('work_slot', slot.baseline_id), current = this.slots.get(slot.baseline_id)
        if (!actual || !isDeepStrictEqual(immutable(actual), immutable(slot)) || !current && actual.lease !== null
          || current && !isDeepStrictEqual(immutable(current), immutable(slot))) throw new ExecutionControlError('NOT_READY')
      }
      for (const slot of additions) if (!this.slots.has(slot.baseline_id)) {
        this.persisted.set(slot.baseline_id, structuredClone(slot));this.slots.set(slot.baseline_id, this.copy(slot))
      }
    }
  }

  lookup(record: ExecutionDomainRecord): LinuxExecutionResourceSlot | null {
    const slot = [...this.slots.values()].find(value => value.lease?.domain_id === record.domain_id)
    if (!slot) return null
    const lease = slot.lease!
    if (lease.owner.instance_id !== record.owner.instance_id || lease.owner.runtime_id !== record.owner.runtime_id
      || lease.execution_id !== record.execution_id || lease.commitment_id !== record.commitment_id) throw new ExecutionControlError('UNAUTHORIZED')
    return this.copy(slot)
  }

  claim(record: ExecutionDomainRecord, baseline_id?: string): LinuxExecutionResourceSlot | null {
    this.writable()
    if (!controlUuid(record.domain_id) || record.state !== 'preparing' || record.sandbox_id !== null || this.lookup(record)) {
      throw new ExecutionControlError('OUTCOME_UNKNOWN')
    }
    const held = this.ledger.snapshot().commitments.find(item => item.commitment_id === record.commitment_id)
    if (!held || held.state !== 'committed' || held.owner.instance_id !== record.owner.instance_id
      || held.owner.runtime_id !== record.owner.runtime_id || held.execution_id !== record.execution_id) throw new ExecutionControlError('NOT_READY')
    if ([...this.slots.values()].some(slot => slot.lease?.commitment_id === record.commitment_id)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    const available = [...this.slots.values()].find(value => value.instance_id === record.owner.instance_id && value.lease === null
      && (baseline_id === undefined || value.baseline_id === baseline_id))
    if (!available) return null
    const slot = this.copy(available)
    slot.lease = { lease_id: randomUUID(), domain_id: record.domain_id, owner: { ...record.owner }, execution_id: record.execution_id,
      commitment_id: record.commitment_id, resources: { ...held.resources }, state: 'assigned', resource_floor: null }
    this.save(slot)
    return this.copy(slot)
  }

  reclaim(record: ExecutionDomainRecord, lease_id: string): LinuxExecutionResourceSlot {
    const slot = this.original(record, lease_id)
    slot.lease!.state = 'reclaiming'
    this.save(slot)
    return this.copy(slot)
  }

  seal(record: ExecutionDomainRecord, evidence: ExecutionResourceFloorEvidence): LinuxExecutionResourceSlot {
    const slot = this.original(record, evidence.lease_id)
    if (!['reclaiming', 'sealed'].includes(slot.lease!.state)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    const proof = this.floor(slot, evidence)
    slot.lease!.state = 'sealed';slot.lease!.resource_floor = proof
    this.save(slot)
    return this.copy(slot)
  }

  complete(record: ExecutionDomainRecord, lease_id: string): boolean {
    this.writable()
    if (!this.lookup(record)) return false
    const slot = this.original(record, lease_id)
    if (record.state !== 'stopped' || slot.lease!.state !== 'sealed' || !slot.lease!.resource_floor
      || this.ledger.snapshot().commitments.some(item => item.commitment_id === record.commitment_id)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    slot.lease = null
    this.save(slot)
    return true
  }

  private original(record: ExecutionDomainRecord, lease_id: string): LinuxExecutionResourceSlot {
    this.writable()
    const selected = this.lookup(record)
    if (!selected || selected.lease!.lease_id !== lease_id) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    return selected
  }

  private copy(value: LinuxExecutionResourceSlot): LinuxExecutionResourceSlot {
    keys(value, 'baseline_id,identity,instance_id,lease,parent')
    identifier(value.baseline_id);identifier(value.instance_id)
    const baseline = this.ledger.getBaseline(value.baseline_id), role = value.parent
    keys(role, 'cgroup_path,memory_bytes,nano_cpus,parent,pids')
    if (!baseline || baseline.instance_id !== value.instance_id || role.memory_bytes !== baseline.resources.memory_bytes || role.pids !== baseline.resources.pids
      || typeof role.parent !== 'string' || !/^[A-Za-z0-9_-]{1,220}\.slice$/.test(role.parent)
      || typeof role.cgroup_path !== 'string' || !path.isAbsolute(role.cgroup_path) || path.normalize(role.cgroup_path) !== role.cgroup_path
      || path.basename(role.cgroup_path) !== role.parent || !Number.isSafeInteger(role.nano_cpus) || role.nano_cpus <= 0) {
      throw new Error('Invalid fixed execution resource slot')
    }
    const slot: LinuxExecutionResourceSlot = { baseline_id: value.baseline_id, instance_id: value.instance_id,
      parent: { parent: role.parent, cgroup_path: role.cgroup_path, memory_bytes: role.memory_bytes, nano_cpus: role.nano_cpus, pids: role.pids },
      identity: copyLinuxResourceIdentity(value.identity), lease: null }
    if (value.lease !== null) {
      const lease = value.lease
      keys(lease, 'commitment_id,domain_id,execution_id,lease_id,owner,resource_floor,resources,state')
      keys(lease.owner, 'instance_id,runtime_id');keys(lease.resources, 'memory_bytes,pids')
      for (const field of [lease.owner.instance_id, lease.owner.runtime_id, lease.execution_id, lease.commitment_id]) identifier(field)
      if (!controlUuid(lease.lease_id) || !controlUuid(lease.domain_id) || lease.owner.instance_id !== slot.instance_id
        || !['assigned', 'reclaiming', 'sealed', 'unknown'].includes(lease.state)
        || ![lease.resources.memory_bytes, lease.resources.pids].every(value => Number.isSafeInteger(value) && value > 0)) {
        throw new Error('Invalid execution resource slot lease')
      }
      slot.lease = { ...lease, owner: { ...lease.owner }, resources: { ...lease.resources }, resource_floor: null }
      if (lease.resource_floor !== null) slot.lease.resource_floor = this.floor(slot, lease.resource_floor)
      if ((lease.state === 'sealed' && !slot.lease.resource_floor) || (lease.state === 'assigned' && slot.lease.resource_floor)) {
        throw new Error('Invalid execution resource slot sealing record')
      }
    }
    return slot
  }

  private floor(slot: LinuxExecutionResourceSlot, value: ExecutionResourceFloorEvidence): ExecutionResourceFloorEvidence {
    const proof = copyResourceFloor(value, this.ledger.getBaseline(slot.baseline_id))
    if (!slot.lease || proof.lease_id !== slot.lease.lease_id || JSON.stringify(proof.identity) !== JSON.stringify(slot.identity)) {
      throw new Error('Resource floor belongs to another lease or kernel generation')
    }
    return proof
  }

  private verifyRestoredCommitment(lease: LinuxExecutionResourceLease): void {
    const held = this.ledger.snapshot().commitments.find(item => item.commitment_id === lease.commitment_id)
    if (!held && lease.resource_floor) return
    if (!held || held.owner.instance_id !== lease.owner.instance_id || held.owner.runtime_id !== lease.owner.runtime_id
      || held.execution_id !== lease.execution_id || !['committed', 'unknown'].includes(held.state)
      || held.resources.memory_bytes !== lease.resources.memory_bytes || held.resources.pids !== lease.resources.pids) {
      throw new Error('Execution resource lease does not match its original commitment')
    }
  }
  private writable(): void {
    if (this.persistenceBlocked) throw new ExecutionControlError('SERVICE_UNAVAILABLE')
  }
  private save(slot: LinuxExecutionResourceSlot): void {
    try {
      const changed = this.copy(slot), next = this.snapshot()
      next.slots = next.slots.map(value => value.baseline_id === changed.baseline_id ? changed : value)
      this.journal.write(next, this.copy(changed))
      this.slots.set(changed.baseline_id, this.copy(changed))
    }
    catch { this.blocked = true;throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
  }
}
