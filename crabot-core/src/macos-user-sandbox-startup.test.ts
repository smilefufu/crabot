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
    expect(original).toMatchObject({ deployment_mode: 'user', state: 'not_ready', reason_codes: [
        process.arch === 'arm64' && Number(os.release().split('.')[0]) >= 24 ? 'BACKEND_UNAVAILABLE' : 'PROFILE_UNQUALIFIED',
      ],
      core_version: '1.2.3', user_sandbox: { platform: 'darwin', desired_policy: 'enabled', running_policy: 'enabled', owner_verification: 'unavailable' } })
    await expect(protection!.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    fs.writeFileSync(f.file, 'unreadable record')
    expect(await protection!.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] })
    await expect(protection!.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  })

  it('dates the native check at startup and dates damage to the App binding when actually observed', async () => {
    const f = appFixture()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-16T08:00:00.000Z'))
      const first = unpreparedUserSandbox(f.core, f.data)!
      vi.setSystemTime(new Date('2026-12-16T08:15:00.000Z'))
      const restarted = unpreparedUserSandbox(f.core, f.data)!
      expect((await first.observe()).observed_at).toBe('2026-12-16T08:00:00.000Z')
      expect((await restarted.observe()).observed_at).toBe('2026-12-16T08:15:00.000Z')
      fs.unlinkSync(f.file)
      vi.setSystemTime(new Date('2026-12-16T08:20:00.000Z'))
      expect(await first.observe()).toMatchObject({ observed_at: '2026-12-16T08:20:00.000Z', reason_codes: ['CONTROL_UNVERIFIED'] })
      await expect(first.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    } finally { vi.useRealTimers() }
  })

  it('an old guest receipt cannot supply readiness, a work connection or cleanup authority for a native Mac session', async () => {
    const f = appFixture(), retained = path.join(f.data, 'macos-vm-initialization.json')
    fs.writeFileSync(retained, 'evidence retained')
    const before = fs.statSync(retained, { bigint: true })
    const startup = unpreparedUserSandbox(f.core, f.data)!
    expect('recoverOriginalVm' in startup).toBe(false)
    expect('bindMacProtectedWork' in startup).toBe(false)
    expect('closeMacUserVm' in startup).toBe(false)
    expect(startup.bindProtectedWork).toBeUndefined()
    expect(await startup.observe()).toMatchObject({ state: 'not_ready', user_sandbox: { running_policy: 'enabled' } })
    await expect(startup.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(fs.readFileSync(retained, 'utf8')).toBe('evidence retained')
    expect(fs.statSync(retained, { bigint: true }).ino).toBe(before.ino)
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

describe.skipIf(process.platform !== 'darwin')('installed Mac standalone CLI diagnostics', () => {
  it('rechecks the original selected installation and its actual data binding before reporting native status', async () => {
    const { writeCoreRelease } = await import('../../scripts/lib/core-release.mjs')
    const { installStandaloneCli } = await import('../../scripts/lib/standalone-cli-install.mjs')
    const { stageMacMxcPayload } = await import('../../scripts/desktop/macos-mxc-payload.mjs')
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-native-cli-data-')))
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
    const source = path.join(root, 'source'), data = path.join(root, '原数据'), install = path.join(root, 'cli')
    fs.mkdirSync(path.join(source, 'bin'), { recursive: true })
    fs.writeFileSync(path.join(source, 'bin', 'crabot'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    fs.writeFileSync(path.join(source, 'cli.mjs'), '// test entry, never executed')
    for (const name of ['package.json', 'product-runtime.json']) fs.writeFileSync(path.join(source, name), '{"version":"1.2.3"}')
    if (process.arch === 'arm64') await stageMacMxcPayload(path.resolve(__dirname, '../..'), source)
    await writeCoreRelease(source, { schema_version: 1, version: '1.2.3', commit: 'a'.repeat(40),
      platform: 'darwin', arch: process.arch, source_dirty: true })
    const selected = await installStandaloneCli({ sourceRoot: source, installRoot: install, dataDir: data, version: '1.2.3' })
    const gate = unpreparedUserSandbox(selected.coreRoot, data)!
    const expected = process.arch === 'arm64' && Number(os.release().split('.')[0]) >= 24 ? 'RESOURCE_UNVERIFIED' : 'PROFILE_UNQUALIFIED'
    expect(await gate.observe()).toMatchObject({ state: 'not_ready', reason_codes: [expected] })
    const other = path.join(root, '另一目录'), record = path.join(data, 'cli-managed.json')
    fs.mkdirSync(other, { mode: 0o700 })
    fs.copyFileSync(record, path.join(other, 'cli-managed.json'))
    expect(await unpreparedUserSandbox(selected.coreRoot, other)!.observe()).toMatchObject({ reason_codes: ['CONTROL_UNVERIFIED'] })
    fs.renameSync(record, record + '.kept')
    expect(await gate.observe()).toMatchObject({ reason_codes: ['CONTROL_UNVERIFIED'] })
    expect(fs.existsSync(record)).toBe(false)
    fs.renameSync(record + '.kept', record)
    fs.writeFileSync(path.join(install, 'current-core'), 'b'.repeat(64) + '\n')
    expect(await gate.observe()).toMatchObject({ reason_codes: ['CONTROL_UNVERIFIED'] })
    fs.writeFileSync(path.join(install, 'current-core'), selected.id + '\n')
    expect(await gate.observe()).toMatchObject({ state: 'not_ready', reason_codes: [expected] })
    await expect(gate.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(gate.bindProtectedWork).toBeUndefined()
  })
})
