import { ExecutionDomainRegistry } from './execution-domain-registry.js'
import type { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'

/** Each original domain is a separate row; restored unknown projections never overwrite siblings. */
export class SqliteExecutionDomainRegistry extends ExecutionDomainRegistry {
  constructor(store: ExecutionPlatformState, ledger: ExecutionResourceLedger) {
    const domains = store.list('domain'), persisted = new Map(domains.map(record => [record.domain_id, record]))
    super(ledger, (_snapshot, changed) => {
      store.commit([{ kind: 'domain', key: changed.domain_id, before: persisted.get(changed.domain_id) ?? null, after: changed }])
      persisted.set(changed.domain_id, structuredClone(changed))
      return true
    }, { version: 1, domains })
  }
}
