import { isDeepStrictEqual } from 'node:util'
import { ExecutionResourceLedger, type ExecutionResourcePoolChange } from './execution-resource-ledger.js'
import { ExecutionPlatformState, type ExecutionPlatformStateChange } from './execution-platform-state.js'
import type { ExecutionResourceBaseline, ExecutionResourceCommitment, ExecutionResourceVector, ExecutionResourcePoolBaseline, ExecutionControlPoolLease, ExecutionWorkPoolLease, ExecutionResourcePoolLease } from './execution-resource-types.js'
import type { ExecutionInstanceProvision, ExecutionPlatformInstance } from './execution-platform-state-types.js'
import { controlUuid } from './execution-control-protocol.js'

/** The Root owner supplies an already opened, never implicitly initialized, SQLite store. */
export class SqliteExecutionResourceLedger extends ExecutionResourceLedger {
  private readonly persisted: Map<string, ExecutionResourceCommitment>
  private readonly persistedLeases: Map<string, ExecutionResourcePoolLease>
  constructor(private readonly store: ExecutionPlatformState, capacity: ExecutionResourceVector,
    instanceLimits: ReadonlyMap<string, ExecutionResourceVector>, baselines: ReadonlyArray<ExecutionResourceBaseline>, poolBaselines: ReadonlyArray<ExecutionResourcePoolBaseline> = [],
    stageControlCore?: (before: ExecutionControlPoolLease | null, after: ExecutionControlPoolLease | null) => Extract<ExecutionPlatformStateChange, { kind: 'core' }>,
    stageWorkDomain?: (before: ExecutionWorkPoolLease | null, after: ExecutionWorkPoolLease | null,
      commitment: NonNullable<ExecutionResourcePoolChange['commitment']>) => Extract<ExecutionPlatformStateChange, { kind: 'domain' }>) {
    const instances = store.list('instance')
    if (instances.length !== instanceLimits.size || instances.some(item => !isDeepStrictEqual(item.limit, instanceLimits.get(item.instance_id)))) {
      throw new Error('Execution state instance inventory differs from trusted configuration')
    }
    const snapshot = { version: 3 as const, baselines: store.list('baseline'), pool_baselines: store.list('pool_baseline'),
      leases: store.list('pool_lease'), commitments: store.list('commitment') }
    const persisted = new Map(snapshot.commitments.map(item => [item.commitment_id, item]))
    const leases = new Map(snapshot.leases.map(item => [item.lease_id, item]))
    super(capacity, instanceLimits, snapshot, baselines, (before, after) => {
      const id = (before || after)!.commitment_id
      const original = persisted.get(id) ?? null
      if (before ? !original : original !== null) throw new Error('Execution state commitment identity changed')
      store.commit([{ kind: 'commitment', key: id, before: original, after }])
      if (after) persisted.set(id, structuredClone(after))
      else persisted.delete(id)
      return true
    }, poolBaselines, change => {
      const id = (change.before || change.after)!.lease_id, original = leases.get(id) ?? null
      if (change.before ? !original : original !== null) throw new Error('Original pool lease changed')
      if (original && change.before) {
        const comparable = original.kind === 'control' && change.before.kind === 'control' ? { ...original, state: change.before.state } : original
        if (!isDeepStrictEqual(comparable, change.before)) throw new Error('Original pool lease binding changed')
      }
      const changes: ExecutionPlatformStateChange[] = [{ kind: 'pool_lease', key: id, before: original, after: change.after }]
      const lease = (change.before || change.after)!
      if (stageControlCore && lease.kind === 'control') {
        const core = stageControlCore(structuredClone(change.before) as ExecutionControlPoolLease | null, structuredClone(change.after) as ExecutionControlPoolLease | null)
        if (!core || core.kind !== 'core' || core.key !== lease.baseline_id || !core.after
          || core.after.instance_id !== lease.instance_id || core.after.uid !== lease.uid) throw new Error('Original control Core transaction is not verified')
        changes.push(core)
      }
      const row = change.commitment
      const commitmentId = row && (row.before || row.after)!.commitment_id
      if (row && commitmentId) {
        const prior = persisted.get(commitmentId) ?? null
        if (row.before ? !prior : prior !== null) throw new Error('Original pool commitment changed')
        changes.push({ kind: 'commitment', key: commitmentId, before: prior, after: row.after })
      }
      if (stageWorkDomain && lease.kind === 'work') {
        if (!row) throw new Error('Original work pool commitment transaction is missing')
        const domain = stageWorkDomain(structuredClone(change.before) as ExecutionWorkPoolLease | null,
          structuredClone(change.after) as ExecutionWorkPoolLease | null, structuredClone(row))
        if (!domain || domain.kind !== 'domain' || domain.key !== lease.domain_id || !domain.after
          || domain.after.domain_id !== lease.domain_id || domain.after.commitment_id !== lease.commitment_id
          || domain.after.execution_id !== lease.execution_id || !isDeepStrictEqual(domain.after.owner, lease.owner)) throw new Error('Original work domain transaction is not verified')
        changes.push(domain)
      }
      store.commit(changes)
      if (row && commitmentId) {
        if (row.after) persisted.set(commitmentId, structuredClone(row.after))
        else persisted.delete(commitmentId)
      }
      if (change.after) leases.set(id, structuredClone(change.after))
      else leases.delete(id)
      return true
    })
    this.persisted = persisted
    this.persistedLeases = leases
  }

  get persistenceBlocked(): boolean { return this.store.persistenceBlocked || super.persistenceBlocked }

  stagePriorBootSettlement(originals: readonly ExecutionResourceCommitment[]): () => void {
    const values = structuredClone([...originals]), sameOriginal = () => values.every(row => isDeepStrictEqual(this.persisted.get(row.commitment_id), row))
    this.store.assertAvailable()
    if (!sameOriginal()) throw new Error('Original settlement commitments changed')
    const publish = this.stageCommitmentSettlement(values)
    return () => {
      this.store.assertAvailable()
      if (!sameOriginal() || values.some(row => this.store.read('commitment', row.commitment_id) !== null)) throw new Error('Settlement commitments are not durably confirmed')
      publish()
      for (const row of values) this.persisted.delete(row.commitment_id)
    }
  }

  stagePoolPriorBootSettlement(originalLeases: readonly ExecutionResourcePoolLease[], originalCommitments: readonly ExecutionResourceCommitment[]): () => void {
    const leases = structuredClone([...originalLeases]), commitments = structuredClone([...originalCommitments])
    const sameOriginal = () => leases.every(row => isDeepStrictEqual(this.persistedLeases.get(row.lease_id), row))
      && commitments.every(row => isDeepStrictEqual(this.persisted.get(row.commitment_id), row))
    this.store.assertAvailable()
    if (!sameOriginal()) throw new Error('Original pool settlement records changed')
    const publish = this.stagePoolSettlement(leases, commitments)
    return () => {
      this.store.assertAvailable()
      if (!sameOriginal() || leases.some(row => this.store.read('pool_lease', row.lease_id) !== null)
        || commitments.some(row => this.store.read('commitment', row.commitment_id) !== null)) throw new Error('Pool settlement is not durably confirmed')
      publish()
      for (const row of commitments) this.persisted.delete(row.commitment_id)
      for (const row of leases) this.persistedLeases.delete(row.lease_id)
    }
  }

  registerProvision(instance: ExecutionPlatformInstance, baselines: ReadonlyArray<ExecutionResourceBaseline>, provision: ExecutionInstanceProvision) {
    if (!instance || !provision || Object.keys(instance).sort().join(',') !== 'instance_id,limit'
      || !instance.limit || Object.keys(instance.limit).sort().join(',') !== 'memory_bytes,pids'
      || Object.keys(provision).sort().join(',') !== 'binding_sha256,instance_id,operation_id,phase,profile_sha256,uid,version'
      || provision.version !== 1 || provision.phase !== 'reserved' || !controlUuid(provision.operation_id)
      || !Number.isSafeInteger(provision.uid) || provision.uid < 1 || provision.uid > 0xfffffffe
      || ![instance.instance_id, provision.binding_sha256, provision.profile_sha256].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
      || provision.instance_id !== instance.instance_id) throw new Error('Invalid instance provision reservation')
    const original = structuredClone({ instance, baselines, provision })
    return this.registerResourceInstance(original.instance.instance_id, original.instance.limit, original.baselines, () => {
      this.store.commit([
        { kind: 'instance', key: original.instance.instance_id, before: null, after: original.instance },
        ...original.baselines.map(after => ({ kind: 'baseline' as const, key: after.baseline_id, before: null, after })),
        { kind: 'provision', key: original.instance.instance_id, before: null, after: original.provision },
      ])
      return true
    })
  }
}
