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
  return { file, owner, registry, registration, running, change, verify, current, save,
    read: () => readLinuxUserCoreSetting(1000, running, native, registry),
    restart: () => captureLinuxUserCorePolicy(1000, native, registry) }
}

const test = it.skipIf(process.platform === 'win32')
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
