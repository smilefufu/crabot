import { isDeepStrictEqual } from 'node:util'
import type { ExecutionControlLockNative } from './execution-control-listener.js'
import { LinuxUserInstallationStore } from './linux-user-installation-store.js'
import { acquireLinuxUserSandboxOwner } from './linux-user-sandbox-owner.js'
import { readLinuxUserInstallationIdentity } from './linux-user-installation-identity.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { LinuxUserCorePolicy } from './execution-managed-core-types.js'
import type { LinuxUserInstallationRegistry } from './linux-user-installation-registry.js'
import { linuxUserRegistrationBinding } from './linux-user-installation-record.js'
import { readLinuxUserStartupPolicy } from './user-sandbox-setting-authority.js'

/** Take one snapshot of the installed owner's durable preference for a new Core. */
export function captureLinuxUserCorePolicy(uid: number, native: ExecutionControlLockNative,
  registry: Pick<LinuxUserInstallationRegistry, 'readInstallation'>): LinuxUserCorePolicy {
  const owner = acquireLinuxUserSandboxOwner(uid, native)
  try {
    const original = registry.readInstallation(uid)
    if (original.account.uid !== uid) throw new ExecutionControlError('NOT_READY')
    const preference = readLinuxUserStartupPolicy(owner.directory, { installation_id: original.installation_id,
      machine_id: original.machine_id, owner_uid: uid, data_dir: original.data_dir }, owner.assertOwner)
    owner.assertOwner()
    if (!isDeepStrictEqual(registry.readInstallation(uid), original)) throw new ExecutionControlError('NOT_READY')
    return { registration_binding: linuxUserRegistrationBinding(original), ...preference }
  } finally { owner.release() }
}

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
