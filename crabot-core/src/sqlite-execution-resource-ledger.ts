import { isDeepStrictEqual } from 'node:util'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionResourceBaseline, ExecutionResourceCommitment, ExecutionResourceVector } from './execution-resource-types.js'
import type { ExecutionInstanceProvision, ExecutionPlatformInstance } from './execution-platform-state-types.js'
import { controlUuid } from './execution-control-protocol.js'

/** The Root owner supplies an already opened, never implicitly initialized, SQLite store. */
export class SqliteExecutionResourceLedger extends ExecutionResourceLedger {
  private readonly persisted: Map<string, ExecutionResourceCommitment>
  constructor(private readonly store: ExecutionPlatformState, capacity: ExecutionResourceVector,
    instanceLimits: ReadonlyMap<string, ExecutionResourceVector>, baselines: ReadonlyArray<ExecutionResourceBaseline>) {
    const instances = store.list('instance')
    if (instances.length !== instanceLimits.size || instances.some(item => !isDeepStrictEqual(item.limit, instanceLimits.get(item.instance_id)))) {
      throw new Error('Execution state instance inventory differs from trusted configuration')
    }
    const snapshot = { version: 2 as const, baselines: store.list('baseline'), commitments: store.list('commitment') }
    const persisted = new Map(snapshot.commitments.map(item => [item.commitment_id, item]))
    super(capacity, instanceLimits, snapshot, baselines, (before, after) => {
      const id = (before || after)!.commitment_id
      const original = persisted.get(id) ?? null
      if (before ? !original : original !== null) throw new Error('Execution state commitment identity changed')
      store.commit([{ kind: 'commitment', key: id, before: original, after }])
      if (after) persisted.set(id, structuredClone(after))
      else persisted.delete(id)
      return true
    })
    this.persisted = persisted
  }

  get persistenceBlocked(): boolean { return this.store.persistenceBlocked }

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
