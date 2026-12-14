import { isDeepStrictEqual } from 'node:util'
import type { ExecutionControlLockNative } from './execution-control-listener.js'
import type { ExecutionSettingCheck } from './execution-control-dispatch.js'
import { LinuxUserInstallationStore } from './linux-user-installation-store.js'
import { acquireLinuxUserSandboxOwner } from './linux-user-sandbox-owner.js'
import { readLinuxUserInstallationIdentity } from './linux-user-installation-identity.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { LinuxUserCorePolicy } from './execution-managed-core-types.js'
import { copyLinuxUserCorePolicy } from './execution-managed-core-record.js'
import type { UserSandboxChange, VerifiedUserSandboxSetting } from 'crabot-shared/dist/user-sandbox-setting.js'
import type { LinuxUserInstallationRegistry } from './linux-user-installation-registry.js'
import { linuxUserRegistrationBinding } from './linux-user-installation-record.js'
import { LinuxUserSandboxSettingAuthority, readLinuxUserStartupPolicy } from './user-sandbox-setting-authority.js'

type InstallationSource = Pick<LinuxUserInstallationRegistry, 'readInstallation'>
type SettingOwner = ReturnType<typeof acquireLinuxUserSandboxOwner>
interface OwnerSession {
  verify(): Promise<void>
  release(): Promise<void>
}
type AuthenticateOwner = (change: Readonly<UserSandboxChange>, signal: AbortSignal, current: () => void) => Promise<OwnerSession>

// The original Admin re-reads status between confirm and save. Only that runtime can share the live read lock.
const confirming = new Map<number, { registry: InstallationSource; running: LinuxUserCorePolicy; owner: SettingOwner }>()

function settingBinding(uid: number, original: ReturnType<InstallationSource['readInstallation']>) {
  if (original.account.uid !== uid) throw new ExecutionControlError('NOT_READY')
  return { installation_id: original.installation_id, machine_id: original.machine_id, owner_uid: uid, data_dir: original.data_dir }
}

function checkRevision(running: LinuxUserCorePolicy, revision: number, policy: LinuxUserCorePolicy['policy']) {
  if (revision < running.settings_revision || revision === running.settings_revision && policy !== running.policy) {
    throw new ExecutionControlError('NOT_READY')
  }
}

function readPreference(uid: number, native: ExecutionControlLockNative, registry: InstallationSource, held?: SettingOwner) {
  const owner = held ?? acquireLinuxUserSandboxOwner(uid, native)
  try {
    const original = registry.readInstallation(uid)
    const preference = readLinuxUserStartupPolicy(owner.directory, settingBinding(uid, original), owner.assertOwner)
    owner.assertOwner()
    if (!isDeepStrictEqual(registry.readInstallation(uid), original)) throw new ExecutionControlError('NOT_READY')
    return { installation_id: original.installation_id, current: { registration_binding: linuxUserRegistrationBinding(original), ...preference } }
  } finally { if (!held) owner.release() }
}

/** Only a new Core adopts the durable preference as its running policy. */
export function captureLinuxUserCorePolicy(uid: number, native: ExecutionControlLockNative, registry: InstallationSource): LinuxUserCorePolicy {
  return readPreference(uid, native, registry).current
}

export function readLinuxUserCoreSetting(uid: number, running: LinuxUserCorePolicy, native: ExecutionControlLockNative,
  registry: InstallationSource): VerifiedUserSandboxSetting {
  const active = confirming.get(uid)
  const held = active?.registry === registry && isDeepStrictEqual(active.running, running) ? active.owner : undefined
  const { installation_id, current } = readPreference(uid, native, registry, held)
  const original = copyLinuxUserCorePolicy(running, current.registration_binding)
  checkRevision(original, current.settings_revision, current.policy)
  return { installation_id, owner: String(uid), desired_policy: current.policy, running_policy: original.policy,
    settings_revision: current.settings_revision }
}

/** Holds the original write lock through authentication, Admin acknowledgement and durable readback. */
export async function saveLinuxUserCoreSetting(uid: number, running: LinuxUserCorePolicy, change: Readonly<UserSandboxChange>,
  check: ExecutionSettingCheck, assertCurrent: () => void, native: ExecutionControlLockNative,
  registry: InstallationSource, authenticate?: AuthenticateOwner): Promise<VerifiedUserSandboxSetting> {
  const owner = acquireLinuxUserSandboxOwner(uid, native)
  let session: OwnerSession | undefined
  let saved = false
  try {
    assertCurrent()
    const original = registry.readInstallation(uid), binding = settingBinding(uid, original)
    const policy = copyLinuxUserCorePolicy(running, linuxUserRegistrationBinding(original))
    if (change.owner !== String(uid) || change.installation_id !== binding.installation_id) {
      throw new ExecutionControlError('UNAUTHORIZED')
    }
    const current = () => {
      owner.assertOwner()
      assertCurrent()
      if (!isDeepStrictEqual(original, registry.readInstallation(uid))) throw new ExecutionControlError('NOT_READY')
    }
    const authority = new LinuxUserSandboxSettingAuthority(owner.directory, binding, policy.policy, {
      assertOwner: owner.assertOwner,
      async authenticateOwner(input, signal) {
        if (!authenticate) throw new ExecutionControlError('UNAUTHORIZED')
        session = await authenticate(input, signal, current)
        if (!session) throw new ExecutionControlError('NOT_READY')
      },
      async requireCurrent() {
        current()
        await check.verify()
        current()
        if (session) {
          await session.verify()
          current()
        }
      },
    })
    const before = await authority.read()
    checkRevision(policy, before.settings_revision, before.desired_policy)
    let confirmation
    if (change.desired_policy === 'disabled') {
      if (!authenticate || !check.confirm) throw new ExecutionControlError('UNAUTHORIZED')
      confirmation = await authority.confirmDisable(change, check.signal)
      confirming.set(uid, { registry, running: policy, owner })
      await check.confirm(confirmation)
      current()
    }
    const result = await authority.save(change, confirmation, check.signal)
    saved = true
    assertCurrent()
    if (!isDeepStrictEqual(result, await authority.read())) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    return result
  } catch (error) {
    const code = (error as { code?: string })?.code
    if (saved || code === 'OUTCOME_UNKNOWN') throw new ExecutionControlError('OUTCOME_UNKNOWN')
    if (error instanceof ExecutionControlError) throw error
    throw new ExecutionControlError(code === 'FORBIDDEN' ? 'UNAUTHORIZED' : 'NOT_READY')
  } finally {
    confirming.delete(uid)
    await session?.release()
    owner.release()
  }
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
