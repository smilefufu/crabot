import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initializeMacUserVm, macVmInitialization, macVmRegistrationSource } from './macos-user-vm-enrollment.js'
import { macVmFacility, macVmRecord, macVmRegistration } from './macos-user-vm-physical-owner.js'

const cleanup: (() => void)[] = []
afterEach(() => { vi.restoreAllMocks(); for (const fn of cleanup.splice(0).reverse()) fn() })
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mac-install-vm-')))
  const dataDir = path.join(root, 'data'), installRoot = path.join(root, 'install')
  for (const dir of [root, dataDir, installRoot]) { if (dir !== root) fs.mkdirSync(dir); fs.chmodSync(dir, 0o700) }
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const selection = { dataDir, installRoot, registrationDir: installRoot, scope: 'user' as const, releaseId: '1'.repeat(64), assertCurrent() {} }
  const registration = path.join(installRoot, macVmRegistration), source = path.join(installRoot, macVmRegistrationSource)
  const facility = path.join(dataDir, macVmFacility), job = path.join(dataDir, macVmInitialization)
  return { selection, registration, source, facility, job }
}
describe.skipIf(process.platform !== 'darwin')('original macOS VM installation preparation', () => {
  it('publishes once, with the same private facility, owner and two bounded empty terminal objects', () => {
    const f = fixture(), first = initializeMacUserVm(f.selection, true)!
    expect(first.binding.owner_uid).toBe(process.getuid!())
    expect(fs.readdirSync(f.facility).sort()).toEqual(['terminal-0', 'terminal-1', 'vm-owner.json', 'writer'])
    expect(JSON.parse(fs.readFileSync(path.join(f.facility, macVmRecord), 'utf8'))).toEqual({ version: 1, binding: first.binding, original: null, physical_outcome: null })
    const entry = fs.statSync(f.registration)
    expect(initializeMacUserVm(f.selection, false)).toEqual(first)
    expect(fs.statSync(f.registration).ino).toBe(entry.ino)
    expect(fs.lstatSync(f.registration).nlink).toBe(1)
    expect(fs.existsSync(f.source)).toBe(false)
  })
  it('resumes the original UUID and no-replace publication after a real interruption before registration', () => {
    const f = fixture(), native = require('../../scripts/lib/process-identity.cjs')
    const failed = vi.spyOn(native, 'renameFileNoReplace').mockImplementationOnce(() => { throw Error('interrupted') })
    expect(() => initializeMacUserVm(f.selection, true)).toThrow()
    expect(failed).toHaveBeenCalledOnce()
    const original = JSON.parse(fs.readFileSync(f.job, 'utf8'))
    expect(fs.existsSync(f.registration)).toBe(false)
    expect(initializeMacUserVm(f.selection, false)?.binding.installation_id).toBe(original.binding.installation_id)
  })
  it.each(['lost-source', 'replaced-source', 'replaced-directory'] as const)('keeps an interrupted %s unchanged', change => {
    const f = fixture(), native = require('../../scripts/lib/process-identity.cjs')
    vi.spyOn(native, 'renameFileNoReplace').mockImplementationOnce(() => { throw Error('interrupted') })
    expect(() => initializeMacUserVm(f.selection, true)).toThrow()
    const job = fs.readFileSync(f.job)
    if (change === 'replaced-directory') {
      fs.renameSync(f.facility, f.facility + '.original'); fs.mkdirSync(f.facility, { mode: 0o700 })
    } else {
      fs.renameSync(f.source, f.source + '.original')
      if (change === 'replaced-source') fs.copyFileSync(f.source + '.original', f.source)
    }
    expect(() => initializeMacUserVm(f.selection, true)).toThrow()
    expect(fs.readFileSync(f.job)).toEqual(job)
    expect(fs.existsSync(f.registration)).toBe(false)
  })
  it('does not issue an identity for an unverified existing installation or restore a missing published registration', () => {
    const f = fixture()
    expect(initializeMacUserVm(f.selection, false)).toBeUndefined()
    expect(fs.existsSync(f.job)).toBe(false)
    initializeMacUserVm(f.selection, true)
    const record = fs.readFileSync(path.join(f.facility, macVmRecord))
    fs.unlinkSync(f.registration)
    expect(() => initializeMacUserVm(f.selection, false)).toThrow()
    expect(fs.readFileSync(path.join(f.facility, macVmRecord))).toEqual(record)
    expect(fs.existsSync(f.registration)).toBe(false)
  })
  it('keeps a confirmed registration and a missing or damaged owner record for original repair', () => {
    const f = fixture()
    initializeMacUserVm(f.selection, true)
    const registration = fs.readFileSync(f.registration), owner = path.join(f.facility, macVmRecord)
    fs.unlinkSync(owner)
    expect(() => initializeMacUserVm(f.selection, false)).toThrow()
    expect(fs.existsSync(owner)).toBe(false)
    fs.writeFileSync(owner, 'damaged', { mode: 0o600 })
    expect(() => initializeMacUserVm(f.selection, false)).toThrow()
    expect(fs.readFileSync(owner, 'utf8')).toBe('damaged')
    expect(fs.readFileSync(f.registration)).toEqual(registration)
  })
  it('resumes a known prepublication empty facility after an interrupted owner-record write', () => {
    const f = fixture(), original = fs.openSync
    const interrupted = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (typeof args[0] === 'string' && args[0].endsWith('/' + macVmRecord + '.tmp')) throw Error('interrupted owner write')
      return original(...args)
    })
    expect(() => initializeMacUserVm(f.selection, true)).toThrow()
    interrupted.mockRestore()
    const job = JSON.parse(fs.readFileSync(f.job, 'utf8'))
    expect(job.registration_source).toBeNull()
    const temporary = path.join(f.selection.dataDir, '.macos-user-vm-preparing', macVmRecord + '.tmp')
    fs.writeFileSync(temporary, '{"version":', { mode: 0o600 })
    expect(initializeMacUserVm(f.selection, false)?.binding.installation_id).toBe(job.binding.installation_id)
    expect(fs.existsSync(path.join(f.facility, macVmRecord + '.tmp'))).toBe(false)
  })
  it('retains an earlier-boot unfinished job without a persistent identity even when its device number still matches', () => {
    const f = fixture(), native = require('../../scripts/lib/process-identity.cjs')
    vi.spyOn(native, 'renameFileNoReplace').mockImplementationOnce(() => { throw Error('interrupted') })
    expect(() => initializeMacUserVm(f.selection, true)).toThrow()
    const job = JSON.parse(fs.readFileSync(f.job, 'utf8'))
    job.host_boot_id = randomUUID()
    job.registration_source.persistent = null
    fs.writeFileSync(f.job, JSON.stringify(job))
    expect(() => initializeMacUserVm(f.selection, false)).toThrow()
    expect(fs.existsSync(f.source)).toBe(true)
    expect(fs.existsSync(f.registration)).toBe(false)
  })
})
