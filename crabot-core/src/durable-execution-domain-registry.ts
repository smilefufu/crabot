import { ExecutionDomainRegistry } from './execution-domain-registry.js'
import type { ExecutionDomainSnapshot } from './execution-domain-types.js'
import type { ExecutionResourceLedger } from './execution-resource-ledger.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'

const FILE='execution-domains.json'

/** The platform singleton owns both stores. Cross-file failures retain commitments. */
export class DurableExecutionDomainRegistry extends ExecutionDomainRegistry {
  constructor(directory: string, ledger: ExecutionResourceLedger, maxBytes: number) {
    const journal=new PrivateExecutionJournal<ExecutionDomainSnapshot>(directory,FILE,maxBytes)
    super(ledger,snapshot=>{journal.write(snapshot);return true},journal.initial)
  }

  static initialize(directory: string): void {
    PrivateExecutionJournal.initialize(directory,FILE,{version:1,domains:[]})
  }
}
