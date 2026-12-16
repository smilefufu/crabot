import fs from 'node:fs'
import path from 'node:path'
import { macCorePaths, originalMacCore } from './macos-managed-core.js'
import type { ExecutionControlReasonCode } from 'crabot-shared/dist/execution-protection-status.js'
import { MacUserVmPhysicalOwner, macVmFacility, macVmRegistration, type MacUserVmSelectedInstallation } from './macos-user-vm-physical-owner.js'

function present(file: string): boolean {
  try { fs.lstatSync(file); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
const missingRegistration = Symbol('missing original VM registration')

/** Called by the managed Core only after its parent has published its original OS birth. */
export async function selectedMacUserVmCore(coreRoot: string, dataDir: string): Promise<MacUserVmSelectedInstallation | undefined> {
  const paths = macCorePaths(coreRoot, dataDir)
  if (!paths) return undefined
  const { registrationDir } = paths
  const registration = path.join(registrationDir, macVmRegistration)
  if (!present(registration)) {
    if ([macVmFacility, '.macos-user-vm-preparing', 'macos-vm-initialization.json', 'macos-vm-initialization.json.tmp'].some(name => present(path.join(dataDir, name)))
      || present(path.join(registrationDir, 'macos-vm-installation.pending'))) throw missingRegistration
    return undefined
  }
  return originalMacCore(paths)
}

interface MacCoreVmRecovery { reason?: ExecutionControlReasonCode; owner?: MacUserVmPhysicalOwner }

export function retainMacUserVmOwner(selected: MacUserVmSelectedInstallation): MacCoreVmRecovery {
  const physical = new MacUserVmPhysicalOwner(selected)
  try {
    const reason = physical.recoverStatusReason()
    if (!reason) return { owner: physical }
    physical.close()
    return { reason }
  } catch (error) { physical.close(); throw error }
}

export async function retainMacUserVmForCore(coreRoot: string, dataDir: string): Promise<MacCoreVmRecovery> {
  try {
    const selected = await selectedMacUserVmCore(coreRoot, dataDir)
    return selected ? retainMacUserVmOwner(selected) : {}
  } catch (error) { return { reason: error === missingRegistration ? 'STORAGE_UNAVAILABLE' : 'CONTROL_UNVERIFIED' } }
}

/** One-shot diagnostics must never keep the installation writer. */
export async function recoverMacUserVmForCore(coreRoot: string, dataDir: string): Promise<ExecutionControlReasonCode | undefined> {
  const { owner, reason } = await retainMacUserVmForCore(coreRoot, dataDir)
  owner?.close()
  return reason
}
