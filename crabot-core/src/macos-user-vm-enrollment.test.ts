import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initializeMacUserVm, macVmInitialization, macVmRegistrationSource } from './macos-user-vm-enrollment.js'
import { macVmFacility, macVmRecord, macVmRegistration } from './macos-user-vm-physical-owner.js'

const cleanup: (() => void)[] = []
afterEach(() => { vi.restoreAllMocks(); for (const fn of cleanup.splice(0).reverse()) fn() })
async function fixture(scope: 'user' | 'desktop' = 'user') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mac-install-vm-')))
  const dataDir = path.join(root, 'data'), installRoot = path.join(root, 'install')
  for (const dir of [root, dataDir, installRoot]) { if (dir !== root) fs.mkdirSync(dir); fs.chmodSync(dir, 0o700) }
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const coreRoot = path.join(installRoot, 'core'), registrationDir = scope === 'desktop' ? path.join(root, 'desktop-registration') : installRoot
  if (scope === 'desktop') fs.mkdirSync(registrationDir, { mode: 0o700 })
  const { writeMacGuestSeed } = await import('../../scripts/lib/__tests__/macos-vm-guest-seed.fixture.mjs')
  const { seal, disk } = await writeMacGuestSeed(coreRoot)
  const selection = { dataDir, coreRoot, installRoot, registrationDir, scope, releaseId: seal, assertCurrent() {} }
  const registration = path.join(registrationDir, macVmRegistration), source = path.join(registrationDir, macVmRegistrationSource)
  const facility = path.join(dataDir, macVmFacility), job = path.join(dataDir, macVmInitialization)
  return { selection, registration, source, facility, job, disk }
}
describe.skipIf(process.platform !== 'darwin')('original macOS VM installation preparation', () => {
  it.each(['user', 'desktop'] as const)('publishes the original disk once from the %s installation', async scope => {
    const f = await fixture(scope), first = (await initializeMacUserVm(f.selection, true))!
    expect(first.binding.owner_uid).toBe(process.getuid!())
    const file = path.join(f.facility, 'disk.raw'), stat = fs.statSync(file, { bigint: true })
    expect(fs.readFileSync(file)).toEqual(f.disk)
    expect(stat.mode & 0o777n).toBe(0o600n)
    expect(JSON.parse(fs.readFileSync(f.job, 'utf8')).first_disk).toMatchObject({ bytes: f.disk.length, inode: String(stat.ino), device: String(stat.dev) })
    expect(fs.readdirSync(f.facility).sort()).toEqual(['disk.raw', 'terminal-0', 'terminal-1', 'vm-owner.json', 'writer'])
    expect(JSON.parse(fs.readFileSync(path.join(f.facility, macVmRecord), 'utf8'))).toEqual({ version: 1, binding: first.binding, original: null, physical_outcome: null })
    const entry = fs.statSync(f.registration)
    expect(await initializeMacUserVm(f.selection, false)).toEqual(first)
    expect(fs.statSync(f.registration).ino).toBe(entry.ino)
    expect(fs.lstatSync(f.registration).nlink).toBe(1)
    expect(fs.existsSync(f.source)).toBe(false)
  })
  it('resumes the original UUID and no-replace publication after a real interruption before registration', async () => {
    const f = await fixture(), native = require('../../scripts/lib/process-identity.cjs')
    const failed = vi.spyOn(native, 'renameFileNoReplace').mockImplementationOnce(() => { throw Error('interrupted') })
    await expect(initializeMacUserVm(f.selection, true)).rejects.toThrow()
    expect(failed).toHaveBeenCalledOnce()
    const original = JSON.parse(fs.readFileSync(f.job, 'utf8'))
    expect(fs.existsSync(f.registration)).toBe(false)
    expect((await initializeMacUserVm(f.selection, false))?.binding.installation_id).toBe(original.binding.installation_id)
  })
  it('keeps the same pending job without creating a disk when the full logical size exceeds available space', async () => {
    const f = await fixture(), measured = fs.statfsSync(f.selection.dataDir, { bigint: true })
    const low = vi.spyOn(fs, 'statfsSync').mockReturnValue({ ...measured, bavail: 0n })
    await expect(initializeMacUserVm(f.selection, true)).rejects.toMatchObject({ code: 'ENOSPC' })
    low.mockRestore()
    const pending = JSON.parse(fs.readFileSync(f.job, 'utf8'))
    expect(pending.first_disk).toBeNull()
    expect(fs.existsSync(path.join(f.selection.dataDir, '.macos-user-vm-preparing', 'disk.raw'))).toBe(false)
    expect(fs.existsSync(f.registration)).toBe(false)
    expect((await initializeMacUserVm(f.selection, false))?.binding.installation_id).toBe(pending.binding.installation_id)
    expect(fs.readFileSync(path.join(f.facility, 'disk.raw'))).toEqual(f.disk)
  })
  it('continues a partly written original only after checking its saved bytes', async () => {
    const f = await fixture(), staged = path.join(f.selection.dataDir, '.macos-user-vm-preparing', 'disk.raw')
    const write = fs.writeSync
    const interrupted = vi.spyOn(fs, 'writeSync').mockImplementation((fd, ...args) => {
      if (fs.existsSync(staged) && fs.fstatSync(fd).ino === fs.statSync(staged).ino && Buffer.isBuffer(args[0])) {
        write(fd, args[0], 0, 7, 0)
        throw Object.assign(Error('test interrupted disk write'), { code: 'ENOSPC' })
      }
      return write(fd, ...args)
    })
    await expect(initializeMacUserVm(f.selection, true)).rejects.toMatchObject({ code: 'ENOSPC' })
    interrupted.mockRestore()
    const prefix = fs.readFileSync(staged), pending = fs.readFileSync(f.job)
    const original = JSON.parse(pending.toString())
    expect(prefix).toEqual(f.disk.subarray(0, 7))
    expect(original.first_disk.inode).toBe(String(fs.statSync(staged).ino))
    fs.writeFileSync(staged, Buffer.alloc(7, 9))
    await expect(initializeMacUserVm(f.selection, false)).rejects.toThrow()
    expect(fs.readFileSync(staged)).toEqual(Buffer.alloc(7, 9))
    expect(fs.readFileSync(f.job)).toEqual(pending)
    fs.writeFileSync(staged, prefix)
    await initializeMacUserVm(f.selection, false)
    expect(String(fs.statSync(path.join(f.facility, 'disk.raw')).ino)).toBe(original.first_disk.inode)
    expect(fs.readFileSync(path.join(f.facility, 'disk.raw'))).toEqual(f.disk)
  })
  it.each(['replacement', 'contents', 'shorter'] as const)('keeps the complete unpublished original evidence when disk %s changed', async fault => {
    const f = await fixture(), native = require('../../scripts/lib/process-identity.cjs')
    vi.spyOn(native, 'renameFileNoReplace').mockImplementationOnce(() => { throw Error('before publication') })
    await expect(initializeMacUserVm(f.selection, true)).rejects.toThrow()
    const file = path.join(f.facility, 'disk.raw'), pending = fs.readFileSync(f.job)
    if (fault === 'replacement') { fs.renameSync(file, path.join(f.selection.dataDir, 'kept.raw')); fs.writeFileSync(file, f.disk, { mode: 0o600 }) }
    if (fault === 'contents') fs.writeFileSync(file, Buffer.alloc(f.disk.length, 11))
    if (fault === 'shorter') fs.truncateSync(file, 3)
    const saved = fs.readFileSync(file)
    await expect(initializeMacUserVm(f.selection, false)).rejects.toThrow()
    expect(fs.readFileSync(file)).toEqual(saved)
    expect(fs.readFileSync(f.job)).toEqual(pending)
    expect(fs.existsSync(f.registration)).toBe(false)
  })
  it.each(['user', 'desktop'] as const)('retains the written %s disk and its original registration on a release change', async scope => {
    const f = await fixture(scope), original = await initializeMacUserVm(f.selection, true)
    const file = path.join(f.facility, 'disk.raw'), ino = fs.statSync(file).ino, job = fs.readFileSync(f.job)
    const work = Buffer.alloc(f.disk.length, 42)
    fs.writeFileSync(file, work)
    const changed = { ...f.selection, releaseId: 'f'.repeat(64) }
    expect(await initializeMacUserVm(changed, false)).toEqual(original)
    expect(fs.readFileSync(file)).toEqual(work)
    expect(fs.statSync(file).ino).toBe(ino)
    fs.renameSync(file, file + '.original')
    fs.writeFileSync(file, work, { mode: 0o600 })
    await expect(initializeMacUserVm(changed, false)).rejects.toThrow()
    expect(fs.readFileSync(f.job)).toEqual(job)
    expect(fs.readFileSync(file + '.original')).toEqual(work)
  })
  it('does not manufacture an original for a legacy candidate without proven first-disk identity', async () => {
    const f = await fixture()
    await initializeMacUserVm(f.selection, true)
    const file = path.join(f.facility, 'disk.raw'), prior = JSON.parse(fs.readFileSync(f.job, 'utf8'))
    delete prior.first_disk
    fs.writeFileSync(f.job, JSON.stringify(prior))
    fs.renameSync(file, file + '.retained')
    await expect(initializeMacUserVm(f.selection, false)).rejects.toThrow()
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(file + '.retained')).toEqual(f.disk)
    expect(JSON.parse(fs.readFileSync(f.job, 'utf8'))).toEqual(prior)
  })
  it.each(['lost-source', 'replaced-source', 'replaced-directory'] as const)('keeps an interrupted %s unchanged', async change => {
    const f = await fixture(), native = require('../../scripts/lib/process-identity.cjs')
    vi.spyOn(native, 'renameFileNoReplace').mockImplementationOnce(() => { throw Error('interrupted') })
    await expect(initializeMacUserVm(f.selection, true)).rejects.toThrow()
    const job = fs.readFileSync(f.job)
    if (change === 'replaced-directory') {
      fs.renameSync(f.facility, f.facility + '.original'); fs.mkdirSync(f.facility, { mode: 0o700 })
    } else {
      fs.renameSync(f.source, f.source + '.original')
      if (change === 'replaced-source') fs.copyFileSync(f.source + '.original', f.source)
    }
    await expect(initializeMacUserVm(f.selection, true)).rejects.toThrow()
    expect(fs.readFileSync(f.job)).toEqual(job)
    expect(fs.existsSync(f.registration)).toBe(false)
  })
  it('does not issue an identity for an unverified existing installation or restore a missing published registration', async () => {
    const f = await fixture()
    expect(await initializeMacUserVm(f.selection, false)).toBeUndefined()
    expect(fs.existsSync(f.job)).toBe(false)
    await initializeMacUserVm(f.selection, true)
    const record = fs.readFileSync(path.join(f.facility, macVmRecord))
    fs.unlinkSync(f.registration)
    await expect(initializeMacUserVm(f.selection, false)).rejects.toThrow()
    expect(fs.readFileSync(path.join(f.facility, macVmRecord))).toEqual(record)
    expect(fs.existsSync(f.registration)).toBe(false)
  })
  it('keeps a confirmed registration and a missing or damaged owner record for original repair', async () => {
    const f = await fixture()
    await initializeMacUserVm(f.selection, true)
    const registration = fs.readFileSync(f.registration), owner = path.join(f.facility, macVmRecord)
    fs.unlinkSync(owner)
    await expect(initializeMacUserVm(f.selection, false)).rejects.toThrow()
    expect(fs.existsSync(owner)).toBe(false)
    fs.writeFileSync(owner, 'damaged', { mode: 0o600 })
    await expect(initializeMacUserVm(f.selection, false)).rejects.toThrow()
    expect(fs.readFileSync(owner, 'utf8')).toBe('damaged')
    expect(fs.readFileSync(f.registration)).toEqual(registration)
  })
  it('resumes a known prepublication empty facility after an interrupted owner-record write', async () => {
    const f = await fixture(), original = fs.openSync
    const interrupted = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (typeof args[0] === 'string' && args[0].endsWith('/' + macVmRecord + '.tmp')) throw Error('interrupted owner write')
      return original(...args)
    })
    await expect(initializeMacUserVm(f.selection, true)).rejects.toThrow()
    interrupted.mockRestore()
    const job = JSON.parse(fs.readFileSync(f.job, 'utf8'))
    expect(job.registration_source).toBeNull()
    const temporary = path.join(f.selection.dataDir, '.macos-user-vm-preparing', macVmRecord + '.tmp')
    fs.writeFileSync(temporary, '{"version":', { mode: 0o600 })
    expect((await initializeMacUserVm(f.selection, false))?.binding.installation_id).toBe(job.binding.installation_id)
    expect(fs.existsSync(path.join(f.facility, macVmRecord + '.tmp'))).toBe(false)
  })
  it('retains an earlier-boot unfinished job without a persistent identity even when its device number still matches', async () => {
    const f = await fixture(), native = require('../../scripts/lib/process-identity.cjs')
    vi.spyOn(native, 'renameFileNoReplace').mockImplementationOnce(() => { throw Error('interrupted') })
    await expect(initializeMacUserVm(f.selection, true)).rejects.toThrow()
    const job = JSON.parse(fs.readFileSync(f.job, 'utf8'))
    job.host_boot_id = randomUUID()
    job.registration_source.persistent = null
    fs.writeFileSync(f.job, JSON.stringify(job))
    await expect(initializeMacUserVm(f.selection, false)).rejects.toThrow()
    expect(fs.existsSync(f.source)).toBe(true)
    expect(fs.existsSync(f.registration)).toBe(false)
  })
})
