import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { readExecutionPoolBootStockSource, executionPoolBootHeldIdentity as held } from './execution-pool-boot-source.js'
import { assertExecutionPoolPreparationContext } from './execution-slot-pool-preparation.js'
import type { ExecutionSlotPoolPreparationJournal } from './execution-slot-pool-preparation.js'
import type { ExecutionPoolBootSlotJournal } from './execution-pool-boot-slot.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { ExecutionPoolBootSlotSource, ExecutionPoolBootSlotRecord } from './execution-pool-boot-types.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'

const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
type Helper = Parameters<typeof readExecutionPoolBootStockSource>[4]

function sameOriginal(source: ExecutionPoolBootSlotSource, original: ExecutionPoolBootSlotSource): boolean {
  if (source.lease && !isDeepStrictEqual(held(source),held(original))) return false
  const work = source.work_slot?.lease
  if (!source.lease && work) {
    const prior = original.lease?.kind === 'work' ? original.lease : original.work_slot?.lease
    if (!prior || work.lease_id !== prior.lease_id || work.domain_id !== prior.domain_id || work.commitment_id !== prior.commitment_id
      || work.execution_id !== prior.execution_id || !isDeepStrictEqual(work.owner,prior.owner)) return false
  }
  for (const key of ['control_dispatch','work_dispatch'] as const) {
    if (source[key] && !isDeepStrictEqual(source[key],original[key])) return false
  }
  return true
}

/** Caller has qualified current stock and the private operation record; this only reads the real logical SQL graph. */
export function readExecutionPoolBootLogicalSource(store: ExecutionPlatformState, slot: LinuxExecutionResourcePoolSlot,
  record: ExecutionPoolBootSlotRecord | null, node: string, helper: Helper, current: ()=>void): ExecutionPoolBootSlotSource {
  current()
  const originals = [record?.retained?.source,record?.current.source,record?.previous?.source].filter((value):value is ExecutionPoolBootSlotSource=>!!value)
  for (const candidate of [slot,...originals.map(source=>source.slot)]) {
    let source: ExecutionPoolBootSlotSource
    try { source = readExecutionPoolBootStockSource(store,slot,candidate,node,helper) }
    catch { current();continue }
    if (!isDeepStrictEqual(candidate,slot) && !originals.some(original=>isDeepStrictEqual(original.slot,candidate) && sameOriginal(source,original))) continue
    if (record?.retained?.settlement_sha256 === null && !isDeepStrictEqual(held(source),held(record.retained.source))) return unknown()
    current();return source
  }
  return unknown()
}

/** Provenance of one physical stock position only; its logical source may still be from an older boot. */
export function readExecutionPoolBootInventory(preparation: Pick<ExecutionSlotPoolPreparationJournal,'read'>, store: ExecutionPlatformState,
  context: ExecutionBootContext, journal: ExecutionPoolBootSlotJournal, node: string, helper: Helper, assertOwner: ()=>void) {
  assertOwner();store.assertAvailable()
  const first = preparation.read(), record = journal.confirmDurable(), planned = journal.planned
  if (!first || first.phase !== 'prepared' || !record || record.current.phase !== 'applied'
    || !isDeepStrictEqual(record.current.context,context) || !isDeepStrictEqual(journal.context,context)
    || createHash('sha256').update(JSON.stringify(first)).digest('hex') !== journal.initial) return unknown()
  assertExecutionPoolPreparationContext(preparation,first,context.binding)
  const row = first.slots.find(row=>row.slot.baseline.baseline_id === planned.baseline.baseline_id)
  if (!row || row.phase !== 'observed' || !row.identity || !isDeepStrictEqual(row.slot,planned)
    || !record.previous && !isDeepStrictEqual(record.current.predecessor,{...row.slot,identity:row.identity})) return unknown()
  const slot = {...planned,identity:record.current.identity!}
  const current = () => {
    assertOwner();store.assertAvailable()
    if (!isDeepStrictEqual(preparation.read(),first) || !isDeepStrictEqual(journal.read(),record)
      || !isDeepStrictEqual(store.read('pool_slot',planned.baseline.baseline_id),slot)
      || !isDeepStrictEqual(store.read('pool_baseline',planned.baseline.baseline_id),planned.baseline)) return unknown()
  }
  current()
  return {slot:structuredClone(slot),source:()=>readExecutionPoolBootLogicalSource(store,slot,record,node,helper,current)}
}
