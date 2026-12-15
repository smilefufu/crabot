import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isExecutionProtectionStatus } from 'crabot-shared'
import { unpreparedUserSandbox } from './user-sandbox-startup.js'

const cleanups: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function appFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-qualified-app-')))
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home'), data = path.join(root, '正常数据')
  const app = path.join(root, 'Crabot.app'), core = path.join(app, 'Contents', 'Resources', 'core')
  fs.mkdirSync(home, { mode: 0o700 }); fs.mkdirSync(data, { mode: 0o700 }); fs.mkdirSync(core, { recursive: true })
  fs.writeFileSync(path.join(core, 'desktop-host.json'), JSON.stringify({ schema_version: 1, platform: 'darwin', arch: process.arch }))
  fs.writeFileSync(path.join(core, 'core-release.json'), JSON.stringify({ schema_version: 1, version: '1.2.3' }))
  const mac = require('../../scripts/lib/mac-app-binding.cjs')
  mac.writeMacAppBinding({ appPath: app, dataDir: data, home })
  const actual = mac.readMacAppBinding
  vi.spyOn(mac, 'readMacAppBinding').mockImplementation(() => actual({ home }))
  return { core, data, file: mac.bindingFile(home) as string }
}

describe.skipIf(process.platform !== 'darwin')('unprepared self-contained Mac App startup', () => {
  it('opens personal status and keeps work refused for the bound App, including after damage to its binding', async () => {
    const f = appFixture(), protection = unpreparedUserSandbox(f.core, f.data)
    expect(protection).toBeDefined()
    const original = await protection!.observe()
    expect(isExecutionProtectionStatus(original)).toBe(true)
    expect(original).toMatchObject({ deployment_mode: 'user', state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'],
      core_version: '1.2.3', user_sandbox: { platform: 'darwin', desired_policy: 'enabled', running_policy: 'enabled', owner_verification: 'unavailable' } })
    await expect(protection!.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    fs.writeFileSync(f.file, 'unreadable record')
    expect(await protection!.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] })
    await expect(protection!.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  })

  it('reports an unknown observation while checking original VM storage and never rechecks on read', async () => {
    const f = appFixture()
    vi.useFakeTimers({ toFake: ['Date'] })
    cleanups.push(() => vi.useRealTimers())
    const startedAt = '2026-12-16T00:00:00.000Z'
    const checkedAt = '2026-12-16T00:01:00.000Z'
    vi.setSystemTime(new Date(startedAt))
    const mac = require('../../scripts/lib/mac-app-binding.cjs')
    vi.spyOn(mac, 'bindingFile').mockReturnValue(f.file)
    const preparing = path.join(f.data, '.macos-user-vm-preparing')
    fs.mkdirSync(preparing, { mode: 0o700 })
    const protection = unpreparedUserSandbox(f.core, f.data)!
    const recovery = protection.recoverOriginalVm!()
    const reading = protection.observe()
    vi.setSystemTime(new Date(checkedAt))
    const pending = await reading
    expect(isExecutionProtectionStatus(pending)).toBe(true)
    expect(pending).toMatchObject({ deployment_mode: 'user', state: 'unknown', reason_codes: [], observed_at: startedAt,
      user_sandbox: { desired_policy: 'enabled', running_policy: 'enabled', owner_verification: 'unavailable' } })
    await expect(protection.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    await recovery
    const later = '2026-12-16T00:10:00.000Z'
    vi.setSystemTime(new Date(later))
    expect(await protection.observe()).toMatchObject({ reason_codes: ['STORAGE_UNAVAILABLE'], observed_at: checkedAt })
    fs.rmdirSync(preparing)
    expect(await protection.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['STORAGE_UNAVAILABLE'], observed_at: checkedAt })
    const reopened = unpreparedUserSandbox(f.core, f.data)!
    await reopened.recoverOriginalVm!()
    const latest = '2026-12-16T00:20:00.000Z'
    vi.setSystemTime(new Date(latest))
    expect(await reopened.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'], observed_at: later })
    fs.writeFileSync(f.file, 'unreadable record')
    expect(await protection.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'], observed_at: latest })
  })

  it('keeps an independently verified App binding failure visible during the VM check', async () => {
    const f = appFixture()
    const mac = require('../../scripts/lib/mac-app-binding.cjs')
    vi.spyOn(mac, 'bindingFile').mockReturnValue(f.file)
    fs.writeFileSync(f.file, 'unreadable record')
    const protection = unpreparedUserSandbox(f.core, f.data)!
    const recovery = protection.recoverOriginalVm!()
    const pending = await protection.observe()
    await recovery
    expect(pending).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] })
  })

  it.each(['other-data', 'missing-marker', 'invalid-marker', 'missing-binding'] as const)('retains management and denies business on %s', async failure => {
    const f = appFixture()
    const marker = path.join(f.core, 'desktop-host.json')
    if (failure === 'missing-marker') fs.unlinkSync(marker)
    if (failure === 'invalid-marker') fs.writeFileSync(marker, '{')
    if (failure === 'missing-binding') fs.unlinkSync(f.file)
    const protection = unpreparedUserSandbox(f.core, failure === 'other-data' ? path.dirname(f.data) : f.data)
    expect(protection).toBeDefined()
    expect(await protection!.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] })
    await expect(protection!.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  })
})
