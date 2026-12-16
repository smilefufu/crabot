import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'
import { WindowsSandboxSettings, type WindowsSettingLease } from './windows-user-sandbox-setting.js'
import type { UserSandboxChange } from 'crabot-shared/dist/user-sandbox-setting.js'

const folders: string[] = []
const open: WindowsSandboxSettings[] = []
afterEach(() => {
  for (const store of open.splice(0)) store.close()
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true })
})

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-setting-'))
  folders.push(dir)
  const file = path.join(dir, 'settings.sqlite')
  fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' })
  const binding = { installation_id: randomUUID(), machine_id: randomUUID(), owner: 'S-1-5-21-10000-20000-30000-1001',
    data_id: '1:' + 'a'.repeat(32), file_id: '1:' + 'b'.repeat(32) }
  const original = vi.fn(() => {})
  let logon = '1:0000000000000042'
  const hello = vi.fn(async (_challenge: Readonly<UserSandboxChange>, _signal: AbortSignal, _logon: string) => {})
  const human = vi.fn(async (_challenge: Readonly<UserSandboxChange>, _signal: AbortSignal) => {})
  const read = (fresh = true, changes = {}, checked = original) => {
    const lease: WindowsSettingLease = { binding: { ...binding, ...changes }, file, fresh,
      assertCurrent: checked, close() {} }
    const store = new WindowsSandboxSettings(lease)
    open.push(store)
    return store
  }
  const auth = (store: WindowsSandboxSettings, running: 'enabled' | 'disabled' = 'enabled') =>
    store.authority(running, { requireCurrent: human, logon: () => logon, authenticate: hello })
  const change = (desired: 'enabled' | 'disabled', expected_revision: number): UserSandboxChange => ({
    challenge_id: randomUUID(), expires_at: Date.now() + 30_000, installation_id: binding.installation_id,
    owner: binding.owner, human_session: 'a'.repeat(64), admin_runtime_id: 'original-admin', desired_policy: desired, expected_revision,
  })
  return { dir, file, binding, read, auth, change, hello, human, original, switchLogon() { logon = '1:0000000000000043' } }
}

it('commits the original SID, choice and consumed challenge together and reopens with the selected startup policy', async () => {
  const f = fixture(), db = f.read(), rpc = f.auth(db), signal = new AbortController().signal
  expect(await rpc.read()).toMatchObject({ installation_id: f.binding.installation_id, owner: f.binding.owner,
    desired_policy: 'enabled', settings_revision: 0, running_policy: 'enabled' })
  const change = f.change('disabled', 0), receipt = await rpc.confirmDisable(change, signal)
  await expect(rpc.save(change, { ...receipt, receipt: randomUUID() }, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(await rpc.save(change, receipt, signal)).toMatchObject({ desired_policy: 'disabled', running_policy: 'enabled', settings_revision: 1 })
  await expect(rpc.save(change, receipt, signal)).rejects.toThrow()
  db.close()
  const raw = new Database(f.file, { readonly: true })
  expect(raw.prepare('SELECT owner,desired_policy,settings_revision,last_challenge_id FROM preference').get())
    .toEqual({ owner: f.binding.owner, desired_policy: 'disabled', settings_revision: 1, last_challenge_id: change.challenge_id })
  raw.close()
  const reopened = f.read(false)
  expect(reopened.startupPolicy()).toBe('disabled')
  const second = f.auth(reopened, 'disabled')
  expect(await second.save(f.change('enabled', 1), undefined, signal)).toMatchObject({ desired_policy: 'enabled', running_policy: 'disabled', settings_revision: 2 })
  expect(f.hello).toHaveBeenCalledTimes(1)
})

it.each(['installation_id', 'machine_id', 'owner', 'data_id', 'file_id'] as const)('rejects a saved record with the wrong %s', async field => {
  const f = fixture(), store = f.read(), rpc = f.auth(store), signal = new AbortController().signal
  const change = f.change('disabled', 0)
  await rpc.save(change, await rpc.confirmDisable(change, signal), signal)
  store.close()
  const other = field === 'owner' ? 'S-1-5-21-10000-20000-30000-1002' : field === 'data_id' || field === 'file_id'
    ? '2:' + 'c'.repeat(32) : randomUUID()
  expect(() => f.read(false, { [field]: other })).toThrow()
})

it('does not treat an old empty database, a copied database or a corrupt schema as a first installation', () => {
  const f = fixture()
  expect(() => f.read(false)).toThrow()
  f.read().close()
  expect(() => f.read(true)).toThrow()
  const raw = new Database(f.file)
  raw.exec('CREATE TABLE unexpected (name TEXT)')
  raw.close()
  expect(() => f.read(false)).toThrow()
})

it('retains the original exclusive writer until close and blocks new writes after a committed result could not be read back', async () => {
  const f = fixture(), db = f.read(), rpc = f.auth(db), signal = new AbortController().signal
  expect(() => f.read(false)).toThrow()
  const change = f.change('disabled', 0), receipt = await rpc.confirmDisable(change, signal)
  f.human.mockImplementationOnce(async () => {
    f.original.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('lost readback') })
  })
  await expect(rpc.save(change, receipt, signal)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  await expect(rpc.save(f.change('enabled', 1), undefined, signal)).rejects.toMatchObject({ code: 'NOT_READY' })
  db.close()
  const restarted = f.read(false)
  expect((await f.auth(restarted, 'disabled').read())).toMatchObject({ desired_policy: 'disabled', settings_revision: 1 })
})

it('holds one confirmation until the original helper has really returned even after the human cancels', async () => {
  const f = fixture(), store = f.read(), rpc = f.auth(store)
  const controller = new AbortController(), change = f.change('disabled', 0)
  let release!: () => void
  const started = new Promise<void>(ready => f.hello.mockImplementationOnce(async () => {
    ready()
    await new Promise<void>(done => { release = done })
  }))
  const first = rpc.confirmDisable(change, controller.signal)
  await started
  controller.abort()
  await expect(rpc.confirmDisable(f.change('disabled', 0), new AbortController().signal)).rejects.toMatchObject({ code: 'NOT_READY' })
  release()
  await expect(first).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect((await rpc.read()).settings_revision).toBe(0)
  const next = f.change('disabled', 0), signal = new AbortController().signal
  const confirmation = await rpc.confirmDisable(next, signal)
  f.switchLogon()
  await expect(rpc.save(next, confirmation, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect((await rpc.read()).desired_policy).toBe('enabled')
})

it('requires the same original browser and challenge at the write and exposes an already committed result after lost acknowledgement', async () => {
  const f = fixture(), db = f.read(), rpc = f.auth(db), signal = new AbortController().signal, change = f.change('disabled', 0)
  const confirmation = await rpc.confirmDisable(change, signal)
  await expect(rpc.save({ ...change, human_session: 'b'.repeat(64) }, confirmation, signal)).rejects.toThrow()
  f.human.mockRejectedValueOnce(new Error('revoked'))
  await expect(rpc.save(change, confirmation, signal)).rejects.toThrow()
  expect((await rpc.read()).settings_revision).toBe(0)
  await rpc.save(change, confirmation, signal)
  db.close()
  const recovered = f.read(false)
  expect(recovered.startupPolicy()).toBe('disabled')
  await expect(f.auth(recovered, 'disabled').save(change, confirmation, signal)).rejects.toThrow()
  expect((await f.auth(recovered, 'disabled').read()).settings_revision).toBe(1)
})
