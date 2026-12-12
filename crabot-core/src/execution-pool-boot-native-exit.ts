import { createHash } from 'node:crypto'
import { copyExecutionPoolBootSource } from './execution-pool-boot-source.js'
import { readExecutionBootHostAbsence } from './execution-boot-host-absence.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionPoolBootSlotSource, ExecutionPoolBootNativeExit } from './execution-pool-boot-types.js'

interface Input extends Pick<Parameters<typeof readExecutionBootHostAbsence>[0], 'binding' | 'native' | 'assertCurrent'> {
  source: ExecutionPoolBootSlotSource
  node: string
  helper: Parameters<typeof copyExecutionPoolBootSource>[2]
}

/** Pool ownership is checked here; the shared observer only reads exact host effects. */
export async function readExecutionPoolBootNativeExit(input: Input): Promise<ExecutionPoolBootNativeExit> {
  input.assertCurrent()
  const source = copyExecutionPoolBootSource(input.source,input.node,input.helper), slot = source.slot,
    name = 'crabot-execution-' + (slot.baseline.kind === 'control' ? 'cslot' : 'wslot') + slot.baseline.slot_id + '.slice'
  if (slot.parent.parent !== name || slot.parent.cgroup_path !== '/crabot.slice/crabot-execution.slice/' + name) throw new ExecutionControlError('OUTCOME_UNKNOWN')
  const groups = [{unit:name,cgroup_path:slot.parent.cgroup_path}], runtime = new Set<string>()
  if (source.core?.launch) groups.push({unit:source.core.launch.unit,cgroup_path:slot.parent.cgroup_path+'/'+source.core.launch.unit})
  if (source.domain) runtime.add('/run/crabot-execution-domains/'+source.domain.domain_id)
  const dispatch = source.control_dispatch ?? source.work_dispatch
  if (dispatch) {
    groups.push({unit:dispatch.request.helper.unit,cgroup_path:dispatch.request.helper.cgroup_path})
    if ('pool_lease' in dispatch.request) runtime.add('/run/crabot-execution-domains/'+dispatch.request.slot.lease!.domain_id)
  }
  const facts = await readExecutionBootHostAbsence({source_boot_id:slot.identity.boot_id,binding:input.binding,groups,runtime:[...runtime],
    controller:source.core?.birth?.controller ?? null,native:input.native,assertCurrent:input.assertCurrent})
  input.assertCurrent()
  return {source_sha256:createHash('sha256').update(JSON.stringify(source)).digest('hex'),...facts}
}
