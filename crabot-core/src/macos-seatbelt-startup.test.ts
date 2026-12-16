import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { unpreparedUserSandbox } from './user-sandbox-startup.js'

const darwin = it.skipIf(process.platform !== 'darwin')

darwin('only binds the current managed Mac Core, and never treats a verified installation as permission for work', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-seatbelt-core-')))
  const digest = 'a'.repeat(64), generation = '12345678-0000-4000-8000-000000000001'
  const core = path.join(root, 'releases', digest), data = path.join(root, 'data')
  fs.mkdirSync(core, { recursive: true })
  fs.mkdirSync(data, { mode: 0o700 })
  fs.writeFileSync(path.join(root, 'cli-installation.json'), JSON.stringify({ schema_version: 1, scope: 'user', launcher_sha256: 'b'.repeat(64) }))
  fs.writeFileSync(path.join(root, 'current-core'), digest + '\n')
  fs.writeFileSync(path.join(core, 'core-release.json'), JSON.stringify({ schema_version: 1, inventory_sha256: digest, version: '1.2.3' }))
  fs.writeFileSync(path.join(data, 'cli-managed.json'), JSON.stringify({ schema_version: 1, install_root: root, data_dir: data }), { mode: 0o600 })
  const inputs = require('../../scripts/lib/macos-seatbelt-material.cjs')
  try {
    const bind = vi.fn().mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ selected: { coreGeneration: generation }, budget: { work_slots: 1 } })
      .mockRejectedValueOnce(new Error('unverified current Core'))
    const physical = vi.spyOn(inputs, 'readMacWorkInstallation').mockImplementation(bind)
    vi.spyOn(inputs, 'unpreparedMacReason').mockReturnValue('RESOURCE_UNVERIFIED')
    const gate = unpreparedUserSandbox(core, data)!
    expect(await gate.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['RESOURCE_UNVERIFIED'] })
    expect(physical).not.toHaveBeenCalled()
    expect(await gate.bindMacInstallation!(generation)).toBeUndefined()
    expect(await gate.observe()).toMatchObject({ reason_codes: ['RESOURCE_UNVERIFIED'] })
    const second = unpreparedUserSandbox(core, data)!
    expect((await second.bindMacInstallation!(generation))?.selected.coreGeneration).toBe(generation)
    expect(physical).toHaveBeenLastCalledWith(core, data, generation)
    expect(await second.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] })
    await expect(second.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    const rejected = unpreparedUserSandbox(core, data)!
    expect(await rejected.bindMacInstallation!(generation)).toBeUndefined()
    expect(await rejected.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] })
    expect(fs.readdirSync(data)).toEqual(['cli-managed.json'])
  } finally {
    vi.restoreAllMocks()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
