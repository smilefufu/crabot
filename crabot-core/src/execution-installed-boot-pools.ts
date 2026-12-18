import { ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionPoolBootRecovery, readExecutionPoolBootIssues } from './execution-pool-boot-recovery.js'
import { readInstalledExecutionPoolGeneration } from './execution-pool-generation.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'

type Input = ConstructorParameters<typeof ExecutionPoolBootRecovery>[1]
const state = '/var/lib/crabot-execution'
const open = (input: Input) => {
  input.assertOwner()
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw new ExecutionControlError('NOT_READY')
  return new ExecutionPoolBootRecovery(state,{...input,generation:readInstalledExecutionPoolGeneration(state,input.context.binding,input.assertOwner)})
}

/** Fixed system deployment only. It does not adopt permanent-instance preparation or resource settlement. */
export const installedBootPools = {
  kind:'pool' as const,
  restore: (input: Input) => open(input).restore(),
  verify: (input: Input) => open(input).verify(),
  verifyInterruptedSource: (input: Input, source: ExecutionBootContext) => open(input).verifyInterruptedSource({
    operation_id:source.operation_id,binding:source.binding,source_boot_id:source.source_boot_id,
  }),
  armAutostart: (input: Input, invocation: string) => open(input).armAutostart(invocation),
  openRepair: (input: Input) => open(input).openRepair(),
}

export const readInstalledExecutionPoolBootIssues = (boot: string) => readExecutionPoolBootIssues(state,boot)
