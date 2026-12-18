import { ExecutionDomainRegistry, referencesDomainWork } from './execution-domain-registry.js'
import { isDeepStrictEqual } from 'node:util'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { executionPriorBootSettlementChanges } from './execution-prior-boot-settlement-state.js'
import type { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionInstancePriorBootSettlement } from './execution-platform-state-types.js'
import type { readExecutionPriorBootSource } from './execution-prior-boot-source.js'
import { executionPoolPriorBootSettlementChanges } from './execution-pool-prior-boot-settlement-state.js'
import type { ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'
import type { ExecutionPoolInstancePriorBootSettlement } from './execution-platform-state-types.js'

/** Each original domain is a separate row; restored unknown projections never overwrite siblings. */
export class SqliteExecutionDomainRegistry extends ExecutionDomainRegistry {
  private readonly persisted: Map<string, ExecutionDomainRecord>
  constructor(private readonly store: ExecutionPlatformState, private readonly rootLedger: ExecutionResourceLedger) {
    const domains = store.list('domain'), persisted = new Map(domains.map(record => [record.domain_id, record]))
    super(rootLedger, (_snapshot, changed) => {
      const original = persisted.get(changed.domain_id) ?? null
      const lease = rootLedger.snapshot().leases.find(value => value.kind === 'work' && value.commitment_id === changed.commitment_id)
      if (!original && lease?.kind === 'work') {
        store.assertAvailable()
        if (lease.domain_id !== changed.domain_id || changed.state !== 'preparing' || changed.sandbox_id !== null || changed.stop_requested
          || !isDeepStrictEqual(lease.owner, changed.owner) || lease.execution_id !== changed.execution_id
          || !isDeepStrictEqual(store.read('domain', changed.domain_id), changed)) throw new Error('Original atomic work domain is not confirmed')
      } else store.commit([{ kind: 'domain', key: changed.domain_id, before: original, after: changed }])
      persisted.set(changed.domain_id, structuredClone(changed))
      return true
    }, { version: 1, domains })
    this.persisted = persisted
  }

  /** Called only by the qualified GC intent owner after its unique files are settled; never an exit proof or IPC handler. */
  consumeStoppedDomain(original: ExecutionDomainRecord): void {
    this.store.assertAvailable()
    if (!original || original.state !== 'stopped' || this.persistenceBlocked || this.rootLedger.persistenceBlocked) {
      throw new Error('Original stopped domain is not consumable')
    }
    const actual = this.store.read('domain', original.domain_id), remembered = this.persisted.get(original.domain_id), memory = this.rootLedger.snapshot()
    if (memory.commitments.some(row => referencesDomainWork(original, row))
      || memory.leases.some(row => row.kind === 'work' && referencesDomainWork(original, row))
      || this.store.list('commitment').some(row => referencesDomainWork(original, row))
      || this.store.list('pool_lease').some(row => row.kind === 'work' && referencesDomainWork(original, row))
      || this.store.list('work_slot').some(row => row.lease !== null && referencesDomainWork(original, row.lease))) {
      throw new Error('Original stopped domain still holds work metadata')
    }
    if (actual === null) {
      if (remembered || this.snapshot().domains.some(row => row.domain_id === original.domain_id)) {
        throw new Error('Original stopped domain deletion is not confirmed in this projection')
      }
      // The durable GC intent, checked by the caller, is still required to interpret this absence.
      return
    }
    if (!isDeepStrictEqual(actual, original) || !isDeepStrictEqual(remembered, original)) {
      throw new Error('Original stopped domain row changed')
    }
    this.consumeStoppedRecord(original, () => {
      this.store.commit([{ kind: 'domain', key: original.domain_id, before: original, after: null }])
      this.persisted.delete(original.domain_id)
      return true
    })
  }

  stagePriorBootSettlement(source: ReturnType<typeof readExecutionPriorBootSource>, proof: ExecutionInstancePriorBootSettlement): () => void {
    const original = structuredClone(source), changes = executionPriorBootSettlementChanges(original, proof)
    if (!(this.rootLedger instanceof SqliteExecutionResourceLedger)) throw new Error('Settlement requires the original SQLite ledger')
    const sameOriginal = () => original.domains.every(row => isDeepStrictEqual(this.persisted.get(row.domain_id), row))
    this.store.assertAvailable()
    if (changes.some(row => !isDeepStrictEqual(this.store.read(row.kind, row.key), row.after))) this.store.validateChanges(changes)
    if (!sameOriginal()) throw new Error('Original settlement domains changed')
    const publish = this.stageDomainSettlement(original.domains, this.rootLedger.stagePriorBootSettlement(original.commitments))
    return () => {
      this.store.assertAvailable()
      if (!sameOriginal() || changes.some(row => !isDeepStrictEqual(this.store.read(row.kind, row.key), row.after))) throw new Error('Settlement transaction is not durably confirmed')
      publish()
      for (const row of original.domains) this.persisted.set(row.domain_id, { ...row, state: 'stopped', stop_requested: true })
    }
  }

  stagePoolPriorBootSettlement(source: ExecutionPoolInstancePriorBootSource, proof: ExecutionPoolInstancePriorBootSettlement): () => void {
    const original = structuredClone(source), changes = executionPoolPriorBootSettlementChanges(original, proof)
    if (!(this.rootLedger instanceof SqliteExecutionResourceLedger)) throw new Error('Pool settlement requires the original SQLite ledger')
    const domains = original.slots.flatMap(row => row.source.domain ? [row.source.domain] : [])
    const leases = original.slots.flatMap(row => row.source.lease ? [row.source.lease] : [])
    const commitments = original.slots.flatMap(row => row.source.commitment ? [row.source.commitment] : [])
    const sameOriginal = () => domains.every(row => isDeepStrictEqual(this.persisted.get(row.domain_id), row))
    this.store.assertAvailable()
    if (changes.some(row => !isDeepStrictEqual(this.store.read(row.kind, row.key), row.after))) this.store.validateChanges(changes)
    if (!sameOriginal()) throw new Error('Original pool settlement domains changed')
    const publish = this.stageDomainSettlement(domains, this.rootLedger.stagePoolPriorBootSettlement(leases, commitments))
    return () => {
      this.store.assertAvailable()
      if (!sameOriginal() || changes.some(row => !isDeepStrictEqual(this.store.read(row.kind, row.key), row.after))) throw new Error('Pool settlement transaction is not durably confirmed')
      publish()
      for (const row of domains) this.persisted.set(row.domain_id, { ...row, state: 'stopped', stop_requested: true })
    }
  }
}
