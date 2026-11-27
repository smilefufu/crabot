import { isDeepStrictEqual } from 'node:util'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionResourceBaseline, ExecutionResourceVector } from './execution-resource-types.js'

/** The Root owner supplies an already opened, never implicitly initialized, SQLite store. */
export class SqliteExecutionResourceLedger extends ExecutionResourceLedger {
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
  }

  get persistenceBlocked(): boolean { return this.store.persistenceBlocked }
}
