import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { acquire, identify, construct } = vi.hoisted(() => ({ acquire: vi.fn(), identify: vi.fn(), construct: vi.fn() }))
vi.mock('./linux-user-sandbox-owner.js', () => ({ acquireLinuxUserSandboxOwner: acquire }))
vi.mock('./linux-user-installation-identity.js', () => ({ readLinuxUserInstallationIdentity: identify }))
vi.mock('./linux-user-installation-store.js', () => ({ LinuxUserInstallationStore: class {
  readonly marker = 'original-store-fixture'
  constructor(...args: unknown[]) { construct(...args) }
} }))
const readSetting = vi.hoisted(() => vi.fn())
vi.mock('./user-sandbox-setting-authority.js', () => ({ readLinuxUserStartupPolicy: readSetting }))
import { captureLinuxUserCorePolicy, openLinuxUserInstallation, readLinuxUserCoreSetting } from './linux-user-installation.js'
import { linuxUserRegistrationBinding } from './linux-user-installation-record.js'

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { vi.restoreAllMocks() })

function fixture() {
  const native = { inspectProcess: vi.fn(), tryFileLock: vi.fn(), releaseFileLock: vi.fn() }
  const owner = { directory: '/var/lib/crabot-user-sandbox/1000', assertOwner: vi.fn(), release: vi.fn() }
  const identity = { machine_id: 'a'.repeat(32), account: { uid: 1000, gid: 1000, user: 'person', home: '/home/person' } }
  const qualify = vi.fn(() => true), order: string[] = []
  acquire.mockImplementation(() => { order.push('lease'); return owner })
  identify.mockImplementation(() => { order.push('identity'); return structuredClone(identity) })
  construct.mockImplementation(() => { order.push('store') })
  const open = () => openLinuxUserInstallation(1000, native, qualify)
  const host = () => construct.mock.calls[0][2] as { assertOwner(): void; verifyAccount(account: unknown): boolean; qualifyPrepared: typeof qualify }
  return { native, owner, identity, qualify, order, open, host }
}

it('binds current personal settings to the original installation without changing the running policy', () => {
  const f = fixture(), original = { ...f.identity, version: 1 as const, installation_id: '11111111-1111-4111-8111-111111111111',
    data_dir: '/home/person/.crabot/data', core_id: 'a'.repeat(64), source_scope: 'user' as const }
  const registry = { readInstallation: vi.fn(() => structuredClone(original)) }
  readSetting.mockReturnValue({ policy: 'enabled', settings_revision: 2 })
  const running = captureLinuxUserCorePolicy(1000, f.native, registry)
  const read = () => readLinuxUserCoreSetting(1000, running, f.native, registry)
  readSetting.mockReturnValue({ policy: 'disabled', settings_revision: 3 })
  expect(read()).toEqual({ installation_id: original.installation_id, owner: '1000', settings_revision: 3,
    desired_policy: 'disabled', running_policy: 'enabled' })
  for (const revision of [1, 2]) {
    readSetting.mockReturnValue({ policy: 'disabled', settings_revision: revision })
    expect(read).toThrow()
  }
  readSetting.mockReturnValue({ policy: 'disabled', settings_revision: 3 })
  original.installation_id = '22222222-2222-4222-8222-222222222222'
  expect(read).toThrow()
  expect(f.owner.release).toHaveBeenCalledTimes(5)
})

it.each(['valid', 'changed', 'wrong-user', 'invalid-setting', 'release-unknown'])('captures a %s personal setting only under the original lock', problem => {
  const f = fixture(), original = { ...f.identity, version: 1 as const, installation_id: '11111111-1111-4111-8111-111111111111',
    data_dir: '/home/person/.crabot/data', core_id: 'a'.repeat(64), source_scope: 'user' as const }
  const readInstallation = vi.fn(() => structuredClone(original))
  if (problem === 'changed') readInstallation.mockReturnValueOnce(original).mockReturnValueOnce({ ...original, data_dir: '/home/person/other' })
  if (problem === 'wrong-user') original.account.uid++
  readSetting.mockReturnValue({ policy: 'enabled', settings_revision: 0 })
  if (problem === 'invalid-setting') readSetting.mockImplementationOnce(() => { throw new Error('bad setting') })
  if (problem === 'release-unknown') f.owner.release.mockImplementationOnce(() => { throw new Error('uncertain') })
  const capture = () => captureLinuxUserCorePolicy(1000, f.native, { readInstallation })
  if (problem === 'valid') {
    expect(capture()).toEqual({ registration_binding: linuxUserRegistrationBinding(original), policy: 'enabled', settings_revision: 0 })
    expect(readInstallation).toHaveBeenCalledTimes(2)
    expect(readSetting).toHaveBeenCalledWith(f.owner.directory, { owner_uid: 1000, installation_id: original.installation_id,
      machine_id: original.machine_id, data_dir: original.data_dir }, f.owner.assertOwner)
    expect(acquire.mock.invocationCallOrder[0]).toBeLessThan(readSetting.mock.invocationCallOrder[0])
    expect(f.owner.release.mock.invocationCallOrder[0]).toBeGreaterThan(readInstallation.mock.invocationCallOrder[1])
  } else expect(capture).toThrow()
  if (problem === 'wrong-user') expect(readSetting).not.toHaveBeenCalled()
  expect(f.owner.release).toHaveBeenCalledOnce()
})

it('binds the store only after original Root ownership and actual identity, keeping release qualification independent', () => {
  const f = fixture(), result = f.open()
  expect(f.order).toEqual(['lease', 'identity', 'store'])
  expect(acquire).toHaveBeenCalledWith(1000, f.native); expect(identify).toHaveBeenCalledWith(1000)
  expect(construct).toHaveBeenCalledWith(f.owner.directory, f.identity, expect.any(Object))
  expect(f.host().assertOwner).toBe(f.owner.assertOwner); expect(f.host().qualifyPrepared).toBe(f.qualify)
  expect(result.owner).toBe(f.owner); expect(result.store).toHaveProperty('marker', 'original-store-fixture')
  expect(f.qualify).not.toHaveBeenCalled(); expect(f.owner.release).not.toHaveBeenCalled()
})

it.each(['machine', 'uid', 'gid', 'user', 'home'])('rechecks current %s facts instead of keeping a successful account snapshot', kind => {
  const f = fixture(); f.open()
  expect(f.host().verifyAccount(f.identity.account)).toBe(true)
  const original = structuredClone(f.identity.account)
  if (kind === 'machine') f.identity.machine_id = 'b'.repeat(32)
  if (kind === 'uid') f.identity.account.uid = 1001
  if (kind === 'gid') f.identity.account.gid = 1001
  if (kind === 'user') f.identity.account.user = 'another'
  if (kind === 'home') f.identity.account.home = '/home/another'
  expect(f.host().verifyAccount(original)).toBe(false)
  expect(identify).toHaveBeenLastCalledWith(1000)
})

it('does not let the account argument select another native UID', () => {
  const f = fixture(); f.open()
  expect(f.host().verifyAccount({ ...f.identity.account, uid: 1001 })).toBe(false)
  expect(identify).toHaveBeenLastCalledWith(1000)
})

it('refuses an unavailable current identity without silently allowing or releasing the original state owner', () => {
  const f = fixture(); f.open()
  identify.mockImplementationOnce(() => { throw new Error('current native account unavailable') })
  expect(f.host().verifyAccount(f.identity.account)).toBe(false)
  expect(f.owner.release).not.toHaveBeenCalled()
})

it('does not inspect identity or construct state when original ownership cannot be acquired', () => {
  const f = fixture()
  acquire.mockImplementationOnce(() => { throw new Error('original owner still holds the lease') })
  expect(f.open).toThrow('still holds'); expect(identify).not.toHaveBeenCalled(); expect(construct).not.toHaveBeenCalled()
  expect(f.owner.release).not.toHaveBeenCalled()
})

it.each(['identity', 'store'])('closes only the acquired original owner after a %s setup failure', stage => {
  const f = fixture()
  const fail = () => { throw new Error('original ' + stage + ' failed') }
  if (stage === 'identity') identify.mockImplementationOnce(fail)
  else construct.mockImplementationOnce(fail)
  expect(f.open).toThrow('original ' + stage + ' failed')
  expect(f.owner.release).toHaveBeenCalledTimes(1); expect(acquire).toHaveBeenCalledTimes(1)
  if (stage === 'identity') expect(construct).not.toHaveBeenCalled()
})

it('preserves unknown cleanup after a setup failure instead of retrying a replacement owner', () => {
  const f = fixture()
  construct.mockImplementationOnce(() => { throw new Error('original store failed') })
  f.owner.release.mockImplementationOnce(() => { throw Object.assign(new Error('original release unknown'), { code: 'OUTCOME_UNKNOWN' }) })
  expect(f.open).toThrow(expect.objectContaining({ code: 'OUTCOME_UNKNOWN' }))
  expect(acquire).toHaveBeenCalledTimes(1); expect(f.owner.release).toHaveBeenCalledTimes(1)
})
