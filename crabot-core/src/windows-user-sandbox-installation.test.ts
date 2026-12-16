import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import Module from 'node:module'
import { afterEach, expect, it } from 'vitest'
import type { UserSandboxChange } from 'crabot-shared/dist/user-sandbox-setting.js'
import { windowsUserSandboxForCore } from './windows-user-sandbox-installation.js'
import { unpreparedUserSandbox } from './user-sandbox-startup.js'

const original: (() => void)[] = []
function standIn(name: string) {
  const id = require.resolve('../../scripts/lib/' + name + '.cjs'), prior = require.cache[id]
  const entry = new Module(id)
  entry.loaded = true
  entry.exports = {}
  require.cache[id] = entry
  original.push(() => { if (prior) require.cache[id] = prior; else delete require.cache[id] })
  return entry.exports
}
function replace(object: any, name: string, value: unknown) {
  object[name] = value
}
afterEach(() => { while (original.length) original.pop()!() })
function fixture() {
  const native = standIn('process-identity'), desktop = standIn('desktop-installation'), management = standIn('desktop-management')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-windows-owner-'))
  original.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const core = path.join(root, 'program/core'), data = path.join(root, 'data'), app = path.join(root, 'app')
  for (const d of [path.join(core, 'crabot-native/build/Release'), data, app]) fs.mkdirSync(d, { recursive: true })
  const helper = 'crabot-native/build/Release/crabot-user-sandbox-owner.exe'
  // Isolated OS stand-in on Unix. The actual Microsoft window/Token/DACL checks run on Windows.
  const program = "#!/bin/sh\nIFS= read -r id || exit 1\ncase \"$1\" in availability) word=available;; verify) word=verified;; *) exit 1;; esac\nprintf '%s %s\\n' \"$id\" \"$word\"\n"
  fs.writeFileSync(path.join(core, helper), program, { mode: 0o700 })
  const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
  const inventory = JSON.stringify({ schema_version: 1, files: { [helper]: { type: 'file', size: Buffer.byteLength(program), sha256: hash(program) } } })
  fs.writeFileSync(path.join(core, 'core-files.json'), inventory)
  const originalRelease = hash(inventory), installation = randomUUID(), machine = randomUUID(), sid = 'S-1-5-21-11-22-33-1001'
  const fileId = '5:' + 'a'.repeat(32), dataId = '5:' + 'b'.repeat(32)
  let machineId = machine, source = originalRelease, installedId = installation, local = '2:0:1', bound = 0, held = false, lockDrops = 0
  const release = () => ({ root, coreRoot: core, dataDir: data, record: { installation_id: installedId, owner: sid }, selection: { core_id: source } })
  replace(desktop, 'locateDesktopCore', release)
  replace(management, 'ensurePrivateDataRoot', (dir: string) => {
    expect(dir).toBe(path.join(app, 'sandbox-settings'))
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir
  })
  replace(native, 'isWindowsExecutionStandardUser', () => true)
  replace(native, 'pinDirectory', (dir: string) => { expect(fs.statSync(dir).isDirectory()).toBe(true); return { identity: dir === data ? dataId : '5:' + 'e'.repeat(32) } })
  replace(native, 'releaseDirectoryPin', () => {})
  replace(native, 'windowsSandboxSettingLogon', () => local)
  replace(native, 'inspectProcess', (pid: number) => ({ pid, owner: sid, started: '1234' }))
  const info = () => ({ owner: sid, machine_id: machineId, file_id: fileId, system_root: root })
  replace(native, 'openWindowsSandboxSettings', () => {
    if (held) throw Error('held')
    const file = path.join(app, 'sandbox-settings/settings.sqlite'), fresh = !fs.existsSync(file)
    if (fresh) fs.writeFileSync(file, '', { mode: 0o600 })
    held = true
    return { ...info(), fresh }
  })
  replace(native, 'inspectWindowsSandboxSettings', info)
  replace(native, 'closeWindowsSandboxSettings', () => { held = false; ++lockDrops })
  replace(native, 'isOwnerOnlyFile', () => true)
  replace(native, 'pinWindowsSandboxSettingHelper', () => '5:' + 'd'.repeat(32))
  replace(native, 'bindWindowsSandboxSettingHelper', (_: object, pid: number, born: string, logon: string) => {
    expect(pid).toBeGreaterThan(0); expect(born).toBe('1234'); expect(logon).toBe(local); ++bound; return true
  })
  const open = (running: 'enabled'|'disabled' = 'enabled') => {
    const result = windowsUserSandboxForCore(core, data, running)
    original.push(() => result.close())
    return result
  }
  const change = (desired: 'enabled'|'disabled', revision: number): UserSandboxChange => ({
    challenge_id: randomUUID(), installation_id: installation, owner: sid, human_session: 'f'.repeat(64), admin_runtime_id: 'admin-one',
    expected_revision: revision, desired_policy: desired, expires_at: Date.now() + 5000,
  })
  return { open, change, core, data, helper, bound: () => bound, lockDrops: () => lockDrops,
    changeAccount: () => { installedId = randomUUID() }, changeMachine: () => { machineId = randomUUID() },
    replaceRelease: () => { source = 'f'.repeat(64) }, changeLogon: () => { local = '3:0:2' } }
}

it.skipIf(process.platform === 'win32')('reopens the real private SQLite decision for the selected installation and separate running generation', async () => {
  const f = fixture(), current = f.open(), signal = new AbortController().signal
  const authority = current.createUserSandboxSettingAuthority(async () => {})
  expect(await current.observe()).toMatchObject({ desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'available' })
  const change = f.change('disabled',0)
  const yes = await authority.confirmDisable(change, signal)
  expect(await authority.save(change, yes, signal)).toMatchObject({ desired_policy: 'disabled', running_policy: 'enabled', settings_revision: 1 })
  expect(f.bound()).toBe(2)
  current.close()
  const restarted = f.open('disabled')
  const next = restarted.createUserSandboxSettingAuthority(async () => {})
  expect(await restarted.observe()).toMatchObject({ desired_policy: 'disabled', running_policy: 'disabled' })
  expect(await next.save(f.change('enabled',1), undefined, signal)).toMatchObject({ desired_policy: 'enabled', running_policy: 'disabled', settings_revision: 2 })
  expect(f.bound()).toBe(3)
})
it.skipIf(process.platform === 'win32').each(['account','machine','release'] as const)('refuses stale %s identity, including historical settings reads', async what => {
  const f = fixture(), current = f.open()
  await current.observe()
  if (what === 'account') f.changeAccount()
  if (what === 'machine') f.changeMachine()
  if (what === 'release') f.replaceRelease()
  await expect(current.observe()).rejects.toThrow()
  await expect(current.createUserSandboxSettingAuthority(async () => {}).read()).rejects.toThrow()
})
it.skipIf(process.platform === 'win32')('keeps the existing preference readable when the executable differs from the selected inventory', async () => {
  const f = fixture()
  fs.appendFileSync(path.join(f.core, f.helper), 'changed\n')
  const current = f.open(), signal = new AbortController().signal
  expect(await current.observe()).toMatchObject({ desired_policy: 'enabled', owner_verification: 'unavailable' })
  await expect(current.createUserSandboxSettingAuthority(async () => {}).confirmDisable(f.change('disabled',0), signal)).rejects.toThrow()
  expect(f.bound()).toBe(0)
})
it.skipIf(process.platform === 'win32')('keeps a changed local logon from reusing an earlier observation or unconsumed approval', async () => {
  const f = fixture(), current = f.open(), signal = new AbortController().signal
  const auth = current.createUserSandboxSettingAuthority(async () => {})
  await current.observe()
  const change = f.change('disabled',0), receipt = await auth.confirmDisable(change, signal)
  f.changeLogon()
  expect(await current.observe()).toMatchObject({ desired_policy: 'enabled', owner_verification: 'unavailable' })
  await expect(auth.save(change, receipt, signal)).rejects.toThrow()
  expect(await auth.read()).toMatchObject({ desired_policy: 'enabled', settings_revision: 0 })
})
it.skipIf(process.platform === 'win32')('refuses to populate a different data directory or treat an unpublished selection as the running policy', async () => {
  const f = fixture()
  expect(() => windowsUserSandboxForCore(f.core, path.join(f.data, 'other'), 'enabled')).toThrow()
  expect(() => f.open('disabled')).toThrow()
  expect(f.lockDrops()).toBe(1)
})

it.skipIf(process.platform === 'win32')('reconciles only on admitted desktop startup, reports retained work and does not enable dispatch', async () => {
  const f = fixture()
  const locator = standIn('cli-location'), material = standIn('windows-execution-material')
  locator.assertSelectedCli = () => ({ scope: 'desktop' })
  locator.readCoreVersion = () => '1.2.3'
  standIn('windows-execution-owner').unpreparedWindowsExecutionReasons = () => ['PROFILE_UNQUALIFIED']
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!, release = os.release
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    os.release = () => '10.0.26100'
    for (const [held, reasons] of [[1, ['PRIOR_RUNTIME_UNSETTLED']], [0, []], [undefined, ['STORAGE_UNAVAILABLE']]] as const) {
      let reads = 0
      material.readWindowsWorkInstallation = async () => ({ recoverOriginals: async () => {
        reads++
        if (held === undefined) throw Error('missing registration')
        return { released: 1, held }
      } })
      const startup = unpreparedUserSandbox(f.core, f.data)!
      try {
        expect(reads).toBe(0)
        await startup.bindWindowsInstallation!(randomUUID())
        for (let i = 0; i < 2; i++) {
          expect(await startup.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED', ...reasons] })
          await expect(startup.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
        }
        expect(reads).toBe(1)
      } finally { startup.closeWindowsUserSandboxSetting!() }
    }
  } finally {
    os.release = release
    Object.defineProperty(process, 'platform', platform)
  }
})

it.skipIf(process.platform === 'win32')('binds the selected Windows 11 desktop writer through the normal Core startup and keeps business blocked', async () => {
  const f = fixture()
  const locator = standIn('cli-location'), reasons = standIn('windows-execution-owner')
  locator.assertSelectedCli = () => ({ scope: 'desktop' })
  locator.readCoreVersion = () => '1.2.3'
  reasons.unpreparedWindowsExecutionReasons = () => ['PROFILE_UNQUALIFIED']
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!, release = os.release
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    os.release = () => '10.0.26100'
    const neverStarted = unpreparedUserSandbox(f.core, f.data)!
    await neverStarted.closeWindowsUserSandboxSetting!()
    expect(f.lockDrops()).toBe(0)
    expect(fs.existsSync(path.join(path.dirname(f.data), 'app/sandbox-settings'))).toBe(false)
    await expect(neverStarted.observe()).rejects.toMatchObject({ code: 'NOT_READY' })
    const startup = unpreparedUserSandbox(f.core, f.data)!
    try {
      const status = await startup.observe()
      expect(status).toMatchObject({ state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'], user_sandbox: { owner_verification:'available' } })
      expect(await startup.createUserSandboxSettingAuthority!(async () => {}).read()).toMatchObject({ settings_revision: 0 })
      await expect(startup.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    } finally { await startup.closeWindowsUserSandboxSetting!() }
    expect(f.lockDrops()).toBe(1)
    await expect(startup.observe()).rejects.toThrow()
    await startup.closeWindowsUserSandboxSetting!()
    expect(f.lockDrops()).toBe(1)
    const file = path.join(path.dirname(f.data), 'app/sandbox-settings/settings.sqlite')
    fs.writeFileSync(file, 'invalid previous record')
    const damaged = unpreparedUserSandbox(f.core, f.data)!
    await expect(damaged.observe()).rejects.toMatchObject({ code: 'NOT_READY' })
    await expect(damaged.createUserSandboxSettingAuthority!(async () => {}).read()).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(fs.readFileSync(file, 'utf8')).toBe('invalid previous record')
    await damaged.closeWindowsUserSandboxSetting!()
    os.release = () => '10.0.19045'
    expect(unpreparedUserSandbox(f.core, f.data)!.createUserSandboxSettingAuthority).toBeUndefined()
    os.release = () => '10.0.26100'
    locator.assertSelectedCli = () => ({ scope:'user' })
    expect(unpreparedUserSandbox(f.core, f.data)!.createUserSandboxSettingAuthority).toBeUndefined()
  } finally { Object.defineProperty(process, 'platform', platform); os.release = release }
})
