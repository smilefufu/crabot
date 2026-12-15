import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { checkMacVmPath, macVmFacility, macVmHostBoot, macVmNative, macVmRecord, macVmRegistration, macVmUid, macVmWriter,
  type MacUserVmSelectedInstallation } from './macos-user-vm-physical-owner.js'
import { isMacUserVmInitialization, isMacUserVmOwnerRecord, macVmInitialization, sameMacVmOriginalFile } from './macos-user-vm-record.js'
import type { MacUserVmInitialization, MacUserVmOriginalFile, MacUserVmOwnerBinding, MacUserVmOwnerRecord } from './macos-user-vm-types.js'

export { macVmInitialization }
export const macVmRegistrationSource = 'macos-vm-installation.pending'
export const macVmStaging = '.macos-user-vm-preparing'
type Selection = Pick<MacUserVmSelectedInstallation, 'installRoot' | 'coreRoot' | 'dataDir' | 'registrationDir' | 'scope' | 'releaseId' | 'assertCurrent'>
interface Registration { version: 1; binding: MacUserVmOwnerBinding }
interface GuestSeed {
  disk: { bytes: number; sha256: string }
  assertCurrent(): void
  close(): void
  extractTo(fd: number): Promise<() => void>
}
const fail = (): never => { throw Object.assign(Error('沙盒原安装登记、准备作业或私有文件未能核实。请保留原数据目录，用原安装包重试。'), { code: 'CRABOT_MAC_VM_INITIALIZATION' }) }
function exists(name: string) {
  try { fs.lstatSync(name); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
const id = (fd: number) => macVmNative().inspectMacVmOriginal(fd)

/** The verified installer holds the original instance operation lock. The managed Core never initializes missing state. */
export async function initializeMacUserVm(selected: Selection, fresh: boolean): Promise<Registration | undefined> {
  const owner = macVmUid(), pins: number[] = [], data = selected.dataDir, install = selected.installRoot
  const boot = macVmHostBoot(), instanceId = createHash('sha256').update(String(owner) + '\0' + data).digest('hex')
  const registration = path.join(selected.registrationDir, macVmRegistration), source = path.join(selected.registrationDir, macVmRegistrationSource)
  const stage = path.join(data, macVmStaging), facility = path.join(data, macVmFacility), intent = path.join(data, macVmInitialization)
  const native = require('../../scripts/lib/process-identity.cjs')
  let seed: GuestSeed | undefined
  function open(name: string, directory: boolean, privateOnly: boolean, create = false) {
    const flags = fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW | (directory ? fs.constants.O_DIRECTORY | fs.constants.O_RDONLY : fs.constants.O_RDWR)
    const fd = fs.openSync(name, create ? flags | fs.constants.O_CREAT | fs.constants.O_EXCL : flags, 0o600)
    pins.push(fd); checkMacVmPath(fd, name, directory, privateOnly)
    return fd
  }
  const fixed = [install, data, selected.registrationDir]
  try {
    selected.assertCurrent()
    const roots = fixed.map((name, i) => open(name, true, i === 2 && selected.scope === 'desktop'))
    const currentRoots = () => {
      if (selected.assertCurrent() !== undefined || macVmUid() !== owner) fail()
      fixed.forEach((name, i) => checkMacVmPath(roots[i], name, true, i === 2 && selected.scope === 'desktop'))
    }
    const job = new ExecutionPlatformRecordFile<MacUserVmInitialization>(intent, 65536, currentRoots,
      value => isMacUserVmInitialization(value) ? value : fail(), fail)
    let prior = job.confirmDurable()
    const wasNew = !prior
    if (wasNew) {
      if ([stage, facility, registration, source, intent + '.tmp', source + '.tmp'].some(exists)) fail()
      if (!fresh) return
      fs.mkdirSync(stage, { mode: 0o700 })
    }
    let directory = exists(stage) ? stage : facility
    if (exists(stage) && exists(facility) || !exists(directory)) fail()
    const dir = open(directory, true, true), writer = open(path.join(directory, macVmWriter), false, true, wasNew)
    if (!macVmNative().lockMacVmWriter(writer)) fail()
    if (!prior) {
      fs.fsyncSync(writer); fs.fsyncSync(dir); fs.fsyncSync(roots[1])
      const installation = randomUUID()
      const binding: MacUserVmOwnerBinding = { installation_id: installation, owner_uid: owner, install_scope: selected.scope,
        instance_id: instanceId, machine_binding_sha256: macVmNative().macVmMachineBinding(installation),
        install_root: install, data_dir: data, install_identity: id(roots[0]), data_identity: id(roots[1]), facility_identity: id(dir), writer_identity: id(writer) }
      prior = { version: 1, binding, host_boot_id: boot, release_id: selected.releaseId, registration_source: null, first_disk: null }
      job.write(prior, previous => { if (previous) fail() })
      if (!isDeepStrictEqual(job.confirmDurable(), prior)) fail()
    }
    const binding = prior.binding
    const same = (expected: MacUserVmOriginalFile, observed: MacUserVmOriginalFile) =>
      sameMacVmOriginalFile(expected, observed, prior!.host_boot_id !== boot)
    const check = () => {
      currentRoots()
      checkMacVmPath(dir, directory, true, true); checkMacVmPath(writer, path.join(directory, macVmWriter), false, true)
      if (binding.install_scope !== selected.scope || binding.owner_uid !== owner || binding.data_dir !== data || binding.install_root !== install
        || binding.instance_id !== instanceId
        || binding.machine_binding_sha256 !== macVmNative().macVmMachineBinding(binding.installation_id)
        || !same(binding.install_identity, id(roots[0])) || !same(binding.data_identity, id(roots[1]))
        || !same(binding.facility_identity, id(dir)) || !same(binding.writer_identity, id(writer)) || !isDeepStrictEqual(job.read(), prior)) fail()
    }
    const expected: Registration = { version: 1, binding }
    const empty: MacUserVmOwnerRecord = { version: 1, binding, original: null, physical_outcome: null }
    function ownerRecord(recoverEmpty: boolean) {
      return new ExecutionPlatformRecordFile<MacUserVmOwnerRecord>(path.join(directory, macVmRecord), 65536, check,
        value => isMacUserVmOwnerRecord(value) && isDeepStrictEqual(value.binding, binding) ? value : fail(), fail, recoverEmpty)
    }
    function registrationFile(name: string) {
      return new ExecutionPlatformRecordFile<Registration>(name, 65536, check, value => isDeepStrictEqual(value, expected) ? value : fail(), fail)
    }
    function updateJob(updated: MacUserVmInitialization) {
      check()
      job.write(updated, previous => { if (!isDeepStrictEqual(previous, prior)) fail() })
      prior = updated
      if (!isDeepStrictEqual(job.confirmDurable(), updated)) fail()
    }
    function checkDisk(fd: number, expected: MacUserVmOriginalFile & { bytes: number }, previousBoot: string, complete: boolean) {
      const observed = checkMacVmPath(fd, path.join(directory, 'disk.raw'), false, true)
      if (!sameMacVmOriginalFile(expected, id(fd), previousBoot !== boot) ||
        (complete ? observed.size !== BigInt(expected.bytes) : observed.size > BigInt(expected.bytes))) fail()
      return observed
    }
    function requirePublished() {
      if (!prior?.registration_source || directory !== facility || exists(source) || exists(stage)) fail()
      const fd = open(registration, false, true)
      check()
      if (!same(prior!.registration_source!, id(fd)) || !isDeepStrictEqual(registrationFile(registration).confirmDurable(), expected)) fail()
      const owner = ownerRecord(false).confirmDurable() ?? fail()
      const original = owner.original?.disk ?? prior!.first_disk ?? fail()
      checkDisk(open(path.join(directory, 'disk.raw'), false, true), original, owner.original?.host_boot_id ?? prior!.host_boot_id, true)
      checkMacVmPath(fd, registration, false, true); check()
      return expected
    }
    check()
    if (exists(registration)) return requirePublished()
    if (prior.release_id !== selected.releaseId || prior.first_disk === undefined || directory === facility && !prior.registration_source) fail()
    const contents = () => {
      const record = ownerRecord(directory === stage && prior!.registration_source === null)
      const allowed = ['terminal-0', 'terminal-1', macVmRecord, macVmWriter]
      if (prior!.first_disk) allowed.push('disk.raw')
      if (fs.readdirSync(directory).some(name => !allowed.includes(name))) fail()
      for (const slot of ['terminal-0', 'terminal-1']) {
        const name = path.join(directory, slot), missing = !exists(name)
        if (missing && prior!.registration_source) fail()
        const fd = open(name, false, true, missing)
        if (fs.fstatSync(fd).size !== 0) fail()
        fs.fsyncSync(fd)
      }
      if (record.read() === null) {
        if (prior!.registration_source) fail()
        record.write(empty)
      }
      if (!isDeepStrictEqual(record.confirmDurable(), empty)) fail()
      fs.fsyncSync(dir)
    }
    contents()
    const materials: GuestSeed = await require('../../scripts/lib/macos-vm-guest-materials.cjs').openMacUserVmGuestMaterials(selected.coreRoot, selected.releaseId)
    seed = materials
    check()
    const rawPath = path.join(directory, 'disk.raw'), creating = prior.first_disk === null
    if (creating && (directory !== stage || prior.registration_source || exists(rawPath))) fail()
    if (prior.first_disk && prior.first_disk.bytes !== materials.disk.bytes) fail()
    const space = fs.statfsSync(directory, { bigint: true })
    const requireSpace = (needed: bigint) => {
      if (space.bavail * space.bsize < needed) {
        throw Object.assign(Error('准备私有虚拟机的磁盘空间不足。请释放空间后从原安装入口重试。'), { code: 'ENOSPC' })
      }
    }
    if (creating) requireSpace(BigInt(materials.disk.bytes))
    const raw = open(rawPath, false, true, creating)
    if (creating) {
      fs.fsyncSync(raw); fs.fsyncSync(dir)
      updateJob({ ...prior, first_disk: { ...id(raw), bytes: materials.disk.bytes } })
    }
    const reference = prior.first_disk ?? fail()
    const observed = checkDisk(raw, reference, prior.host_boot_id, prior.registration_source !== null)
    if (!creating && observed.size < BigInt(reference.bytes)) requireSpace(BigInt(reference.bytes) - observed.blocks * 512n)
    const requireStoredDisk = await materials.extractTo(raw)
    checkDisk(raw, reference, prior.host_boot_id, true)
    fs.fsyncSync(dir)
    materials.assertCurrent(); check()
    if (!prior.registration_source) {
      if (directory !== stage) fail()
      const staged = registrationFile(source)
      if (staged.read() === null) staged.write(expected)
      if (!isDeepStrictEqual(staged.confirmDurable(), expected)) fail()
      updateJob({ ...prior, registration_source: id(open(source, false, true)) })
    }
    if (!exists(source)) fail()
    const sourceFd = open(source, false, true)
    if (!same(prior.registration_source!, id(sourceFd)) || !isDeepStrictEqual(registrationFile(source).confirmDurable(), expected)) fail()
    if (directory === stage) {
      check(); native.renameDirectoryNoReplace(stage, facility); directory = facility
    }
    fs.fsyncSync(roots[1]); check(); contents()
    checkDisk(raw, reference, prior.host_boot_id, true)
    requireStoredDisk()
    checkMacVmPath(sourceFd, source, false, true)
    native.renameFileNoReplace(source, registration)
    fs.fsyncSync(roots[2])
    requireStoredDisk()
    return requirePublished()
  } finally { try { seed?.close() } finally { for (const fd of pins.reverse()) fs.closeSync(fd) } }
}
