import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { isExecutionProtectionStatus } from 'crabot-shared'
import { unpreparedUserSandbox } from './user-sandbox-startup.js'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function installation(scope: 'user' | 'system') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-user-sandbox-startup-'))
  directories.push(root)
  const coreId = 'a'.repeat(64)
  const core = path.join(root, 'releases', coreId)
  fs.mkdirSync(core, { recursive: true })
  fs.writeFileSync(path.join(root, 'cli-installation.json'), JSON.stringify({
    schema_version: 1, scope, launcher_sha256: 'b'.repeat(64),
  }))
  fs.writeFileSync(path.join(root, 'current-core'), coreId + '\n')
  fs.writeFileSync(path.join(core, 'core-release.json'), JSON.stringify({
    schema_version: 1, inventory_sha256: coreId, version: '1.2.3',
  }))
  return { root, core }
}

it('shows the default protected user policy and refuses work before the backend is prepared', async () => {
  const { core } = installation('user')
  const protection = unpreparedUserSandbox(core)
  expect(protection).toBeDefined()
  const report = await protection!.observe()
  expect(isExecutionProtectionStatus(report)).toBe(true)
  expect(report).toMatchObject({
    deployment_mode: 'user', state: 'not_ready', core_version: '1.2.3',
    user_sandbox: { platform: process.platform, desired_policy: 'enabled', running_policy: 'enabled',
      settings_revision: 0, owner_verification: 'unavailable' },
  })
  const missingInput = process.platform === 'darwin' && process.arch === 'arm64' && Number(os.release().split('.')[0]) >= 24
  const reason = missingInput ? 'BACKEND_UNAVAILABLE' : 'PROFILE_UNQUALIFIED'
  expect(report.reason_codes).toContain(reason)
  if (process.platform !== 'win32') expect(report.reason_codes).toEqual([reason])
  await expect(protection!.assertReady()).rejects.toThrow('默认沙盒暂未就绪')
})

it('keeps the user policy separate from system installations and developer trees', () => {
  const { root, core } = installation('system')
  expect(unpreparedUserSandbox(core)).toBeUndefined()
  expect(unpreparedUserSandbox(root)).toBeUndefined()
})

it.skipIf(process.platform === 'win32')('keeps a Linux DEB management-only even without a standalone CLI installation', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-deb-startup-')))
  directories.push(root)
  const core = path.join(root, 'Crabot/resources/core'), data = path.join(root, 'data')
  fs.mkdirSync(core, { recursive: true })
  fs.mkdirSync(data, { mode: 0o700 })
  fs.writeFileSync(path.join(core, '../package-type'), 'deb\n')
  fs.writeFileSync(path.join(core, 'desktop-host.json'), JSON.stringify({ schema_version: 1, platform: 'linux', arch: 'x64' }))
  const ubuntu = require('../../scripts/lib/ubuntu-app-binding.cjs')
  const prior = process.env.XDG_CONFIG_HOME
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    process.env.XDG_CONFIG_HOME = path.join(root, 'config')
    ubuntu.writeUbuntuAppBinding({ coreRoot: core, dataDir: data })
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
    const protection = unpreparedUserSandbox(core, data)
    expect(protection).toBeDefined()
    await expect(protection!.assertReady()).rejects.toThrow('默认沙盒暂未就绪')
    expect(await protection!.observe()).toMatchObject({
      state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'],
      user_sandbox: { platform: 'linux', desired_policy: 'enabled', running_policy: 'enabled' },
    })
    expect((await unpreparedUserSandbox(core, root)!.observe()).reason_codes).toEqual(['CONTROL_UNVERIFIED'])
  } finally {
    if (prior === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prior
    Object.defineProperty(process, 'platform', platform)
  }
})

it('refuses to derive a running policy from a stale or unselected user release', () => {
  const { root, core } = installation('user')
  fs.writeFileSync(path.join(root, 'current-core'), 'c'.repeat(64) + '\n')
  expect(() => unpreparedUserSandbox(core)).toThrow('不是当前版本')
})

it('reports a damaged Windows installation to management without admitting work or probing on every read', async () => {
  const { core, root } = installation('user')
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  const materials = require('../../scripts/lib/windows-execution-material.cjs')
  const probe = vi.spyOn(materials, 'readWindowsWorkInstallation').mockRejectedValue(new Error('missing original'))
  const base = vi.spyOn(require('../../scripts/lib/windows-execution-owner.cjs'), 'unpreparedWindowsExecutionReasons')
    .mockReturnValue(['PROFILE_UNQUALIFIED'])
  try {
    Object.defineProperty(process, 'platform', { ...original, value: 'win32' })
    const protection = unpreparedUserSandbox(core, root)!
    expect(probe).not.toHaveBeenCalled()
    await protection.bindWindowsInstallation!('original-generation')
    for (let i = 0; i < 2; i++) {
      const status = await protection.observe()
      expect(status).toMatchObject({ state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED', 'BACKEND_UNAVAILABLE'] })
      await expect(protection.assertReady()).rejects.toThrow()
    }
    expect(probe).toHaveBeenCalledOnce()
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ coreRoot: core, dataDir: root, generation: 'original-generation' }))
  } finally {
    probe.mockRestore()
    base.mockRestore()
    Object.defineProperty(process, 'platform', original)
  }
})

it('keeps a selected Windows installation unavailable and reports the original base checks once per startup', async () => {
  const { core } = installation('user')
  const windows = require('../../scripts/lib/windows-execution-owner.cjs')
  const original = windows.unpreparedWindowsExecutionReasons
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  let checks = 0
  const checkedAt = new Date('2026-12-16T00:00:00Z')
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    windows.unpreparedWindowsExecutionReasons = () => {
      checks++
      return ['PROFILE_UNQUALIFIED', 'RESOURCE_UNVERIFIED']
    }
    vi.setSystemTime(checkedAt)
    const protection = unpreparedUserSandbox(core)!
    for (const delay of [1_000, 60_000]) {
      vi.setSystemTime(checkedAt.getTime() + delay)
      const report = await protection.observe()
      expect(report.observed_at).toBe(checkedAt.toISOString())
      expect(isExecutionProtectionStatus(report)).toBe(true)
      expect(report.reason_codes).toEqual(['PROFILE_UNQUALIFIED', 'RESOURCE_UNVERIFIED'])
      expect(report.user_sandbox.owner_verification).toBe('unavailable')
      await expect(protection.assertReady()).rejects.toThrow('默认沙盒暂未就绪')
    }
    expect(checks).toBe(1)

    const nextCheck = new Date('2026-12-16T01:00:00Z')
    vi.setSystemTime(nextCheck)
    const restarted = unpreparedUserSandbox(core)!
    vi.setSystemTime(nextCheck.getTime() + 1_000)
    expect((await restarted.observe()).observed_at).toBe(nextCheck.toISOString())
    expect((await protection.observe()).observed_at).toBe(checkedAt.toISOString())
    expect(checks).toBe(2)
  } finally {
    vi.useRealTimers()
    Object.defineProperty(process, 'platform', platform)
    windows.unpreparedWindowsExecutionReasons = original
  }
})

it('timestamps a fresh Linux observation when it reads the current protection', async () => {
  const platform = 'linux'
  const { core } = installation('user')
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    Object.defineProperty(process, 'platform', { ...original, value: platform })
    const protection = unpreparedUserSandbox(core)!
    for (const now of ['2026-12-16T00:00:00.000Z', '2026-12-16T01:00:00.000Z']) {
      vi.setSystemTime(new Date(now))
      expect((await protection.observe()).observed_at).toBe(now)
    }
  } finally {
    vi.useRealTimers()
    Object.defineProperty(process, 'platform', original)
  }
})

it('keeps protected work unavailable when the selected Windows x64 Core contains the verified MXC but lacks G3 qualification', async () => {
  const { root, core } = installation('user')
  const { stageWindowsMxcPayload } = require('../../scripts/desktop/windows-mxc-payload.mjs')
  const { writeCoreRelease, verifyCoreRelease } = require('../../scripts/lib/core-release.mjs')
  await stageWindowsMxcPayload(path.resolve(__dirname, '../..'), core)
  fs.unlinkSync(path.join(core, 'core-release.json'))
  for (const file of ['package.json', 'product-runtime.json']) {
    fs.writeFileSync(path.join(core, file), JSON.stringify({ version: '1.2.3' }))
  }
  const release = { schema_version: 1, version: '1.2.3', platform: 'win32', arch: 'x64', commit: 'a'.repeat(40), source_dirty: false }
  await writeCoreRelease(core, release)
  const id = (await verifyCoreRelease(core, release)).inventory_sha256
  const selected = path.join(root, 'releases', id)
  fs.renameSync(core, selected)
  fs.writeFileSync(path.join(root, 'current-core'), id + '\n')

  const windows = require('../../scripts/lib/windows-execution-owner.cjs')
  const original = windows.unpreparedWindowsExecutionReasons
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const arch = Object.getOwnPropertyDescriptor(process, 'arch')!
  const emptyScope = {}
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    Object.defineProperty(process, 'arch', { value: 'x64' })
    const work = vi.fn()
    const native = {
      isWindowsExecutionStandardUser: () => true,
      createWindowsExecutionScope: () => emptyScope,
      closeWindowsExecutionScope: (scope: object) => expect(scope).toBe(emptyScope),
      reserveWindowsExecutionWork: work,
      prepareWindowsExecutionWork: work,
      resumeWindowsExecutionWork: work,
      observeWindowsExecutionWork: work,
      terminateWindowsExecutionWork: work,
      closeWindowsExecutionWork: work,
    }
    windows.unpreparedWindowsExecutionReasons = () => original(() => native)
    const gate = unpreparedUserSandbox(selected)!
    expect(await gate.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'] })
    await expect(gate.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })

    windows.unpreparedWindowsExecutionReasons = () => original(() => ({ ...native, terminateWindowsExecutionWork: undefined }))
    const incomplete = unpreparedUserSandbox(selected)!
    expect(await incomplete.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED', 'RESOURCE_UNVERIFIED'] })
    await expect(incomplete.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(work).not.toHaveBeenCalled()
  } finally {
    windows.unpreparedWindowsExecutionReasons = original
    Object.defineProperty(process, 'arch', arch)
    Object.defineProperty(process, 'platform', platform)
  }
})
