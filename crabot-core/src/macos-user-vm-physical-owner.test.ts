import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MacUserVmOwnerRecord } from './macos-user-vm-types.js'
import { MacUserVmPhysicalOwner, macVmFacility, macVmHostBoot, macVmRecord, macVmRegistration, macVmWriter } from './macos-user-vm-physical-owner.js'
import { isMacUserVmOwnerRecord, macVmInitialization } from './macos-user-vm-record.js'
import { retainMacUserVmOwner } from './macos-user-vm-startup.js'
import { initializeMacUserVm } from './macos-user-vm-enrollment.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close() })
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mac-vm-record-')))
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const build = require('../../scripts/lib/native-build.cjs'), source = path.resolve(__dirname, '../..')
  const bin = require(build.resolveNative(source))
  const uid = process.getuid!(), install = path.join(root, 'install'), data = path.join(root, 'data')
  const facility = path.join(data, macVmFacility), disk = path.join(facility, 'disk.raw'), terminal = path.join(facility, 'terminal-0')
  for (const directory of [install, data, facility]) fs.mkdirSync(directory, { mode: 0o700 })
  for (const name of [disk, terminal, path.join(facility, macVmWriter)]) fs.writeFileSync(name, name === disk ? 'disk' : '', { flag: 'wx', mode: 0o600 })
  const id = (name: string) => {
    const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try { return bin.inspectMacVmOriginal(fd) } finally { fs.closeSync(fd) }
  }
  const boot = macVmHostBoot(), installation = randomUUID(), generation = randomUUID(), nativeExe = build.resolveMacUserSandboxVm(source)
  const binding = { installation_id: installation, owner_uid: uid,
    instance_id: createHash('sha256').update(String(uid) + '\0' + data).digest('hex'), install_scope: 'user' as const,
    install_root: install, data_dir: data, machine_binding_sha256: bin.macVmMachineBinding(installation),
    install_identity: id(install), data_identity: id(data), facility_identity: id(facility), writer_identity: id(path.join(facility, macVmWriter)) }
  const core = { owner: String(uid), pid: 2001, parent: 1999, started: '1700000000:1', executable: fs.realpathSync(process.execPath) }
  const prior: MacUserVmOwnerRecord = { version: 1, binding, physical_outcome: 'held', original: {
    vm_id: randomUUID(), host_boot_id: boot, core_generation: generation, core, selected_core_id: '1'.repeat(64),
    native_executable: nativeExe, native_sha256: createHash('sha256').update(fs.readFileSync(nativeExe)).digest('hex'), kernel_sha256: '3'.repeat(64), initrd_sha256: '4'.repeat(64),
    cpu_count: 1, memory_bytes: 1073741824, disk: { ...id(disk), bytes: 4 }, terminal: id(terminal),
    native: { ...core, pid: 2002, parent: core.pid, started: '1700000000:2', executable: nativeExe } } }
  const store = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 })
  const enrollment = path.join(install, macVmRegistration), record = path.join(facility, macVmRecord)
  store(enrollment, { version: 1, binding }); store(record, prior)
  const job = path.join(data, macVmInitialization)
  store(job, { version: 1, binding, host_boot_id: boot, release_id: '1'.repeat(64),
    registration_source: id(enrollment), first_disk: { ...id(disk), bytes: 4 } })
  let current = true
  const selected = { scope: 'user' as const, dataDir: data, registrationDir: install, installRoot: install, coreRoot: path.resolve(__dirname, '../..'),
    releaseId: '1'.repeat(64), node: core.executable, coreGeneration: generation, assertCurrent() { if (!current) throw Error('stale selected installation') } }
  return { prior, store, selected, record, disk, terminal, enrollment, job, facility, revoke() { current = false }, open() {
    const owner = new MacUserVmPhysicalOwner(selected); cleanups.push(() => owner.close()); return owner
  } }
}
describe.skipIf(process.platform !== 'darwin')('macOS original VM reservations', () => {
  it('retains the verified current installation writer until this managed Core stops, without taking over a prior VM', async () => {
    const f = fixture()
    f.store(f.record, { ...f.prior, original: null, physical_outcome: null })
    const result = retainMacUserVmOwner(f.selected)
    expect(result.reason).toBeUndefined()
    const physical = result.owner!
    cleanups.push(() => physical.close())
    const addon = require('../../scripts/lib/native-build.cjs').resolveNative(f.selected.coreRoot)
    const otherProcessCanLock = () => execFileSync(process.execPath, ['-e', `
      const fs = require('node:fs'), [addon, writer] = process.argv.slice(1)
      const fd = fs.openSync(writer, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW)
      try { process.stdout.write(String(require(addon).lockMacVmWriter(fd))) }
      finally { fs.closeSync(fd) }
    `, addon, path.join(f.facility, macVmWriter)], { encoding: 'utf8', timeout: 3000, maxBuffer: 512, env: { PATH: '/usr/bin:/bin' } }) === 'true'
    expect(otherProcessCanLock()).toBe(false)
    expect(physical.currentWork()).toBeUndefined()
    await physical.closeForCore()
    expect(otherProcessCanLock()).toBe(true)
    const next = f.open()
    expect(next.read().physical_outcome).toBeNull()
    expect(next.currentWork()).toBeUndefined()
  })

  it('cannot adopt the transport or the allowance of a previous VM from its on-disk record', async () => {
    const f = fixture(), physical = f.open()
    expect(physical.currentWork()).toBeUndefined()
    await physical.closeForCore()
    expect(JSON.parse(fs.readFileSync(f.record, 'utf8'))).toEqual(f.prior)
  })

  it('holds the original writer through a pending profile check, rejecting further launches and closing without a reservation', async () => {
    const f = fixture(), owner = f.open(), initial = { ...f.prior, original: null, physical_outcome: null }
    f.store(f.record, initial)
    const fds = [fs.openSync(f.disk, 'r'), fs.openSync(f.disk, 'r'), fs.openSync(f.disk, 'r+'), fs.openSync(f.terminal, 'r+')] as const
    const profile = { vm_id: randomUUID(), cpu_count: 1, memory_bytes: 1024 ** 3,
      kernel_sha256: '3'.repeat(64), initrd_sha256: '4'.repeat(64) }
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    try {
      const first = owner.launchQualified(profile, fds, () => pending)
      const stopping = owner.closeForCore()
      expect(owner.closeForCore()).toBe(stopping)
      expect(() => f.open()).toThrow()
      expect(owner.currentWork()).toBeUndefined()
      await expect(owner.launchQualified(profile, fds, () => pending)).rejects.toMatchObject({ code: 'NOT_READY' })
      release()
      await expect(first).rejects.toMatchObject({ code: 'NOT_READY' })
      await stopping
      expect(f.open().read()).toEqual(initial)
    } finally { release(); for (const fd of fds) fs.closeSync(fd) }
  })

  it('rejects an unqualified signed program before it reserves the original disk or launches a VM', async () => {
    const f = fixture(), owner = f.open(), before = owner.read()
    const build = require('../../scripts/lib/native-build.cjs')
    const program = '/usr/bin/true', sha256 = createHash('sha256').update(fs.readFileSync(program)).digest('hex')
    const inspect = vi.spyOn(build, 'inspectMacUserSandboxVm').mockReturnValue({ program, sha256 })
    const reserve = vi.spyOn(owner, 'reserve').mockImplementation(() => { throw Error('unexpected reservation') })
    try {
      await expect(owner.launchQualified({ vm_id: randomUUID(), cpu_count: 1, memory_bytes: 1024 ** 3,
        kernel_sha256: '3'.repeat(64), initrd_sha256: '4'.repeat(64) }, [3, 4, 5, 6], async () => {}))
        .rejects.toMatchObject({ code: 'CRABOT_NATIVE_PREPARATION' })
      expect(reserve).not.toHaveBeenCalled()
      expect(owner.read()).toEqual(before)
    } finally { reserve.mockRestore(); inspect.mockRestore() }
  })
  it.each(['closed', 'changed', 'directory', 'empty', 'unlinked', 'write-only', 'group-writable',
    'other-kernel', 'other-initrd', 'wrong-digest', 'previous-held', 'profile-lost', 'valid'] as const)('checks %s boot material before recording the reservation', async fault => {
    const f = fixture(), initial = fault === 'previous-held' ? f.prior : { ...f.prior, original: null, physical_outcome: null }
    f.store(f.record, initial)
    const core = path.join(f.selected.installRoot, 'release'), dir = path.join(core, 'crabot-native/build/Release')
    const { writeMacGuestSeed } = await import('../../scripts/lib/__tests__/macos-vm-guest-seed.fixture.mjs')
    const { dir: seed } = await writeMacGuestSeed(path.join(f.selected.installRoot, 'seed'))
    fs.cpSync(seed, dir, { recursive: true })
    const installed = path.dirname(require('../../scripts/lib/native-build.cjs').resolveMacUserSandboxVm(f.selected.coreRoot))
    for (const name of ['crabot-user-sandbox-vm', 'native-build.json', 'macos-user-vm-build.json']) {
      fs.copyFileSync(path.join(installed, name), path.join(dir, name))
    }
    const { writeCoreRelease } = await import('../../scripts/lib/core-release.mjs')
    await writeCoreRelease(core, { schema_version: 1, version: '1.0.0', platform: 'darwin', arch: process.arch,
      commit: 'a'.repeat(40), source_dirty: false })
    f.selected.coreRoot = core
    f.selected.releaseId = JSON.parse(fs.readFileSync(path.join(core, 'core-release.json'), 'utf8')).inventory_sha256
    const owner = f.open()
    const boot = path.join(fault === 'other-kernel' ? seed : dir, 'guest-kernel.bin')
    const initrd = path.join(fault === 'other-initrd' ? seed : dir, 'guest-initrd.bin')
    if (fault === 'empty') fs.truncateSync(initrd, 0)
    if (fault === 'group-writable') fs.chmodSync(initrd, 0o620)
    const fds: [number, number, number, number] = [fs.openSync(boot, 'r'), fs.openSync(fault === 'directory' ? f.facility : initrd, fault === 'write-only' ? 'a' : 'r'),
      fs.openSync(f.disk, 'r+'), fs.openSync(f.terminal, 'r+')]
    if (fault === 'unlinked') fs.unlinkSync(initrd)
    const profile = { vm_id: randomUUID(), cpu_count: 1, memory_bytes: 1024 ** 3,
      kernel_sha256: createHash('sha256').update('kernel').digest('hex'), initrd_sha256: createHash('sha256').update('initrd').digest('hex') }
    if (fault === 'wrong-digest') profile.initrd_sha256 = 'f'.repeat(64)
    const reserve = owner.reserve.bind(owner), stopBeforeSpawn = Error('test stopped before VMM spawn')
    const observed = vi.spyOn(owner, 'reserve').mockImplementation((...args) => { reserve(...args); throw stopBeforeSpawn })
    const media = vi.spyOn(require('../../scripts/lib/macos-vm-guest-materials.cjs'), 'openMacUserVmGuestMaterials')
    const lost = Error('original resource profile is no longer available')
    let closed = false
    try {
      const attempt = owner.launchQualified(profile, fds, async () => {
        if (fault === 'profile-lost' && media.mock.calls.length) throw lost
        if (fault === 'closed' && !closed) { fs.closeSync(fds[0]); closed = true }
        if (fault === 'changed') fs.writeFileSync(boot, 'edited')
      })
      if (fault === 'valid') {
        await expect(attempt).rejects.toBe(stopBeforeSpawn)
        expect(owner.read()).toMatchObject({ physical_outcome: 'held', original: { vm_id: profile.vm_id, native: null } })
      } else {
        if (fault === 'profile-lost') {
          await expect(attempt).rejects.toBe(lost)
          const opened = await media.mock.results[0].value
          for (const fd of [opened.kernelFd, opened.initrdFd]) {
            expect(() => fs.fstatSync(fd)).toThrowError(expect.objectContaining({ code: 'EBADF' }))
          }
          expect(fs.fstatSync(fds[0]).isFile()).toBe(true)
        } else if (fault === 'other-kernel' || fault === 'other-initrd' || fault === 'wrong-digest' || fault === 'previous-held') {
          await expect(attempt).rejects.toMatchObject({ code: 'NOT_READY' })
          if (fault === 'previous-held') expect(media).not.toHaveBeenCalled()
        } else {
          const label = fault === 'closed' || fault === 'changed' ? 'Linux 内核' : '启动映像'
          await expect(attempt).rejects.toMatchObject({ code: 'NOT_READY', message: expect.stringContaining(label) })
        }
        expect(observed).not.toHaveBeenCalled()
        expect(owner.read()).toEqual(initial)
      }
    } finally {
      media.mockRestore(); observed.mockRestore()
      for (const fd of closed ? fds.slice(1) : fds) fs.closeSync(fd)
    }
  })

  it('durably reserves the current Core and exact original files before allowing any native identity', () => {
    const f = fixture()
    f.store(f.record, { ...f.prior, original: null, physical_outcome: null })
    const owner = f.open(), disk = fs.openSync(f.disk, 'r+'), terminal = fs.openSync(f.terminal, 'r+')
    const profile = { vm_id: randomUUID(), cpu_count: 1, memory_bytes: 1024 ** 3, kernel_sha256: '3'.repeat(64), initrd_sha256: '4'.repeat(64) }
    try {
      owner.reserve(profile, disk, terminal)
      expect(owner.read()).toMatchObject({ physical_outcome: 'held', original: { ...profile, native: null,
        core: { pid: process.pid, executable: fs.realpathSync(process.execPath) }, disk: { bytes: 4 } } })
      expect(() => owner.reserve(profile, disk, terminal)).toThrow()
      expect(() => owner.bindOriginal({ vm_id: profile.vm_id, subject: { pid: process.pid, owner_uid: process.getuid!(),
        parent_started: '1:0', parent_pid: process.pid }, terminal: f.prior.original!.terminal, started: '1:0', host_boot_id: macVmHostBoot() })).toThrow()
      expect(owner.read().original!.native).toBeNull()
    } finally { fs.closeSync(terminal); fs.closeSync(disk) }
  })
  it.each(['replacement', 'size', 'registration', 'binding', 'unknown-boot', 'legacy', 'missing-job'] as const)(
    'rejects a first reservation with an unverified %s before charging any host budget', fault => {
      const f = fixture(), initial = { ...f.prior, original: null, physical_outcome: null }
      f.store(f.record, initial)
      const job = JSON.parse(fs.readFileSync(f.job, 'utf8'))
      if (fault === 'replacement') { fs.renameSync(f.disk, f.disk + '.kept'); fs.writeFileSync(f.disk, 'disk', { mode: 0o600 }) }
      if (fault === 'size') fs.truncateSync(f.disk, 3)
      if (fault === 'registration') { fs.renameSync(f.enrollment, f.enrollment + '.kept'); fs.copyFileSync(f.enrollment + '.kept', f.enrollment) }
      if (fault === 'binding') job.binding.installation_id = randomUUID()
      if (fault === 'unknown-boot') { job.host_boot_id = randomUUID(); job.first_disk.persistent = null }
      if (fault === 'legacy') delete job.first_disk
      if (fault === 'missing-job') fs.unlinkSync(f.job)
      else f.store(f.job, job)
      const owner = f.open(), disk = fs.openSync(f.disk, 'r+'), terminal = fs.openSync(f.terminal, 'r+')
      const bytes = fs.readFileSync(f.record)
      try {
        expect(() => owner.reserve({ vm_id: randomUUID(), cpu_count: 1, memory_bytes: 1024 ** 3,
          kernel_sha256: '3'.repeat(64), initrd_sha256: '4'.repeat(64) }, disk, terminal)).toThrow()
        expect(fs.readFileSync(f.record)).toEqual(bytes)
        expect(owner.read()).toEqual(initial)
      } finally { fs.closeSync(terminal); fs.closeSync(disk) }
    },
  )
  it('allows only the original locked writer, keeps a same-boot unknown held and releases the lock on close', () => {
    const f = fixture(), owner = f.open()
    expect(() => f.open()).toThrow()
    expect(owner.recover()).toBe('held')
    expect(owner.read()).toEqual(f.prior)
    owner.close()
    expect(() => owner.read()).toThrow()
    const next = f.open()
    expect(next.read()).toEqual(f.prior)
    f.revoke()
    expect(() => next.read()).toThrow()
  })
  it('requires the same original private disk before reusing a settled host reservation', () => {
    const f = fixture(), prior = { ...f.prior, physical_outcome: 'stopped' as const }
    f.store(f.record, prior)
    fs.renameSync(f.disk, f.disk + '.original')
    fs.writeFileSync(f.disk, 'disk', { mode: 0o600 })
    const disk = fs.openSync(f.disk, 'r+'), terminal = fs.openSync(path.join(f.facility, 'terminal-1'), 'wx+', 0o600)
    const owner = f.open()
    try {
      expect(() => owner.reserve({ vm_id: randomUUID(), cpu_count: 1, memory_bytes: 1024 ** 3,
        kernel_sha256: '3'.repeat(64), initrd_sha256: '4'.repeat(64) }, disk, terminal)).toThrow()
      expect(owner.read()).toEqual(prior)
    } finally { fs.closeSync(terminal); fs.closeSync(disk) }
  })
  it('preserves a legacy disk already used by its recorded VM across an installer release change', async () => {
    const f = fixture(), previous = { ...f.prior, physical_outcome: 'stopped' as const }
    f.store(f.record, previous)
    const job = JSON.parse(fs.readFileSync(f.job, 'utf8'))
    delete job.first_disk
    f.store(f.job, job)
    fs.writeFileSync(f.disk, 'work')
    const changed = { ...f.selected, releaseId: 'e'.repeat(64) }, recorded = fs.readFileSync(f.record), savedJob = fs.readFileSync(f.job)
    expect((await initializeMacUserVm(changed, false))?.binding).toEqual(previous.binding)
    expect(fs.statSync(f.disk, { bigint: true }).ino.toString()).toBe(previous.original!.disk.inode)
    expect(fs.readFileSync(f.disk, 'utf8')).toBe('work')
    fs.renameSync(f.disk, f.disk + '.kept')
    fs.writeFileSync(f.disk, 'work', { mode: 0o600 })
    await expect(initializeMacUserVm(changed, false)).rejects.toThrow()
    expect(fs.readFileSync(f.record)).toEqual(recorded)
    expect(fs.readFileSync(f.job)).toEqual(savedJob)
    expect(fs.readFileSync(f.disk + '.kept', 'utf8')).toBe('work')
  })
  it.each(['stopped', 'not_started', 'host_rebooted'] as const)('reports a missing or replaced registered disk after %s without changing settlement', outcome => {
    const f = fixture(), prior = { ...f.prior, physical_outcome: outcome }
    if (outcome === 'host_rebooted') prior.original!.host_boot_id = randomUUID()
    f.store(f.record, prior)
    const bytes = fs.readFileSync(f.record), inode = fs.statSync(f.record).ino, owner = f.open()
    expect(owner.recoverStatusReason()).toBeUndefined()
    fs.renameSync(f.disk, f.disk + '.kept')
    expect(owner.recoverStatusReason()).toBe('STORAGE_UNAVAILABLE')
    fs.writeFileSync(f.disk, 'disk', { flag: 'wx', mode: 0o600 })
    const canIdentifyReplacement = outcome !== 'host_rebooted' || prior.original!.disk.persistent !== null
    expect(owner.recoverStatusReason()).toBe(canIdentifyReplacement ? 'STORAGE_UNAVAILABLE' : undefined)
    expect(owner.recover()).toBe(outcome)
    fs.renameSync(f.disk + '.kept', f.disk)
    expect(owner.recoverStatusReason()).toBeUndefined()
    expect(fs.readFileSync(f.record)).toEqual(bytes)
    expect(fs.statSync(f.record).ino).toBe(inode)
  })
  it('preserves an earlier settlement when a new boot cannot prove disk identity', () => {
    const f = fixture(), prior = f.prior
    prior.physical_outcome = 'stopped'
    prior.original!.host_boot_id = randomUUID()
    prior.original!.disk.persistent = null
    f.store(f.record, prior)
    fs.renameSync(f.disk, f.disk + '.kept')
    fs.writeFileSync(f.disk, 'disk', { flag: 'wx', mode: 0o600 })
    const owner = f.open()
    expect(owner.recoverStatusReason()).toBeUndefined()
    expect(owner.read()).toEqual(prior)
  })
  it('keeps the original diagnosis for a settled VM from a different release', () => {
    const f = fixture()
    fs.renameSync(f.disk, f.disk + '.kept')
    const prior = { ...f.prior, original: { ...f.prior.original!, selected_core_id: 'f'.repeat(64) }, physical_outcome: 'stopped' as const }
    f.store(f.record, prior)
    const owner = f.open()
    expect(owner.recoverStatusReason()).toBeUndefined()
    expect(owner.read()).toEqual(prior)
  })
  it.each(['missing-job', 'no-stable-id'] as const)('diagnoses a first reservation when the registered %s is unverified', fault => {
    const f = fixture(), initial = { ...f.prior, original: null, physical_outcome: null }
    f.store(f.record, initial)
    const original = fs.readFileSync(f.job), job = JSON.parse(original.toString())
    if (fault === 'missing-job') fs.renameSync(f.job, f.job + '.kept')
    else {
      job.host_boot_id = randomUUID()
      job.first_disk.persistent = null
      f.store(f.job, job)
    }
    const bytes = fs.readFileSync(f.record), disk = fs.readFileSync(f.disk), owner = f.open()
    expect(owner.recoverStatusReason()).toBe(fault === 'missing-job' ? 'STORAGE_UNAVAILABLE' : 'CONTROL_UNVERIFIED')
    expect(fs.readFileSync(f.record)).toEqual(bytes)
    expect(fs.readFileSync(f.disk)).toEqual(disk)
    if (fault === 'missing-job') fs.renameSync(f.job + '.kept', f.job)
    else fs.writeFileSync(f.job, original)
    expect(owner.recoverStatusReason()).toBeUndefined()
  })
  it.each(['missing', 'replacement', 'size'] as const)('reports a registered first disk problem before any launch: %s', fault => {
    const f = fixture(), initial = { ...f.prior, original: null, physical_outcome: null }
    f.store(f.record, initial)
    const owner = f.open(), state = fs.readFileSync(f.record), job = fs.readFileSync(f.job)
    expect(owner.recoverStatusReason()).toBeUndefined()
    if (fault === 'size') fs.truncateSync(f.disk, 3)
    else {
      fs.renameSync(f.disk, f.disk + '.kept')
      if (fault === 'replacement') fs.writeFileSync(f.disk, 'disk', { mode: 0o600 })
    }
    expect(owner.recoverStatusReason()).toBe('STORAGE_UNAVAILABLE')
    expect(owner.recover()).toBeNull()
    expect(fs.readFileSync(f.record)).toEqual(state)
    expect(fs.readFileSync(f.job)).toEqual(job)
  })
  it('confirms a complete prior-boot fixture once and preserves the original device numbers and private data', () => {
    const f = fixture(), prior = f.prior
    prior.original!.host_boot_id = randomUUID()
    prior.original!.disk.device = '99901'; prior.original!.terminal.device = '99901'
    f.store(f.record, prior)
    const owner = f.open()
    if (!prior.original!.disk.persistent) { expect(owner.recover()).toBe('held'); return }
    expect(owner.recover()).toBe('host_rebooted')
    const once = fs.statSync(f.record, { bigint: true })
    expect(owner.recover()).toBe('host_rebooted')
    expect(fs.statSync(f.record, { bigint: true }).ino).toBe(once.ino)
    expect(owner.read()).toEqual({ ...prior, physical_outcome: 'host_rebooted' })
    expect(fs.readFileSync(f.disk, 'utf8')).toBe('disk')
    expect(fs.readFileSync(f.terminal).byteLength).toBe(0)
  })
  it.each(['unbound', 'no-stable-disk', 'disk-replaced', 'other-terminal', 'same-boot-new-device', 'changed-program', 'changed-release'] as const)('retains the reservation for %s', failure => {
    const f = fixture(), original = f.prior.original!
    if (failure !== 'same-boot-new-device') original.host_boot_id = randomUUID()
    if (failure === 'unbound') original.native = null
    if (failure === 'no-stable-disk') original.disk.persistent = null
    if (failure === 'disk-replaced') { fs.renameSync(f.disk, f.disk + '.kept'); fs.writeFileSync(f.disk, 'disk', { mode: 0o600 }) }
    if (failure === 'other-terminal' && original.terminal.persistent) original.terminal.persistent.link_id = '123456'
    if (failure === 'same-boot-new-device') original.terminal.device = '99901'
    if (failure === 'changed-program') original.native_sha256 = 'f'.repeat(64)
    if (failure === 'changed-release') original.selected_core_id = 'f'.repeat(64)
    f.store(f.record, f.prior)
    const owner = f.open()
    expect(owner.recover()).toBe('held')
    expect(owner.read()).toEqual(f.prior)
  })
  it.each(['missing-disk', 'replaced-disk', 'missing-terminals', 'missing-stable-id', 'unbound'] as const)(
    'reports verified storage faults separately while retaining the reservation for %s', fault => {
      const f = fixture(), original = f.prior.original!
      if (fault === 'missing-disk' || fault === 'replaced-disk') fs.renameSync(f.disk, f.disk + '.kept')
      if (fault === 'replaced-disk') fs.writeFileSync(f.disk, 'disk', { mode: 0o600 })
      if (fault === 'missing-terminals') fs.renameSync(f.terminal, f.terminal + '.kept')
      if (fault === 'missing-stable-id') { original.host_boot_id = randomUUID(); original.disk.persistent = null }
      if (fault === 'unbound') original.native = null
      f.store(f.record, f.prior)
      const bytes = fs.readFileSync(f.record), inode = fs.statSync(f.record).ino
      const owner = f.open()
      expect(owner.recoverStatusReason()).toBe(fault === 'unbound' || fault === 'missing-stable-id'
        ? 'PRIOR_RUNTIME_UNSETTLED' : 'STORAGE_UNAVAILABLE')
      expect(owner.read().physical_outcome).toBe('held')
      expect(fs.readFileSync(f.record)).toEqual(bytes)
      expect(fs.statSync(f.record).ino).toBe(inode)
    },
  )
  it('reports an unsettled original process ahead of a missing disk', () => {
    const f = fixture(), original = f.prior.original!
    original.core = require('../../scripts/lib/process-identity.cjs').inspectProcess(process.pid)
    original.native!.parent = original.core.pid
    f.store(f.record, f.prior)
    fs.renameSync(f.disk, f.disk + '.kept')
    const owner = f.open()
    expect(owner.recoverStatusReason()).toBe('PRIOR_RUNTIME_UNSETTLED')
    expect(owner.read()).toEqual(f.prior)
  })
  it('preserves the original reservation when the OS lock is acquired on its same-name replacement', () => {
    const f = fixture(), writer = path.join(f.facility, macVmWriter)
    fs.renameSync(writer, writer + '.kept'); fs.writeFileSync(writer, 'different bytes', { mode: 0o600 })
    expect(() => f.open()).toThrow()
    expect(fs.readFileSync(writer, 'utf8')).toBe('different bytes')
    expect(JSON.parse(fs.readFileSync(f.record, 'utf8'))).toEqual(f.prior)
  })
  it('refuses damaged persisted values including invalid outcome types and undocumented fields', () => {
    const f = fixture()
    for (const value of [{ ...f.prior, physical_outcome: ['stopped'] }, { ...f.prior, extra: 1 },
      { ...f.prior, original: { ...f.prior.original, native: null }, physical_outcome: 'host_rebooted' }]) {
      expect(isMacUserVmOwnerRecord(value)).toBe(false)
      f.store(f.record, value); expect(() => f.open()).toThrow()
    }
    fs.unlinkSync(f.enrollment)
    expect(() => f.open()).toThrow()
    expect(fs.existsSync(f.enrollment)).toBe(false)
  })
})

describe.skipIf(process.platform !== 'darwin')('two original Mac terminal slots', () => {
  function slots(current: 'stopped' | 'not_started' | 'host_rebooted' = 'stopped') {
    const f = fixture(), o = f.prior.original!, producer = o.native!
    if (current === 'host_rebooted') o.host_boot_id = randomUUID()
    const receipt = Buffer.from(JSON.stringify({ version: 1, event: current === 'not_started' ? 'not_started' : 'stopped',
      vm_id: current === 'not_started' ? null : o.vm_id, host_boot_id: o.host_boot_id, started: producer.started,
      subject: { pid: producer.pid, parent_pid: o.core.pid, parent_started: o.core.started, owner_uid: f.prior.binding.owner_uid } }) + '\n')
    const alternate = path.join(f.facility, 'terminal-1'), disk = fs.openSync(f.disk, 'r+')
    const previous = fs.openSync(alternate, 'wx+', 0o600)
    cleanups.push(() => { fs.closeSync(disk); fs.closeSync(previous) })
    if (current !== 'host_rebooted') fs.writeFileSync(f.terminal, receipt)
    const oldBytes = Buffer.from('already authenticated bytes from two generations ago')
    fs.writeSync(previous, oldBytes)
    const bin = require(require('../../scripts/lib/native-build.cjs').resolveNative(path.resolve(__dirname, '../..')))
    const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    const reference = { host_boot_id: macVmHostBoot(), terminal: bin.inspectMacVmOriginal(previous), sha256: sha(oldBytes) }
    const profile = { vm_id: randomUUID(), cpu_count: 1, memory_bytes: 1024 ** 3, kernel_sha256: '2'.repeat(64), initrd_sha256: '3'.repeat(64) }
    const state = { ...f.prior, physical_outcome: current, previous_terminal: reference }
    f.store(f.record, state)
    return { f, state, reference, receipt, oldBytes, alternate, previous, sha,
      reserve: (owner: MacUserVmPhysicalOwner, fd = previous) => owner.reserve(profile, disk, fd) }
  }
  it.each(['missing-current', 'oversized-current', 'unverified-prior-boot', 'live-original-core'] as const)(
    'reports only confirmed storage faults when both receipt slots have been used: %s', fault => {
      const s = slots(), held = { ...s.state, physical_outcome: 'held' as const }, original = held.original!
      if (fault === 'oversized-current') fs.writeFileSync(s.f.terminal, Buffer.alloc(8193))
      else fs.renameSync(s.f.terminal, s.f.terminal + '.kept')
      if (fault === 'unverified-prior-boot') {
        original.host_boot_id = randomUUID()
        original.terminal.persistent = null
      }
      if (fault === 'live-original-core') {
        original.core = require('../../scripts/lib/process-identity.cjs').inspectProcess(process.pid)
        original.native!.parent = original.core.pid
      }
      s.f.store(s.f.record, held)
      const before = fs.readFileSync(s.f.record), owner = s.f.open()
      expect(owner.recoverStatusReason()).toBe(fault === 'missing-current' || fault === 'oversized-current'
        ? 'STORAGE_UNAVAILABLE' : 'PRIOR_RUNTIME_UNSETTLED')
      expect(owner.recover()).toBe('held')
      expect(fs.readFileSync(s.f.record)).toEqual(before)
      expect(fs.readFileSync(s.alternate)).toEqual(s.oldBytes)
    },
  )
  it.each(['stopped', 'not_started', 'host_rebooted'] as const)('collects only the older slot and keeps the settled %s source', current => {
    const s = slots(current), owner = s.f.open(), before = fs.readFileSync(s.f.terminal)
    s.reserve(owner)
    expect(fs.readFileSync(s.f.terminal)).toEqual(before)
    expect(fs.statSync(s.alternate).size).toBe(0)
    expect(owner.read()).toMatchObject({ physical_outcome: 'held', original: { native: null }, previous_terminal: {
      host_boot_id: s.state.original!.host_boot_id, terminal: s.state.original!.terminal, sha256: s.sha(before) } })
    expect(() => s.reserve(owner)).toThrow()
  })
  it('retains a complete original receipt across a settled host reboot and rejects unrelated nonempty bytes', () => {
    const s = slots('host_rebooted'), owner = s.f.open()
    fs.writeFileSync(s.f.terminal, 'invalid original terminal')
    expect(() => s.reserve(owner)).toThrow()
    expect(fs.readFileSync(s.alternate)).toEqual(s.oldBytes)
    fs.writeFileSync(s.f.terminal, s.receipt)
    s.reserve(owner)
    expect(owner.read().previous_terminal?.sha256).toBe(s.sha(s.receipt))
  })
  it('requires durable prior-boot settlement and the matching older VM receipt before a third reservation', ({ skip }) => {
    const s = slots('host_rebooted'), original = s.state.original!
    if (!original.disk.persistent) return skip()
    const previousReceipt = Buffer.from(JSON.stringify({ ...JSON.parse(s.receipt.toString()), vm_id: randomUUID() }) + '\n')
    const held = { ...s.state, physical_outcome: 'held' as const, previous_terminal: {
      ...s.reference, host_boot_id: original.host_boot_id, sha256: s.sha(previousReceipt),
    } }
    s.f.store(s.f.record, held)
    fs.writeFileSync(s.alternate, previousReceipt)
    expect(previousReceipt.length).toBe(s.receipt.length)
    const first = s.f.open()
    expect(() => s.reserve(first)).toThrow()
    expect(first.read()).toEqual(held)
    expect(fs.readFileSync(s.alternate)).toEqual(previousReceipt)
    expect(first.recover()).toBe('host_rebooted')
    first.close()

    const recovered = s.f.open()
    const settled = { ...held, physical_outcome: 'host_rebooted' }
    expect(recovered.read()).toEqual(settled)
    // A complete record from the current VM cannot stand in for the older VM's record in this slot.
    fs.writeFileSync(s.alternate, s.receipt)
    expect(() => s.reserve(recovered)).toThrow()
    expect(recovered.read()).toEqual(settled)
    expect(fs.readFileSync(s.alternate)).toEqual(s.receipt)
    expect(fs.statSync(s.f.terminal).size).toBe(0)

    fs.writeFileSync(s.alternate, previousReceipt)
    const kept = s.alternate + '.original'
    fs.renameSync(s.alternate, kept)
    fs.writeFileSync(s.alternate, previousReceipt, { flag: 'wx', mode: 0o600 })
    const replacement = fs.openSync(s.alternate, 'r+')
    try {
      const stat = fs.fstatSync(replacement, { bigint: true })
      expect(stat.dev.toString()).toBe(s.reference.terminal.device)
      expect(stat.ino.toString()).not.toBe(s.reference.terminal.inode)
      expect(() => s.reserve(recovered, replacement)).toThrow()
      // The previously opened original is still live, but no registered terminal path names it now.
      expect(fs.fstatSync(s.previous, { bigint: true }).ino.toString()).toBe(s.reference.terminal.inode)
      expect(() => s.reserve(recovered, s.previous)).toThrow()
    } finally { fs.closeSync(replacement) }
    expect(recovered.read()).toEqual(settled)
    expect(fs.readFileSync(s.alternate)).toEqual(previousReceipt)
    expect(fs.readFileSync(kept)).toEqual(previousReceipt)
    expect(fs.statSync(s.f.terminal).size).toBe(0)

    fs.renameSync(kept, s.alternate)
    expect(fs.statSync(s.alternate, { bigint: true }).ino.toString()).toBe(s.reference.terminal.inode)
    const next = s.reserve(recovered)
    expect(next.vm_id).not.toBe(original.vm_id)
    expect(recovered.read()).toMatchObject({ original: next, physical_outcome: 'held', previous_terminal: {
      host_boot_id: original.host_boot_id, terminal: original.terminal, sha256: s.sha(Buffer.alloc(0)),
    } })
    expect(fs.statSync(s.alternate).size).toBe(0)
  })
  it.each(['unrecorded', 'replaced', 'same-bytes-replacement', 'changed', 'bad-current', 'empty-stopped', 'changed-disk', 'still-held', 'bad-reference'] as const)('preserves all original bytes and the published state for %s', fault => {
    const s = slots()
    if (fault === 'unrecorded') s.f.store(s.f.record, { ...s.f.prior, physical_outcome: 'stopped' })
    if (fault === 'replaced' || fault === 'same-bytes-replacement') {
      fs.renameSync(s.alternate, s.alternate + '.kept')
      fs.writeFileSync(s.alternate, fault === 'same-bytes-replacement' ? s.oldBytes : '', { mode: 0o600 })
      expect(fs.statSync(s.alternate, { bigint: true }).ino.toString()).not.toBe(s.reference.terminal.inode)
    }
    if (fault === 'changed') {
      expect(fs.writeSync(s.previous, Buffer.from([s.oldBytes[0] ^ 1]), 0, 1, 0)).toBe(1)
      const original = fs.statSync(s.alternate, { bigint: true })
      expect(original.ino.toString()).toBe(s.reference.terminal.inode)
      expect(original.size).toBe(BigInt(s.oldBytes.length))
    }
    if (fault === 'bad-current') fs.writeFileSync(s.f.terminal, JSON.stringify({ ...JSON.parse(s.receipt.toString()), vm_id: randomUUID() }))
    if (fault === 'empty-stopped') fs.truncateSync(s.f.terminal, 0)
    if (fault === 'changed-disk') { fs.renameSync(s.f.disk, s.f.disk + '.kept'); fs.writeFileSync(s.f.disk, 'disk', { mode: 0o600 }) }
    if (fault === 'still-held') s.f.store(s.f.record, { ...s.state, physical_outcome: 'held' })
    if (fault === 'bad-reference') s.f.store(s.f.record, { ...s.state, previous_terminal: { ...s.reference, extra: 1 } })
    const bytes = [s.f.terminal, s.alternate, s.f.record].map(f => fs.readFileSync(f))
    const fd = fs.openSync(s.alternate, 'r+')
    try { expect(() => s.reserve(s.f.open(), fd)).toThrow() } finally { fs.closeSync(fd) }
    expect([s.f.terminal, s.alternate, s.f.record].map(f => fs.readFileSync(f))).toEqual(bytes)
  })
  it.each(['before-clear', 'after-clear', 'after-sync', 'before-publish', 'after-publish'] as const)('recovers after interruption %s using the original locked files', phase => {
    const s = slots(), owner = s.f.open()
    let cleared = false
    const truncate = fs.ftruncateSync, sync = fs.fsyncSync, rename = fs.renameSync
    fs.ftruncateSync = (fd, length) => {
      if (fd === s.previous && phase === 'before-clear') throw Error('test interrupted before clear')
      truncate(fd,length)
      if (fd === s.previous) { cleared = true; if (phase === 'after-clear') throw Error('test interrupted after clear') }
    }
    fs.fsyncSync = fd => { sync(fd); if (cleared && fd === s.previous && phase === 'after-sync') throw Error('test interrupted after sync') }
    fs.renameSync = (from,to) => {
      if (to === s.f.record && phase === 'before-publish') throw Error('test interrupted before publish')
      rename(from,to)
      if (to === s.f.record && phase === 'after-publish') throw Error('test interrupted after publish')
    }
    try { expect(() => s.reserve(owner)).toThrow() }
    finally { fs.ftruncateSync=truncate;fs.fsyncSync=sync;fs.renameSync=rename;owner.close() }
    expect(fs.readFileSync(s.f.terminal)).toEqual(s.receipt)
    const retry=s.f.open()
    if (phase === 'after-publish') { expect(retry.read().physical_outcome).toBe('held');expect(() => s.reserve(retry)).toThrow() }
    else { expect(retry.read().physical_outcome).toBe('stopped');expect(() => s.reserve(retry)).not.toThrow() }
    expect(fs.statSync(s.alternate).size).toBe(0)
  })
})
