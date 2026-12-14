import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { MacUserVmOwnerRecord } from './macos-user-vm-types.js'
import { MacUserVmPhysicalOwner, macVmFacility, macVmHostBoot, macVmRecord, macVmRegistration, macVmWriter } from './macos-user-vm-physical-owner.js'
import { isMacUserVmOwnerRecord } from './macos-user-vm-record.js'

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
  let current = true
  const selected = { scope: 'user' as const, dataDir: data, registrationDir: install, installRoot: install, coreRoot: path.resolve(__dirname, '../..'),
    releaseId: '1'.repeat(64), node: core.executable, coreGeneration: generation, assertCurrent() { if (!current) throw Error('stale selected installation') } }
  return { prior, store, record, disk, terminal, enrollment, facility, revoke() { current = false }, open() {
    const owner = new MacUserVmPhysicalOwner(selected); cleanups.push(() => owner.close()); return owner
  } }
}
describe.skipIf(process.platform !== 'darwin')('macOS original VM reservations', () => {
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
