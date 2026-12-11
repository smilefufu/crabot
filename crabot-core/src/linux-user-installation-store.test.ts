import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxUserInstallationStore } from './linux-user-installation-store.js'
import { LinuxUserSandboxSettingAuthority } from './user-sandbox-setting-authority.js'

const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-personal-installation-')))
  fs.chmodSync(directory, 0o700); directories.push(directory)
  const account = { uid: 1000, gid: 1000, user: 'person', home: '/home/person' }, machine = 'a'.repeat(32)
  const host = { assertOwner: vi.fn(() => {}), verifyAccount: vi.fn(() => true), qualifyPrepared: vi.fn(() => true) }
  const open = (identity = { machine_id: machine, account }) => new LinuxUserInstallationStore(directory, identity, host)
  const store = open(), selection = { data_dir: '/home/person/.crabot/data', core_id: 'b'.repeat(64), source_scope: 'user' as const }
  const file = path.join(directory, 'installation.json')
  return { directory, account, machine, host, open, store, selection, file }
}

describe.skipIf(process.platform === 'win32')('private Linux personal installation registration', () => {
  it('starts unregistered and generates one private installation identity only after qualified preparation', () => {
    const f = fixture()
    expect(f.store.read()).toBeNull(); expect(fs.readdirSync(f.directory)).toEqual([])
    const registered = f.store.register(f.selection)
    expect(registered).toEqual({ version: 1, installation_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      machine_id: f.machine, account: f.account, ...f.selection })
    expect(f.host.qualifyPrepared).toHaveBeenCalledWith(registered, null)
    expect(f.open().read()).toEqual(registered)
    expect(fs.statSync(f.file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(f.directory)).toEqual(['installation.json'])
    expect(fs.existsSync(path.join(f.directory, 'instances.json'))).toBe(false)
  })

  it('returns the original identity and inode on an exact preparation retry', () => {
    const f = fixture(), original = f.store.register(f.selection), inode = fs.statSync(f.file).ino
    expect(f.store.register({ ...f.selection })).toEqual(original)
    expect(f.open().register(f.selection)).toEqual(original)
    expect(fs.statSync(f.file).ino).toBe(inode)
  })

  it('keeps the installation and its independent disabled setting through a qualified release update', async () => {
    const f = fixture(), original = f.store.register(f.selection)
    const binding = { installation_id: original.installation_id, machine_id: f.machine, owner_uid: f.account.uid, data_dir: original.data_dir }
    const settingHost = { assertOwner: () => {}, requireCurrent: async () => {}, authenticateOwner: async () => {} }
    const setting = new LinuxUserSandboxSettingAuthority(f.directory, binding, 'enabled', settingHost)
    const change = { challenge_id: randomUUID(), expires_at: Date.now() + 60_000, installation_id: original.installation_id,
      owner: '1000', admin_runtime_id: 'fixture-admin', human_session: 'fixture-human', desired_policy: 'disabled' as const, expected_revision: 0 }
    const signal = new AbortController().signal, confirmation = await setting.confirmDisable(change, signal)
    await setting.save(change, confirmation, signal)
    const settingsBefore = fs.readFileSync(path.join(f.directory, 'user-sandbox-setting.json'))
    const next = f.store.register({ ...f.selection, core_id: 'c'.repeat(64) })
    expect(next).toEqual({ ...original, core_id: 'c'.repeat(64) })
    expect(f.host.qualifyPrepared).toHaveBeenCalledWith(next, original)
    expect(f.open().read()).toEqual(next)
    const restored = new LinuxUserSandboxSettingAuthority(f.directory, binding, 'disabled', settingHost)
    expect(await restored.read()).toMatchObject({ desired_policy: 'disabled', running_policy: 'disabled', settings_revision: 1 })
    expect(fs.readFileSync(path.join(f.directory, 'user-sandbox-setting.json'))).toEqual(settingsBefore)
    expect(fs.readdirSync(f.directory).sort()).toEqual(['installation.json', 'user-sandbox-setting.json'])
  })

  it.each([{ data_dir: '/home/person/another-data' }, { source_scope: 'desktop' }])('does not rebind the original installation: %j', patch => {
    const f = fixture(), original = f.store.register(f.selection), before = fs.readFileSync(f.file)
    f.host.qualifyPrepared.mockClear()
    expect(() => f.store.register({ ...f.selection, ...patch } as never)).toThrow()
    expect(f.host.qualifyPrepared).not.toHaveBeenCalled()
    expect(f.store.read()).toEqual(original); expect(fs.readFileSync(f.file)).toEqual(before)
  })

  it.each([
    { machine: 'f'.repeat(32) }, { uid: 1001 }, { gid: 1001 }, { user: 'another' }, { home: '/home/another' },
  ])('rejects a copied or rebound registration without replacing it: %j', patch => {
    const f = fixture(); f.store.register(f.selection)
    const before = fs.readFileSync(f.file), { machine, ...account } = patch
    expect(() => f.open({ machine_id: machine ?? f.machine, account: { ...f.account, ...account } })).toThrow()
    expect(fs.readFileSync(f.file)).toEqual(before)
  })

  it.each([
    { installation_id: randomUUID() }, { data_dir: '/' }, { data_dir: '/home/person/../other' },
    { core_id: 'B'.repeat(64) }, { core_id: 'b'.repeat(64) + '\n' }, { source_scope: 'system' }, { owner: 'another' },
  ])('rejects caller-selected identity or unqualified selection fields: %j', patch => {
    const f = fixture()
    expect(() => f.store.register({ ...f.selection, ...patch } as never)).toThrow()
    expect(f.host.qualifyPrepared).not.toHaveBeenCalled(); expect(fs.readdirSync(f.directory)).toEqual([])
  })

  it.each([false, Promise.resolve(true)])('requires a synchronous actual OS account proof: %s', value => {
    const f = fixture()
    f.host.verifyAccount.mockReturnValue(value as never)
    expect(() => f.open()).toThrow(); expect(() => f.store.register(f.selection)).toThrow()
    expect(fs.readdirSync(f.directory)).toEqual([])
  })

  it.each([false, Promise.resolve(true)])('requires synchronous preparation and old-runtime qualification: %s', value => {
    const f = fixture(), original = f.store.register(f.selection), before = fs.readFileSync(f.file)
    f.host.qualifyPrepared.mockReturnValue(value as never)
    expect(() => f.store.register({ ...f.selection, core_id: 'c'.repeat(64) })).toThrow()
    expect(fs.readFileSync(f.file)).toEqual(before)
    expect(f.store.read()).toEqual(original)
  })

  it('captures the original selection and does not share mutable registration objects', () => {
    const f = fixture()
    f.host.qualifyPrepared.mockImplementationOnce(() => { f.selection.data_dir = '/changed-during-check'; return true })
    const saved = f.store.register({ ...f.selection })
    expect(saved.data_dir).toBe('/home/person/.crabot/data')
    saved.account.home = '/changed-after-return'; saved.installation_id = randomUUID()
    expect(f.store.read()).toMatchObject({ data_dir: '/home/person/.crabot/data', account: { home: '/home/person' } })
    expect(f.store.read()?.installation_id).not.toBe(saved.installation_id)
  })

  it('rejects a noncanonical machine or stored installation identifier with a trailing newline', () => {
    const f = fixture()
    expect(() => f.open({ machine_id: f.machine + '\n', account: f.account })).toThrow()
    const original = f.store.register(f.selection)
    fs.writeFileSync(f.file, JSON.stringify({ ...original, installation_id: original.installation_id + '\n' }))
    expect(() => f.open()).toThrow()
  })

  it('rechecks ownership and the OS account on later reads and before a preparation change', () => {
    const f = fixture(); f.store.register(f.selection)
    f.host.assertOwner.mockImplementation(() => { throw new Error('original write lease lost') })
    expect(() => f.store.read()).toThrow('write lease lost')
    expect(() => f.store.register(f.selection)).toThrow('write lease lost')
    f.host.assertOwner.mockReset(); f.host.verifyAccount.mockReturnValue(false)
    expect(() => f.store.read()).toThrow()
  })

  it('preserves a published identity after a lost ownership acknowledgement and blocks the old writer', () => {
    const f = fixture(), original = f.store.register(f.selection), rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to)
      f.host.assertOwner.mockImplementation(() => { throw new Error('lease changed after publication') })
    })
    const next = { ...f.selection, core_id: 'c'.repeat(64) }
    expect(() => f.store.register(next)).toThrow(expect.objectContaining({ code: 'OUTCOME_UNKNOWN' }))
    f.host.assertOwner.mockReset()
    expect(() => f.store.read()).toThrow(); expect(() => f.store.register(next)).toThrow()
    expect(f.open().register(next)).toEqual({ ...original, core_id: next.core_id })
  })

  it('keeps the old writer unusable after directory-sync failure and confirms the published record from a new writer', () => {
    const f = fixture(), original = f.store.register(f.selection), sync = fs.fsyncSync
    let failed = false
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (!failed && fs.fstatSync(fd).isDirectory()) { failed = true; throw new Error('directory sync failed') }
      sync(fd)
    })
    const next = { ...f.selection, core_id: 'c'.repeat(64) }
    expect(() => f.store.register(next)).toThrow(expect.objectContaining({ code: 'OUTCOME_UNKNOWN' }))
    expect(() => f.store.read()).toThrow()
    expect(f.open().register(next)).toEqual({ ...original, core_id: next.core_id })
  })

  it('does not adopt an unpublished temporary identity', () => {
    const f = fixture(), provisional = randomUUID()
    fs.writeFileSync(f.file + '.tmp', JSON.stringify({ version: 1, installation_id: provisional,
      machine_id: f.machine, account: f.account, ...f.selection }), { mode: 0o600 })
    const reopened = f.open()
    expect(reopened.read()).toBeNull(); expect(fs.existsSync(f.file + '.tmp')).toBe(false)
    expect(reopened.register(f.selection).installation_id).not.toBe(provisional)
  })

  it('confirms the original identity when first publication left exactly its temporary hardlink', () => {
    const f = fixture(), original = f.store.register(f.selection)
    fs.linkSync(f.file, f.file + '.tmp')
    expect(f.open().read()).toEqual(original)
    expect(fs.existsSync(f.file + '.tmp')).toBe(false); expect(fs.statSync(f.file).nlink).toBe(1)
  })

  it.each(['user-sandbox-setting.json', 'user-sandbox-setting.json.tmp'])('does not recreate a missing registration beside prior %s state', name => {
    const f = fixture(); f.store.register(f.selection)
    fs.writeFileSync(path.join(f.directory, name), '{"prior":"personal-setting-state"}', { mode: 0o600 })
    fs.unlinkSync(f.file)
    const before = fs.readdirSync(f.directory)
    expect(() => f.open()).toThrow()
    expect(fs.readdirSync(f.directory)).toEqual(before); expect(fs.existsSync(f.file)).toBe(false)
  })

  it.each(['invalid-json', 'extra-field', 'oversize', 'mode', 'symlink', 'third-link'])('preserves and rejects a damaged %s record', kind => {
    const f = fixture(), original = f.store.register(f.selection)
    if (kind === 'invalid-json') fs.writeFileSync(f.file, '{broken')
    if (kind === 'extra-field') fs.writeFileSync(f.file, JSON.stringify({ ...original, extra: true }))
    if (kind === 'oversize') fs.writeFileSync(f.file, 'a'.repeat(16385))
    if (kind === 'mode') fs.chmodSync(f.file, 0o644)
    if (kind === 'symlink') { fs.renameSync(f.file, f.file + '.original'); fs.symlinkSync(f.file + '.original', f.file) }
    if (kind === 'third-link') { fs.linkSync(f.file, f.file + '.tmp'); fs.linkSync(f.file, f.file + '.third') }
    const before = fs.readdirSync(f.directory)
    expect(() => f.open()).toThrow(); expect(fs.readdirSync(f.directory)).toEqual(before)
    expect(fs.lstatSync(f.file)).toBeDefined()
  })
})
