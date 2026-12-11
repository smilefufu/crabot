import { isDeepStrictEqual } from 'node:util'
import type { ExecutionControlLockNative } from './execution-control-listener.js'
import { LinuxUserInstallationStore } from './linux-user-installation-store.js'
import { acquireLinuxUserSandboxOwner } from './linux-user-sandbox-owner.js'
import { readLinuxUserInstallationIdentity } from './linux-user-installation-identity.js'

/** Fixed Root preparation composition. Release/data/work-exit qualification is owned by the original preparer. */
export function openLinuxUserInstallation(uid: number, native: ExecutionControlLockNative,
  qualifyPrepared: ConstructorParameters<typeof LinuxUserInstallationStore>[2]['qualifyPrepared']) {
  const owner = acquireLinuxUserSandboxOwner(uid, native)
  try {
    const identity = readLinuxUserInstallationIdentity(uid)
    const store = new LinuxUserInstallationStore(owner.directory, identity, {
      assertOwner: owner.assertOwner,
      verifyAccount(account) {
        try {
          const current = readLinuxUserInstallationIdentity(uid)
          return current.machine_id === identity.machine_id && isDeepStrictEqual(current.account, account)
        } catch { return false }
      },
      qualifyPrepared,
    })
    return { owner, store }
  } catch (error) {
    owner.release()
    throw error
  }
}
