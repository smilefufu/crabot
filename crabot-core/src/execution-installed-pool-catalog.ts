import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { recoverInstalledExecutionPoolAccounts } from './execution-installed-pool-accounts.js'
import { readPreparedExecutionSlotPools } from './execution-slot-pool-preparation.js'
import type { ExecutionSlotPoolPreparationJournal } from './execution-slot-pool-preparation.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'
import { readExecutionPoolBootInventory } from './execution-pool-boot-inventory.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { ExecutionPoolBootSlotJournal } from './execution-pool-boot-slot.js'
import type { LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'

interface Boot {
  context: ExecutionBootContext
  journal(slot: LinuxExecutionPlannedPoolSlot): ExecutionPoolBootSlotJournal
  node: string
  helper: Parameters<typeof readExecutionPoolBootInventory>[5]
  assertPrepared(): void
}

/** Installed SQL provenance only. Native runtime authorization remains with the original pool owner. */
export function recoverInstalledExecutionPoolCatalog(journal: ExecutionSlotPoolPreparationJournal, store: ExecutionPlatformState,
  accounts: Parameters<typeof recoverInstalledExecutionPoolAccounts>[1], profile: LinuxExecutionInstalledProfile,
  objects: LinuxExecutionObjectCapacityProfile, bootId: string, boot?: Boot) {
  const first = journal.confirmDurable()
  if (!first || first.phase !== 'prepared') throw new ExecutionControlError('NOT_READY')
  const bootInventory = (store: ExecutionPlatformState, slot: LinuxExecutionPlannedPoolSlot) => {
    boot!.assertPrepared()
    if (boot!.context.binding.boot_id !== bootId) throw new ExecutionControlError('NOT_READY')
    return readExecutionPoolBootInventory(journal,store,boot!.context,boot!.journal(slot),boot!.node,boot!.helper,boot!.assertPrepared)
  }
  if (boot && (store.list('pool_slot').length !== first.slots.length || store.list('pool_baseline').length !== first.slots.length
    || store.list('baseline').length || store.list('control_slot').length)) throw new ExecutionControlError('NOT_READY')
  const slots = boot ? first.slots.map(row=>bootInventory(store,row.slot).slot) : readPreparedExecutionSlotPools(journal, store)
  if (!controlUuid(bootId) || slots.some(slot => slot.identity.boot_id !== bootId)
    || slots.filter(slot => slot.baseline.kind === 'control').length !== objects.max_control_slots
    || slots.filter(slot => slot.baseline.kind === 'work').length !== objects.max_work_slots) throw new ExecutionControlError('NOT_READY')
  const poolBootSource = boot ? (store: ExecutionPlatformState, id: string) => {
    const row = first.slots.find(row=>row.slot.baseline.baseline_id === id)
    if (!row) throw new ExecutionControlError('NOT_READY')
    return bootInventory(store,row.slot).source()
  } : undefined
  return { ...recoverInstalledExecutionPoolAccounts(store, accounts, profile), baselines: [], controls: [], work_slots: [], poolBootSource,
    slot_pool: { slots, core_wait_ms: profile.core_wait_ms } }
}
