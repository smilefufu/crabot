import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { enrollMacSeatbeltAccount, openRegisteredMacLedger } from './macos-seatbelt-enrollment.js'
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
  const selected = { installRoot: root, dataDir: data, registrationDir: root, scope: 'user' as const, releaseId: digest,
    coreGeneration: generation, assertCurrent() {} }
  const capacity = { memory_bytes: 65536, pids: 4 }
  const installed = { selected, budget: { capacity }, programs: { assertCurrent() {} } }
  const read = () => openRegisteredMacLedger({ ...selected, coreGeneration: randomUUID() }, capacity)
  let close: (() => void) | undefined
  try {
    const bind = vi.fn().mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(installed)
      .mockRejectedValueOnce(new Error('unverified current Core'))
    const physical = vi.spyOn(inputs, 'readMacWorkInstallation').mockImplementation(bind)
    vi.spyOn(inputs, 'unpreparedMacReason').mockReturnValue('RESOURCE_UNVERIFIED')
    const gate = unpreparedUserSandbox(core, data)!
    expect(await gate.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['RESOURCE_UNVERIFIED'] })
    expect(physical).not.toHaveBeenCalled()
    expect(await gate.bindMacInstallation!(generation)).toBeUndefined()
    expect(await gate.observe()).toMatchObject({ reason_codes: ['RESOURCE_UNVERIFIED', 'STORAGE_UNAVAILABLE'] })
    // This selected release has no private original registration. Loading the file path or a budget cannot open an account.
    const second = unpreparedUserSandbox(core, data)!
    expect(await second.bindMacInstallation!(generation)).toBeUndefined()
    expect(physical).toHaveBeenLastCalledWith(core, data, generation)
    expect(await second.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['STORAGE_UNAVAILABLE'] })
    await expect(second.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    const rejected = unpreparedUserSandbox(core, data)!
    expect(await rejected.bindMacInstallation!(generation)).toBeUndefined()
    expect(await rejected.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] })
    expect(fs.readdirSync(data)).toEqual(['cli-managed.json'])

    // The installation authority and qualified budget are test inputs. Enrollment, both writer locks,
    // the held commitment, automatic recheck and final release use the real private files.
    enrollMacSeatbeltAccount(selected, true)
    bind.mockResolvedValue(undefined)
    const checkOnly = async () => {
      const gate = unpreparedUserSandbox(core, data)!
      expect(await gate.bindMacInstallation!(generation)).toBeUndefined()
      return (await gate.observe()).reason_codes
    }
    const registered = path.join(root, 'macos-native-installation.json')
    const writer = path.join(data, 'macos-native-work', 'writer'), priorWriter = writer + '.original'
    const before = [registered, writer].map(file => fs.statSync(file).ino)
    expect(await checkOnly()).toEqual(['RESOURCE_UNVERIFIED'])
    fs.renameSync(writer, priorWriter)
    fs.copyFileSync(priorWriter, writer)
    expect(await checkOnly()).toEqual(['RESOURCE_UNVERIFIED', 'STORAGE_UNAVAILABLE'])
    fs.unlinkSync(writer)
    fs.renameSync(priorWriter, writer)
    expect(await checkOnly()).toEqual(['RESOURCE_UNVERIFIED'])
    expect([registered, writer].map(file => fs.statSync(file).ino)).toEqual(before)
    const prior = read()
    try { expect(prior.reserve('not-issued', { memory_bytes: 1, pids: 1 }).status).toBe('reserved') }
    finally { prior.close() }
    const directory = path.join(data, 'macos-native-work')
    const [original] = JSON.parse(fs.readFileSync(path.join(directory, 'native-work-bindings.json'), 'utf8'))
    const receipt = path.join(directory, original.domain_id + '.receipt')
    fs.writeFileSync(receipt, 'unverified receipt\n', { mode: 0o600, flag: 'wx' })
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    bind.mockResolvedValue(installed)
    const next = unpreparedUserSandbox(core, data)!
    close = next.closeMacAccount
    const work = await next.bindMacInstallation!(generation)
    const instance = createHash('sha256').update(String(process.getuid!()) + '\0' + data).digest('hex')
    expect(work?.owner).toEqual({ instance_id: instance, runtime_id: generation })
    expect(work?.shell.open).toBeTypeOf('function')
    expect(() => read()).toThrow()
    expect(await next.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED', 'PRIOR_RUNTIME_UNSETTLED'] })
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'resource-commitments.json'), 'utf8')).commitments).toHaveLength(1)
    fs.unlinkSync(receipt)
    vi.advanceTimersToNextTimer()
    expect(await next.observe()).toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] })
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'resource-commitments.json'), 'utf8')).commitments).toHaveLength(0)
    await expect(next.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    close!()
    const reopened = read()
    try { expect(reopened.recover()).toEqual({ returned: 0, held: 0 }) }
    finally { reopened.close() }
  } finally {
    close?.()
    vi.useRealTimers()
    vi.restoreAllMocks()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
