import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { recoverInstalledExecutionPoolAccounts } from './execution-installed-pool-accounts.js'
import { readPreparedExecutionSlotPools } from './execution-slot-pool-preparation.js'
import type { ExecutionSlotPoolPreparationJournal } from './execution-slot-pool-preparation.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'

/** Installed SQL provenance only. Native runtime authorization remains with the original pool owner. */
export function recoverInstalledExecutionPoolCatalog(journal: ExecutionSlotPoolPreparationJournal, store: ExecutionPlatformState,
  accounts: Parameters<typeof recoverInstalledExecutionPoolAccounts>[1], profile: LinuxExecutionInstalledProfile,
  objects: LinuxExecutionObjectCapacityProfile, bootId: string) {
  journal.confirmDurable()
  const slots = readPreparedExecutionSlotPools(journal, store)
  if (!controlUuid(bootId) || slots.some(slot => slot.identity.boot_id !== bootId)
    || slots.filter(slot => slot.baseline.kind === 'control').length !== objects.max_control_slots
    || slots.filter(slot => slot.baseline.kind === 'work').length !== objects.max_work_slots) throw new ExecutionControlError('NOT_READY')
  return { ...recoverInstalledExecutionPoolAccounts(store, accounts, profile), baselines: [], controls: [], work_slots: [],
    slot_pool: { slots, core_wait_ms: profile.core_wait_ms } }
}
