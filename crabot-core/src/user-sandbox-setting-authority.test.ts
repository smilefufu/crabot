import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxUserSandboxSettingAuthority, readLinuxUserStartupPolicy } from './user-sandbox-setting-authority.js'
import { UserSandboxSettingController } from '../../crabot-admin/src/user-sandbox-setting.js'

const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-user-setting-')))
  directories.push(directory)
  fs.chmodSync(directory, 0o700)
  const binding = { installation_id: randomUUID(), machine_id: 'a'.repeat(32), owner_uid: 1000, data_dir: '/home/person/.crabot/data' }
  const host = { assertOwner: vi.fn(() => {}), requireCurrent: vi.fn(async () => {}),
    authenticateOwner: vi.fn(async () => {}) }
  const reopen = (patch = {}, running: 'enabled' | 'disabled' = 'enabled') =>
    new LinuxUserSandboxSettingAuthority(directory, { ...binding, ...patch }, running, host)
  const authority = reopen()
  const change = (patch = {}) => ({ challenge_id: randomUUID(), expires_at: Date.now() + 60_000,
    installation_id: binding.installation_id, owner: '1000', admin_runtime_id: 'admin-runtime', human_session: 'human-login',
    desired_policy: 'disabled' as const, expected_revision: 0, ...patch })
  const life = new AbortController()
  const file = path.join(directory, 'user-sandbox-setting.json')
  return { directory, binding, host, reopen, authority, change, life, file }
}

describe.skipIf(process.platform === 'win32')('independent user sandbox settings transaction', () => {
  it('captures only durable settings for this installation, independently of a running Core', async () => {
    const f = fixture(), read = () => readLinuxUserStartupPolicy(f.directory, f.binding, f.host.assertOwner)
    expect(read()).toEqual({ policy: 'enabled', settings_revision: 0 })
    expect(fs.existsSync(f.file)).toBe(false)
    const change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    expect(read().policy).toBe('enabled')
    await f.authority.save(change, proof, f.life.signal)
    const original = read()
    expect(original).toEqual({ policy: 'disabled', settings_revision: 1 })
    expect(() => readLinuxUserStartupPolicy(f.directory, { ...f.binding, installation_id: randomUUID() }, f.host.assertOwner)).toThrow()
    await f.authority.save(f.change({ desired_policy: 'enabled', expected_revision: 1 }), undefined, f.life.signal)
    expect(read()).toEqual({ policy: 'enabled', settings_revision: 2 })
    expect(original.policy).toBe('disabled')
    fs.writeFileSync(f.file, '{')
    expect(read).toThrow()
  })

  it('never promotes an unpublished setting or removes a foreign temporary file on startup', () => {
    const f = fixture(), temp = f.file + '.tmp'
    const read = () => readLinuxUserStartupPolicy(f.directory, f.binding, f.host.assertOwner)
    fs.writeFileSync(temp, JSON.stringify({ version: 1, binding: f.binding, desired_policy: 'disabled',
      settings_revision: 1, last_challenge_id: randomUUID() }), { mode: 0o600 })
    expect(read()).toEqual({ policy: 'enabled', settings_revision: 0 })
    expect(fs.existsSync(temp)).toBe(false)
    fs.symlinkSync(f.directory, temp)
    expect(read).toThrow()
    expect(fs.lstatSync(temp).isSymbolicLink()).toBe(true)
  })

  it('defaults to enabled and persists one confirmed choice without changing the current running policy', async () => {
    const f = fixture()
    await expect(f.authority.read()).resolves.toEqual({ installation_id: f.binding.installation_id, owner: '1000',
      desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0 })
    expect(fs.existsSync(f.file)).toBe(false)
    const change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    await expect(f.authority.save(change, proof, f.life.signal)).resolves.toMatchObject({
      desired_policy: 'disabled', running_policy: 'enabled', settings_revision: 1,
    })
    expect(f.host.authenticateOwner).toHaveBeenCalledOnce()
    await expect(f.reopen({}, 'disabled').read()).resolves.toMatchObject({
      desired_policy: 'disabled', running_policy: 'disabled', settings_revision: 1,
    })
    const record = fs.readFileSync(f.file, 'utf8')
    expect(record).not.toContain(proof.receipt)
    expect(record).not.toContain('human-login')
    expect(record).toContain(change.challenge_id)
    expect(fs.statSync(f.file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(f.directory)).toEqual(['user-sandbox-setting.json'])
  })

  it('never accepts an Admin-supplied or previous-process receipt', async () => {
    const f = fixture(), change = f.change()
    await expect(f.authority.save(change, { challenge_id: change.challenge_id, receipt: 'browser-claim' }, f.life.signal))
      .rejects.toHaveProperty('code', 'FORBIDDEN')
    const proof = await f.authority.confirmDisable(change, f.life.signal)
    await expect(f.reopen().save(change, proof, f.life.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(fs.existsSync(f.file)).toBe(false)
  })

  it('requires new authentication after re-enabling and cannot replay the old proof with a new revision', async () => {
    const f = fixture(), original = f.change(), proof = await f.authority.confirmDisable(original, f.life.signal)
    await f.authority.save(original, proof, f.life.signal)
    await expect(f.authority.save(original, proof, f.life.signal)).rejects.toHaveProperty('code', 'NOT_READY')
    const enable = f.change({ desired_policy: 'enabled', expected_revision: 1 })
    await expect(f.authority.save(enable, undefined, f.life.signal)).resolves.toMatchObject({
      desired_policy: 'enabled', settings_revision: 2, running_policy: 'enabled',
    })
    const next = f.change({ expected_revision: 2 })
    await expect(f.authority.save(next, { ...proof, challenge_id: next.challenge_id }, f.life.signal))
      .rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.host.authenticateOwner).toHaveBeenCalledOnce()
    const fresh = await f.authority.confirmDisable(next, f.life.signal)
    await expect(f.authority.save(next, fresh, f.life.signal)).resolves.toHaveProperty('settings_revision', 3)
    expect(f.host.authenticateOwner).toHaveBeenCalledTimes(2)
  })

  it.each([
    { installation_id: randomUUID() }, { owner: '1001' }, { admin_runtime_id: 'replacement-admin' },
    { human_session: 'replacement-human' }, { challenge_id: randomUUID() }, { expires_at: Date.now() + 20_000 },
  ])('rejects a proof rebound to another scope: %j', async patch => {
    const f = fixture(), change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    await expect(f.authority.save({ ...change, ...patch }, proof, f.life.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(fs.existsSync(f.file)).toBe(false)
  })

  it.each(['cancelled', 'expired', 'session changed'])('rejects authentication after %s', async reason => {
    const f = fixture(), change = f.change()
    vi.useFakeTimers()
    f.host.authenticateOwner.mockImplementationOnce(async () => {
      if (reason === 'cancelled') f.life.abort()
      if (reason === 'expired') vi.setSystemTime(change.expires_at)
      if (reason === 'session changed') f.host.requireCurrent.mockRejectedValue(new Error('original native session gone'))
    })
    await expect(f.authority.confirmDisable(change, f.life.signal)).rejects.toThrow()
    expect(fs.existsSync(f.file)).toBe(false)
  })

  it('rechecks the original human and native session after waiting and before the atomic save', async () => {
    const f = fixture(), change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    f.host.requireCurrent.mockImplementationOnce(async () => { f.life.abort() })
    await expect(f.authority.save(change, proof, f.life.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(fs.existsSync(f.file)).toBe(false)
  })

  it('retains no usable proof when native authentication refuses, and does not need an execution backend', async () => {
    const f = fixture(), change = f.change()
    f.host.authenticateOwner.mockRejectedValueOnce(new Error('no current authentication agent'))
    await expect(f.authority.confirmDisable(change, f.life.signal)).rejects.toThrow('no current authentication agent')
    await expect(f.authority.save(change, undefined, f.life.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    await expect(f.authority.read()).resolves.toHaveProperty('desired_policy', 'enabled')
    expect(fs.existsSync(f.file)).toBe(false)
  })

  it('bounds pending native authentication and refuses a concurrent write', async () => {
    const f = fixture(), change = f.change()
    let finish!: () => void
    f.host.authenticateOwner.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    const pending = f.authority.confirmDisable(change, f.life.signal)
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    await expect(f.authority.confirmDisable(f.change(), f.life.signal)).rejects.toHaveProperty('code', 'NOT_READY')
    await expect(f.authority.save(change, undefined, f.life.signal)).rejects.toHaveProperty('code', 'NOT_READY')
    finish()
    const proof = await pending
    await expect(f.authority.confirmDisable(f.change(), f.life.signal)).rejects.toHaveProperty('code', 'NOT_READY')
    await expect(f.authority.save(change, proof, f.life.signal)).resolves.toHaveProperty('settings_revision', 1)
  })

  it.each([
    { machine_id: 'b'.repeat(32) }, { installation_id: randomUUID() }, { owner_uid: 1001 },
    { data_dir: '/home/person/.crabot/imported-data' },
  ])('does not import a disabled choice into a different registration: %j', async patch => {
    const f = fixture(), change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    await f.authority.save(change, proof, f.life.signal)
    expect(() => f.reopen(patch)).toThrow()
    await expect(f.authority.read()).resolves.toHaveProperty('settings_revision', 1)
  })

  it.each(['corrupt', 'extra field', 'revision', 'permission', 'symlink', 'hardlink'])('fails closed for a %s record', async problem => {
    const f = fixture(), change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    await f.authority.save(change, proof, f.life.signal)
    if (problem === 'corrupt') fs.writeFileSync(f.file, '{')
    if (problem === 'extra field' || problem === 'revision') {
      const raw = JSON.parse(fs.readFileSync(f.file, 'utf8'))
      if (problem === 'extra field') raw.trusted = true
      else raw.settings_revision = -1
      fs.writeFileSync(f.file, JSON.stringify(raw))
    }
    if (problem === 'permission') fs.chmodSync(f.file, 0o644)
    if (problem === 'symlink') {
      const target = path.join(f.directory, 'original.json')
      fs.renameSync(f.file, target)
      fs.symlinkSync(target, f.file)
    }
    if (problem === 'hardlink') fs.linkSync(f.file, path.join(f.directory, 'linked.json'))
    await expect(f.authority.read()).rejects.toThrow()
    expect(() => f.reopen()).toThrow()
  })

  it('rejects an out-of-band write and revoked native ownership without overwriting either record', async () => {
    const f = fixture(), change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    await f.authority.save(change, proof, f.life.signal)
    const previous = fs.readFileSync(f.file)
    const raw = JSON.parse(previous.toString())
    raw.settings_revision++
    fs.writeFileSync(f.file, JSON.stringify(raw))
    await expect(f.authority.read()).rejects.toThrow()
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).settings_revision).toBe(2)
    f.host.assertOwner.mockImplementation(() => { throw new Error('native writer replaced') })
    await expect(f.authority.read()).rejects.toThrow('native writer replaced')
    expect(() => f.reopen()).toThrow('native writer replaced')
  })

  it.each(['before publish', 'after publish'])('does not reuse a receipt after an interrupted save %s', async phase => {
    const f = fixture(), change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    const original = fs.fsyncSync
    if (phase === 'before publish') vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => { throw new Error('publish failed') })
    else vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed')
      original(fd)
    })
    await expect(f.authority.save(change, proof, f.life.signal)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    if (phase === 'after publish') expect(() => f.reopen()).toThrow('directory sync failed')
    vi.restoreAllMocks()
    await expect(f.authority.read()).rejects.toHaveProperty('code', 'NOT_READY')
    await expect(f.authority.save(change, proof, f.life.signal)).rejects.toHaveProperty('code', 'NOT_READY')
    const recovered = f.reopen()
    await expect(recovered.read()).resolves.toHaveProperty('settings_revision', phase === 'before publish' ? 0 : 1)
    await expect(recovered.save(change, proof, f.life.signal)).rejects.toThrow()
    expect(fs.readdirSync(f.directory)).toEqual(phase === 'before publish' ? [] : ['user-sandbox-setting.json'])
  })

  it('does not infer a running disabled policy from an absent record', () => {
    const f = fixture()
    expect(() => f.reopen({}, 'disabled')).toThrow()
  })

  it.each([
    { extra: true }, { expected_revision: -1 }, { expected_revision: Number.MAX_SAFE_INTEGER + 1 },
    { expires_at: Date.now() - 1 }, { expires_at: Number.MAX_SAFE_INTEGER },
    { challenge_id: 'caller-chosen-path' }, { admin_runtime_id: '' }, { human_session: 'bad\nlogin' },
    { desired_policy: 'host' },
  ])('rejects malformed or unbounded requests without prompting or writing: %j', async patch => {
    const f = fixture(), change = f.change(patch)
    await expect(f.authority.confirmDisable(change, f.life.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.host.authenticateOwner).not.toHaveBeenCalled()
    expect(fs.readdirSync(f.directory)).toEqual([])
  })

  it('does not issue or save a proof when another writer changed the registered policy during authentication', async () => {
    const f = fixture(), original = f.change()
    f.host.authenticateOwner.mockImplementationOnce(async () => {
      const other = f.reopen(), change = f.change()
      const proof = await other.confirmDisable(change, f.life.signal)
      await other.save(change, proof, f.life.signal)
    })
    await expect(f.authority.confirmDisable(original, f.life.signal)).rejects.toThrow()
    await expect(f.reopen().read()).resolves.toMatchObject({ desired_policy: 'disabled', settings_revision: 1 })
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).last_challenge_id).not.toBe(original.challenge_id)
  })

  it('cannot revive a cancelled proof by supplying a new request signal', async () => {
    const f = fixture(), change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    f.life.abort()
    await expect(f.authority.save(change, proof, new AbortController().signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(fs.existsSync(f.file)).toBe(false)
  })

  it('returns a current no-op without another prompt or another write', async () => {
    const f = fixture(), first = f.change(), proof = await f.authority.confirmDisable(first, f.life.signal)
    await f.authority.save(first, proof, f.life.signal)
    const bytes = fs.readFileSync(f.file), identity = fs.statSync(f.file).ino
    await expect(f.authority.save(f.change({ expected_revision: 1 }), undefined, f.life.signal))
      .resolves.toMatchObject({ desired_policy: 'disabled', settings_revision: 1 })
    expect(fs.readFileSync(f.file)).toEqual(bytes)
    expect(fs.statSync(f.file).ino).toBe(identity)
    expect(f.host.authenticateOwner).toHaveBeenCalledOnce()
  })

  it('connects the real Admin controller to the durable transaction and preserves restart semantics', async () => {
    const f = fixture(), controller = new UserSandboxSettingController(f.authority)
    const caller = { admin_runtime_id: 'current-admin', human_session: 'original-human', signal: f.life.signal,
      requireCurrent: vi.fn(async () => {}) }
    await expect(controller.save({ desired_policy: 'disabled', expected_revision: 0 }, caller)).resolves.toEqual({
      desired_policy: 'disabled', settings_revision: 1, restart_required: true,
    })
    expect(f.host.authenticateOwner.mock.calls[0][0]).toMatchObject({ admin_runtime_id: 'current-admin', human_session: 'original-human' })
    await expect(controller.save({ desired_policy: 'enabled', expected_revision: 1 }, caller)).resolves.toEqual({
      desired_policy: 'enabled', settings_revision: 2, restart_required: false,
    })
    expect(f.host.authenticateOwner).toHaveBeenCalledOnce()
    await expect(f.reopen().read()).resolves.toMatchObject({ desired_policy: 'enabled', settings_revision: 2 })
  })

  it('lets the original Admin read back an unknown commit without reauthenticating or repeating that write', async () => {
    const f = fixture(), caller = { admin_runtime_id: 'current-admin', human_session: 'original-human', signal: f.life.signal,
      requireCurrent: vi.fn(async () => {}) }
    const original = fs.fsyncSync
    const failed = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed')
      original(fd)
    })
    const controller = new UserSandboxSettingController(f.authority)
    await expect(controller.save({ desired_policy: 'disabled', expected_revision: 0 }, caller)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    failed.mockRestore()
    const recovered = new UserSandboxSettingController(f.reopen())
    await expect(recovered.save({ desired_policy: 'disabled', expected_revision: 0 }, caller)).rejects.toHaveProperty('code', 'NOT_READY')
    await expect(recovered.save({ desired_policy: 'disabled', expected_revision: 1 }, caller)).resolves.toEqual({
      desired_policy: 'disabled', settings_revision: 1, restart_required: true,
    })
    expect(f.host.authenticateOwner).toHaveBeenCalledOnce()
  })

  it.each(['before publish', 'after publish'])('retains the exact re-enable outcome after an interrupted replacement %s', async phase => {
    const f = fixture(), change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    await f.authority.save(change, proof, f.life.signal)
    const enable = f.change({ desired_policy: 'enabled', expected_revision: 1 }), original = fs.fsyncSync
    if (phase === 'before publish') vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('rename failed') })
    else vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed')
      original(fd)
    })
    await expect(f.authority.save(enable, undefined, f.life.signal)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(f.host.authenticateOwner).toHaveBeenCalledOnce()
    vi.restoreAllMocks()
    await expect(f.reopen({}, 'disabled').read()).resolves.toMatchObject(phase === 'before publish'
      ? { desired_policy: 'disabled', settings_revision: 1, running_policy: 'disabled' }
      : { desired_policy: 'enabled', settings_revision: 2, running_policy: 'disabled' })
    expect(fs.readdirSync(f.directory)).toEqual(['user-sandbox-setting.json'])
  })

  it('reports an unknown outcome if the native writer is revoked after publishing the record', async () => {
    const f = fixture(), change = f.change(), proof = await f.authority.confirmDisable(change, f.life.signal)
    const original = fs.fsyncSync
    const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      original(fd)
      if (fs.fstatSync(fd).isDirectory()) f.host.assertOwner.mockImplementation(() => { throw new Error('writer revoked') })
    })
    await expect(f.authority.save(change, proof, f.life.signal)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    sync.mockRestore()
    f.host.assertOwner.mockImplementation(() => {})
    await expect(f.authority.read()).rejects.toHaveProperty('code', 'NOT_READY')
    await expect(f.reopen().read()).resolves.toMatchObject({ desired_policy: 'disabled', settings_revision: 1 })
  })
})
