import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { checkMacVmPath, macVmFacility, macVmHostBoot, macVmNative, macVmRecord, macVmRegistration, macVmUid, macVmWriter,
  type MacUserVmSelectedInstallation } from './macos-user-vm-physical-owner.js'
import { isMacUserVmOriginalFile, isMacUserVmOwnerBinding, isMacUserVmOwnerRecord, sameMacVmOriginalFile } from './macos-user-vm-record.js'
import type { MacUserVmOriginalFile, MacUserVmOwnerBinding, MacUserVmOwnerRecord } from './macos-user-vm-types.js'

export const macVmInitialization = 'macos-vm-initialization.json'
export const macVmRegistrationSource = 'macos-vm-installation.pending'
export const macVmStaging = '.macos-user-vm-preparing'
type Selection = Pick<MacUserVmSelectedInstallation, 'installRoot' | 'dataDir' | 'registrationDir' | 'scope' | 'releaseId' | 'assertCurrent'>
interface Registration { version: 1; binding: MacUserVmOwnerBinding }
interface Initialization extends Registration { host_boot_id: string; release_id: string; registration_source: MacUserVmOriginalFile | null }
const fail = (): never => { throw Object.assign(Error('沙盒原安装登记、准备作业或私有文件未能核实。请保留原数据目录，用原安装包重试。'), { code: 'CRABOT_MAC_VM_INITIALIZATION' }) }
function exists(name: string) {
  try { fs.lstatSync(name); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
const id = (fd: number) => macVmNative().inspectMacVmOriginal(fd)

/** The verified installer holds the original instance operation lock. The managed Core never initializes missing state. */
export function initializeMacUserVm(selected: Selection, fresh: boolean): Registration | undefined {
  const owner = macVmUid(), pins: number[] = [], data = selected.dataDir, install = selected.installRoot
  const boot = macVmHostBoot(), instanceId = createHash('sha256').update(String(owner) + '\0' + data).digest('hex')
  const registration = path.join(selected.registrationDir, macVmRegistration), source = path.join(selected.registrationDir, macVmRegistrationSource)
  const stage = path.join(data, macVmStaging), facility = path.join(data, macVmFacility), intent = path.join(data, macVmInitialization)
  const native = require('../../scripts/lib/process-identity.cjs')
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
    const job = new ExecutionPlatformRecordFile<Initialization>(intent, 65536, currentRoots, value => {
      if (!value || value.version !== 1 || Object.keys(value).sort().join(',') !== 'binding,host_boot_id,registration_source,release_id,version'
        || !isMacUserVmOwnerBinding(value.binding) || typeof value.release_id !== 'string' || !/^[a-f0-9]{64}$/.test(value.release_id)
        || typeof value.host_boot_id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.host_boot_id)
        || value.registration_source !== null && !isMacUserVmOriginalFile(value.registration_source)) fail()
      return value
    }, fail)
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
      prior = { version: 1, binding, host_boot_id: boot, release_id: selected.releaseId, registration_source: null }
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
    function requirePublished() {
      if (!prior?.registration_source || directory !== facility || exists(source) || exists(stage)) fail()
      const fd = open(registration, false, true)
      check()
      if (!same(prior!.registration_source!, id(fd)) || !isDeepStrictEqual(registrationFile(registration).confirmDurable(), expected)
        || ownerRecord(false).confirmDurable() === null) fail()
      checkMacVmPath(fd, registration, false, true); check()
      return expected
    }
    check()
    if (exists(registration)) return requirePublished()
    if (prior.release_id !== selected.releaseId || directory === facility && !prior.registration_source) fail()
    const contents = () => {
      const record = ownerRecord(directory === stage && prior!.registration_source === null)
      const allowed = ['terminal-0', 'terminal-1', macVmRecord, macVmWriter]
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
    if (!prior.registration_source) {
      if (directory !== stage) fail()
      const staged = registrationFile(source)
      if (staged.read() === null) staged.write(expected)
      if (!isDeepStrictEqual(staged.confirmDurable(), expected)) fail()
      const updated: Initialization = { ...prior, registration_source: id(open(source, false, true)) }
      job.write(updated, previous => { if (!isDeepStrictEqual(previous, prior)) fail() })
      prior = updated
      if (!isDeepStrictEqual(job.confirmDurable(), prior)) fail()
    }
    if (!exists(source)) fail()
    const sourceFd = open(source, false, true)
    if (!same(prior.registration_source!, id(sourceFd)) || !isDeepStrictEqual(registrationFile(source).confirmDurable(), expected)) fail()
    if (directory === stage) {
      check(); native.renameDirectoryNoReplace(stage, facility); directory = facility
    }
    fs.fsyncSync(roots[1]); check(); contents()
    checkMacVmPath(sourceFd, source, false, true)
    native.renameFileNoReplace(source, registration)
    fs.fsyncSync(roots[2])
    return requirePublished()
  } finally { for (const fd of pins.reverse()) fs.closeSync(fd) }
}
