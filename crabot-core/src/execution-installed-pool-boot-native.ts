import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { installedExecutionPoolSlice } from './execution-installed-pool-slice.js'
import { readExecutionPoolBootNativeExit } from './execution-pool-boot-native-exit.js'
import { assertExecutionPoolPreparationContext } from './execution-slot-pool-preparation.js'
import type { ExecutionSlotPoolPreparationJournal } from './execution-slot-pool-preparation.js'
import type { ExecutionPoolBootSlotJournal } from './execution-pool-boot-slot.js'
import type { ExecutionPoolBootSlotSource, ExecutionPoolBootSlotAttempt } from './execution-pool-boot-types.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'

const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
type ExitInput = Parameters<typeof readExecutionPoolBootNativeExit>[0]

/** Boot effects only: original prepared inventory plus this durable operation, never an employee request. */
export function installedExecutionPoolBootNative(preparation: Pick<ExecutionSlotPoolPreparationJournal,'read'>,
  journal: ExecutionPoolBootSlotJournal, objects: LinuxExecutionObjectCapacityProfile,
  node: string, helper: ExitInput['helper'], native: ExitInput['native'], assertOwner: ()=>void) {
  const original = (phase: ExecutionPoolBootSlotAttempt['phase'], operation_id?: string) => {
    assertOwner()
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return unknown()
    const record = journal.confirmDurable(), first = preparation.read(), target = journal.context.binding
    if (!record || record.current.phase !== phase || !isDeepStrictEqual(record.current.context,journal.context)
      || operation_id !== undefined && operation_id !== record.current.operation_id
      || !first || first.phase !== 'prepared' || createHash('sha256').update(JSON.stringify(first)).digest('hex') !== journal.initial) return unknown()
    assertExecutionPoolPreparationContext(preparation,first,target)
    const row = first.slots.find(row=>row.slot.baseline.baseline_id === journal.planned.baseline.baseline_id)
    if (!row || row.phase !== 'observed' || !row.identity || !isDeepStrictEqual(row.slot,journal.planned)
      || !record.previous && !isDeepStrictEqual(record.current.predecessor,{...row.slot,identity:row.identity})
      || objects.max_control_slots !== first.slots.filter(row=>row.slot.baseline.kind === 'control').length
      || objects.max_work_slots !== first.slots.filter(row=>row.slot.baseline.kind === 'work').length) return unknown()
    const maximum = journal.planned.baseline.kind === 'control' ? objects.control_max_descendants : objects.work_max_descendants
    const current = () => {
      assertOwner()
      if (!isDeepStrictEqual(journal.read(),record) || !isDeepStrictEqual(preparation.read(),first)) return unknown()
    }
    return {record,current,maximum}
  }
  const slice = (phase: 'proven'|'dispatching', operation_id?: string) => {
    const {record,current,maximum} = original(phase,operation_id)
    return installedExecutionPoolSlice(journal.planned,record.current.context.binding.boot_id,maximum,
      'Crabot pool boot '+record.current.operation_id+' '+journal.planned.baseline.baseline_id,current)
  }
  return {
    exit: async(source: ExecutionPoolBootSlotSource) => {
      const {record,current} = original('captured')
      if (!isDeepStrictEqual(source,record.current.source)) return unknown()
      return readExecutionPoolBootNativeExit({source,node,helper,native,binding:record.current.context.binding,assertCurrent:current})
    },
    assertFresh: async() => slice('proven').assertFresh(),
    create: async(operation_id: string) => slice('dispatching',operation_id).create(),
    observe: async(operation_id: string) => slice('dispatching',operation_id).observe(),
  }
}
