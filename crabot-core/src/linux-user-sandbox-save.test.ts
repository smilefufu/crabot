import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { captureLinuxUserCorePolicy, readLinuxUserCoreSetting, saveLinuxUserCoreSetting } from './linux-user-installation.js'

const acquire = vi.hoisted(() => vi.fn())
vi.mock('./linux-user-sandbox-owner.js', () => ({ acquireLinuxUserSandboxOwner: acquire }))
const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-setting-owner-')))
  directories.push(directory)
  const registration = { version: 1 as const, installation_id: randomUUID(), source_scope: 'user' as const,
    machine_id: 'a'.repeat(32), data_dir: '/home/person/.crabot/data', core_id: 'b'.repeat(64),
    account: { uid: 1000, gid: 1000, user: 'person', home: '/home/person' } }
  const { installation_id, machine_id, data_dir } = registration
  const binding = { installation_id, machine_id, data_dir, owner_uid: 1000 }
  const file = path.join(directory, 'user-sandbox-setting.json')
  fs.writeFileSync(file, JSON.stringify({ version: 1, binding, desired_policy: 'disabled', settings_revision: 2,
    last_challenge_id: randomUUID() }), { mode: 0o600 })
  const owner = { directory, assertOwner: vi.fn(), release: vi.fn() }
  acquire.mockReturnValue(owner)
  const registry = { readInstallation: () => structuredClone(registration) }
  const native = { inspectProcess: vi.fn(), tryFileLock: vi.fn(), releaseFileLock: vi.fn() }
  const running = captureLinuxUserCorePolicy(1000, native, registry)
  const change = { installation_id, owner: '1000', admin_runtime_id: 'admin', human_session: '1'.repeat(64),
    expected_revision: 2, expires_at: Date.now() + 5000, challenge_id: randomUUID(), desired_policy: 'enabled' as const }
  const verify = vi.fn(async () => {}), current = vi.fn(() => {})
  const check = { signal: new AbortController().signal, verify }
  const save = () => saveLinuxUserCoreSetting(1000, running, change, check, current, native, registry)
  return { file, owner, registry, registration, running, change, verify, current, save, native,
    read: () => readLinuxUserCoreSetting(1000, running, native, registry),
    restart: () => captureLinuxUserCorePolicy(1000, native, registry) }
}

const test = it.skipIf(process.platform === 'win32')
test.each(['valid', 'native refusal', 'wrong login', 'expired', 'unconfirmed', 'cancel', 'lost seat', 'registration', 'new revision'])(
  'holds one UID lock through native confirmation and the matching disable (%s)', async cause => {
    const f = fixture()
    await f.save()
    const before = fs.readFileSync(f.file)
    const change = { ...f.change, desired_policy: 'disabled' as const, challenge_id: randomUUID(), expected_revision: 3 }
    const cancel = new AbortController(), verify = vi.fn(async () => {})
    const native = { verify: vi.fn(async () => {}), release: vi.fn(async () => {}) }
    const authenticate = vi.fn(async () => {
      if (cause === 'native refusal') throw Error('declined')
      if (cause === 'wrong login') verify.mockRejectedValueOnce(Error('logout'))
      return native
    })
    const confirm = vi.fn(async confirmation => {
      expect(confirmation.challenge_id).toBe(change.challenge_id)
      expect(f.read()).toMatchObject({ settings_revision: 3, desired_policy: 'enabled' })
      if (cause === 'lost seat') native.verify.mockRejectedValueOnce(Error('session changed'))
      if (cause === 'cancel') cancel.abort()
      if (cause === 'unconfirmed') throw Error('lost response')
      if (cause === 'registration') f.registration.installation_id = randomUUID()
      if (cause === 'expired') vi.spyOn(Date, 'now').mockReturnValue(change.expires_at)
      if (cause === 'new revision') fs.writeFileSync(f.file, JSON.stringify({ ...JSON.parse(before.toString()), settings_revision: 4 }))
    })
    const issued = { signal: cancel.signal, verify, confirm }
    acquire.mockClear()
    const result = saveLinuxUserCoreSetting(1000, f.running, change, issued, f.current, f.native, f.registry, authenticate)
    if (cause === 'valid') {
      await expect(result).resolves.toMatchObject({ settings_revision: 4, desired_policy: 'disabled', running_policy: 'disabled' })
      expect(JSON.parse(fs.readFileSync(f.file,'utf8')).last_challenge_id).toBe(change.challenge_id)
      expect(verify).toHaveBeenCalledTimes(3)
      expect(confirm).toHaveBeenCalledOnce()
      expect(native.verify).toHaveBeenCalled()
    } else {
      await expect(result).rejects.toThrow()
      if (cause !== 'new revision') expect(fs.readFileSync(f.file)).toEqual(before)
      else expect(JSON.parse(fs.readFileSync(f.file,'utf8')).desired_policy).toBe('enabled')
    }
    expect(acquire).toHaveBeenCalledOnce()
    expect(authenticate).toHaveBeenCalledOnce()
    if (cause !== 'native refusal') {
      expect(native.release).toHaveBeenCalledOnce()
      expect(native.release.mock.invocationCallOrder[0]).toBeLessThan(f.owner.release.mock.invocationCallOrder.at(-1)!)
    }
  })

test('restores only the durable preference, matching the original Admin challenge and keeping this runtime disabled', async () => {
  const f = fixture()
  const result = await f.save()
  expect(f.verify).toHaveBeenCalledTimes(1)
  expect(result).toEqual(f.read())
  expect(result).toMatchObject({ desired_policy: 'enabled', running_policy: 'disabled', settings_revision: 3 })
  expect(f.restart()).toMatchObject({ policy: 'enabled', settings_revision: 3 })
  const bytes = fs.readFileSync(f.file, 'utf8')
  expect(JSON.parse(bytes).last_challenge_id).toBe(f.change.challenge_id)
  expect(bytes).not.toContain(f.change.human_session)
  await expect(f.save()).rejects.toThrow()
  expect(fs.readFileSync(f.file, 'utf8')).toBe(bytes)
})

test.each(['login', 'changed registration', 'old runtime', 'expired', 'rollback', 'disable', 'wrong owner', 'old revision'])(
  'does not write on %s and releases the original lease', async cause => {
    const f = fixture(), before = fs.readFileSync(f.file)
    if (cause === 'wrong owner') f.change.owner = '1001'
    if (cause === 'disable') Object.assign(f.change, { desired_policy: 'disabled' })
    if (cause === 'rollback') f.running.settings_revision = 3
    if (cause === 'old revision') f.change.expected_revision = 1
    f.verify.mockImplementationOnce(async () => {
      if (cause === 'login') throw Error('invalid login')
      if (cause === 'changed registration') f.registration.installation_id = randomUUID()
      if (cause === 'old runtime') f.current.mockImplementation(() => { throw Error('lost owner') })
      if (cause === 'expired') vi.spyOn(Date, 'now').mockReturnValue(f.change.expires_at)
    })
    await expect(f.save()).rejects.toThrow()
    expect(fs.readFileSync(f.file)).toEqual(before)
    expect(f.owner.release).toHaveBeenCalledTimes(2)
    if (['disable', 'wrong owner', 'old revision', 'rollback'].includes(cause)) expect(f.verify).not.toHaveBeenCalled()
  },
)
