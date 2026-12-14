import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RuntimeRpcError } from 'crabot-shared'
import type { UserSandboxChange, UserSandboxSettingAuthority } from 'crabot-shared/dist/user-sandbox-setting.js'
import { LinuxUserSandboxSettingAuthority } from './user-sandbox-setting-authority.js'
import { UserSandboxSettingChannel } from './user-sandbox-setting-channel.js'

const paths: string[] = []
afterEach(() => { for (const directory of paths.splice(0)) fs.rmSync(directory, { recursive: true, force: true }) })

function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-setting-channel-')))
  paths.push(directory)
  const binding = { installation_id: randomUUID(), machine_id: 'a'.repeat(32), owner_uid: process.getuid!(), data_dir: directory }
  let live = true
  const life = new AbortController()
  const caller = { peer: {}, human: 'a'.repeat(64), runtimeId: 'original-admin',
    assertCurrent: () => { if (life.signal.aborted) throw Error('old peer') },
    verifyInstallation: async (_needsOwnerVerification: boolean) => {},
    verifyHuman: vi.fn(async (id?: string) => { if (id && !live) throw Error('browser request gone') }),
    onDisconnect: (abort: () => void) => {
      life.signal.addEventListener('abort', abort, { once: true })
      return () => life.signal.removeEventListener('abort', abort)
    },
  }
  const authenticate = vi.fn(async (_change: Readonly<UserSandboxChange>, _signal: AbortSignal) => {})
  let afterSave = () => {}
  const create = vi.fn((requireCurrent: (change: Readonly<UserSandboxChange>, signal: AbortSignal) => Promise<void>) => {
    const authority = new LinuxUserSandboxSettingAuthority(directory, binding, 'enabled', {
      assertOwner() {}, requireCurrent, authenticateOwner: authenticate,
    })
    const save: UserSandboxSettingAuthority['save'] = async (...params) => {
      const saved = await authority.save(...params)
      afterSave()
      return saved
    }
    return { read: () => authority.read(), confirmDisable: authority.confirmDisable.bind(authority), save }
  })
  const channel = new UserSandboxSettingChannel(create)
  const change = (policy: 'disabled' | 'enabled' = 'disabled', expected_revision = 0): UserSandboxChange => ({
    challenge_id: randomUUID(), expires_at: Date.now() + 5000, installation_id: binding.installation_id, owner: String(binding.owner_uid),
    admin_runtime_id: caller.runtimeId, human_session: caller.human, desired_policy: policy, expected_revision,
  })
  return { channel, create, caller, authenticate, change, life, closeHttp: () => { live = false },
    onSaved: (cb: () => void) => { afterSave = cb }, read: () => channel.call({ action: 'read' }, caller) }
}

describe.skipIf(process.platform === 'win32')('original human request to one installed settings writer', () => {
  it('carries one native receipt through confirmation and persistent readback; enabling needs no native prompt', async () => {
    const f = fixture(), change = f.change()
    expect(await f.read()).toMatchObject({ desired_policy: 'enabled', settings_revision: 0 })
    const confirmation = await f.channel.call({ action: 'confirm_disable', change }, f.caller)
    await expect(f.channel.call({ action: 'save', change, confirmation }, f.caller)).resolves.toMatchObject({
      desired_policy: 'disabled', settings_revision: 1, running_policy: 'enabled' })
    await expect(f.channel.call({ action: 'save', change, confirmation }, f.caller)).rejects.toHaveProperty('code', 'FORBIDDEN')
    await expect(f.channel.call({ action: 'save', change: f.change('enabled', 1) }, f.caller)).resolves.toMatchObject({
      desired_policy: 'enabled', settings_revision: 2 })
    expect(f.authenticate).toHaveBeenCalledTimes(1)
    expect(f.create).toHaveBeenCalledTimes(1)
    expect(f.caller.verifyHuman.mock.calls).toContainEqual([change.challenge_id])
  })

  it('cancellation acknowledges receipt while the original native prompt is still occupied', async () => {
    const f = fixture(), change = f.change()
    let finish!: () => void, originalSignal!: AbortSignal
    f.authenticate.mockImplementationOnce((_change, signal) => { originalSignal = signal; return new Promise(resolve => { finish = resolve }) })
    const pending = f.channel.call({ action: 'confirm_disable', change }, f.caller)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    for (const other of [{ ...f.caller, peer: {} }, { ...f.caller, human: 'b'.repeat(64) }, { ...f.caller, runtimeId: 'replacement' }]) {
      await expect(f.channel.call({ action: 'cancel', challenge_id: change.challenge_id }, other)).rejects.toHaveProperty('code', 'FORBIDDEN')
    }
    expect(originalSignal.aborted).toBe(false)
    await expect(f.channel.call({ action: 'cancel', challenge_id: change.challenge_id }, f.caller)).resolves.toEqual({ acknowledged: true })
    expect(originalSignal.aborted).toBe(true)
    await expect(f.channel.call({ action: 'confirm_disable', change: f.change() }, f.caller)).rejects.toHaveProperty('code', 'NOT_READY')
    finish()
    await expect(pending).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(await f.read()).toMatchObject({ desired_policy: 'enabled', settings_revision: 0 })
  })

  it('keeps private native messages and details out of the setting response', async () => {
    const f = fixture()
    f.authenticate.mockRejectedValueOnce(new RuntimeRpcError('FORBIDDEN', 'private native fixture', { receipt: 'private fixture' }))
    const error = await f.channel.call({ action: 'confirm_disable', change: f.change() }, f.caller).catch(e => e)
    expect(error).toBeInstanceOf(RuntimeRpcError)
    expect(error.code).toBe('FORBIDDEN')
    expect(error.message).not.toContain('private')
    expect(error.details).toBeUndefined()
    expect(await f.read()).toMatchObject({ desired_policy: 'enabled', settings_revision: 0 })
  })

  it('requires the original browser request at save even when its cancel message was lost', async () => {
    const f = fixture(), change = f.change()
    const confirmation = await f.channel.call({ action: 'confirm_disable', change }, f.caller)
    f.closeHttp()
    await expect(f.channel.call({ action: 'save', change, confirmation }, f.caller)).rejects.toThrow()
    expect(await f.read()).toMatchObject({ desired_policy: 'enabled', settings_revision: 0 })
  })

  it('reports an unknown save reply while retaining the revision that the writer had already committed', async () => {
    const f = fixture(), change = f.change()
    const confirmation = await f.channel.call({ action: 'confirm_disable', change }, f.caller)
    f.onSaved(f.closeHttp)
    await expect(f.channel.call({ action: 'save', change, confirmation }, f.caller)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(await f.read()).toMatchObject({ desired_policy: 'disabled', settings_revision: 1 })
    expect(f.authenticate).toHaveBeenCalledOnce()
  })

  it('expires or disconnects the original Admin while native confirmation is still pending', async () => {
    for (const expiry of [true, false]) {
      const f = fixture(), change = f.change()
      let release!: () => void, started!: () => void, signal!: AbortSignal
      const entered = new Promise<void>(resolve => { started = resolve })
      if (expiry) change.expires_at = Date.now() + 160
      f.authenticate.mockImplementationOnce((_change, nativeSignal) => {
        signal = nativeSignal; started()
        return new Promise(resolve => { release = resolve })
      })
      const pending = f.channel.call({ action: 'confirm_disable', change }, f.caller)
      await entered
      if (expiry) await vi.waitFor(() => expect(signal.aborted).toBe(true))
      else f.life.abort()
      expect(signal.aborted).toBe(true)
      release()
      await expect(pending).rejects.toThrow()
    }
  })
})
