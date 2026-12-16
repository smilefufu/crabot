import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import { PrivateExecutionJournal, syncPrivateExecutionJournalDirectory, verifyPrivateExecutionJournalDirectory } from './private-execution-journal.js'
import type { ExecutionResourceVector } from './execution-resource-types.js'
import type { MacSeatbeltFileIdentity as FileId } from './macos-seatbelt-receipt.js'
import { currentMacBoot, isMacOriginalFile, macOriginalNative, macOriginalPath, MacSeatbeltWorkLedger } from './macos-seatbelt-work-ledger.js'

type Selection = { installRoot: string; dataDir: string; registrationDir: string; scope: 'user' | 'desktop'; releaseId: string; assertCurrent(): void }
type Binding = { installation_id: string; host_boot_id: string; owner_uid: number; machine: string; scope: Selection['scope']
  install_root: string; data_dir: string; control: FileId; data: FileId }
type Originals = { directory: FileId; writer: FileId }
type Preparation = { version: 1; release: string; binding: Binding; originals: Originals | null; publication: FileId | null }
const maximum = 65536
export const macSeatbeltAccountDirectory = 'macos-native-work'
const uuid = (s: string) => typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)
  && s !== '00000000-0000-0000-0000-000000000000'
const keys = (value: object | null, fields: string) => !!value && typeof value === 'object' && Object.keys(value).sort().join(',') === fields
const digest = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const fail = (): never => { throw Object.assign(Error('原生额度登记或写锁无法核实。请保留原数据，用原安装恢复后重试。'), { code: 'CONTROL_UNVERIFIED' }) }
function present(name: string): boolean {
  try { fs.lstatSync(name); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
function sameOriginal(expected: FileId, current: FileId, changedBoot: boolean) {
  return expected.inode === current.inode && (changedBoot || expected.device === current.device)
    && (expected.persistent ? isDeepStrictEqual(expected.persistent, current.persistent) : !changedBoot)
}
function decode(value: Preparation) {
  if (!keys(value, 'binding,originals,publication,release,version') || value.version !== 1 || !digest(value.release)) return fail()
  const b = value.binding, o = value.originals
  if (!keys(b, 'control,data,data_dir,host_boot_id,install_root,installation_id,machine,owner_uid,scope') || !uuid(b.installation_id)
    || !uuid(b.host_boot_id) || !digest(b.machine) || !Number.isSafeInteger(b.owner_uid) || b.owner_uid <= 0
    || !['user', 'desktop'].includes(b.scope) || typeof b.install_root !== 'string' || typeof b.data_dir !== 'string'
    || !isMacOriginalFile(b.control) || !isMacOriginalFile(b.data)
    || o !== null && (!keys(o, 'directory,writer') || !isMacOriginalFile(o.directory) || !isMacOriginalFile(o.writer))
    || value.publication !== null && (!o || !isMacOriginalFile(value.publication))) return fail()
  return value
}

type AccountLocation = Pick<Selection, 'scope' | 'installRoot' | 'dataDir' | 'registrationDir'>
function accountRecords(selected: AccountLocation, verifySelection: (() => void) | null, resume: boolean) {
  const { registrationDir: control, dataDir: data, installRoot } = selected
  const uid = process.getuid?.()
  if (process.platform !== 'darwin' || !uid || process.geteuid?.() !== uid
    || selected.scope === 'user' && control !== installRoot || data === control) return fail()
  const owner = () => {
    if (verifySelection) verifySelection()
    if (process.getuid!() !== uid || process.geteuid!() !== uid) fail()
    verifyPrivateExecutionJournalDirectory(control)
    if (fs.realpathSync(data) !== data || fs.statSync(data).uid !== uid || fs.statSync(data).mode & 0o022) fail()
  }
  owner()
  const boot = currentMacBoot()
  const job = new ExecutionPlatformRecordFile<Preparation>(path.join(data, 'macos-native-initialization.json'), maximum, owner, decode, fail, resume)
  const directory = path.join(data, macSeatbeltAccountDirectory), writer = path.join(directory, 'writer')
  const published = path.join(control, 'macos-native-installation.json'), source = published + '.pending'
  function check(b: Binding) {
    owner()
    const changed = b.host_boot_id !== boot
    if (b.owner_uid !== uid || b.scope !== selected.scope || b.data_dir !== data || b.install_root !== installRoot
      || b.machine !== macOriginalNative().macOriginalMachineBinding(b.installation_id)
      || !sameOriginal(b.control, macOriginalPath(control), changed) || !sameOriginal(b.data, macOriginalPath(data), changed)) fail()
  }
  function publication(prep: Preparation, file: string) {
    const wanted = { version: 1, binding: prep.binding, originals: prep.originals }
    const record = new ExecutionPlatformRecordFile(file, maximum, () => check(prep.binding),
      value => isDeepStrictEqual(value, wanted) ? wanted : fail(), fail)
    return { wanted, record }
  }
  function requirePublished(prep: Preparation, writerId?: FileId) {
    if (!prep.originals || !prep.publication || present(source)) return fail()
    check(prep.binding)
    const changed = prep.binding.host_boot_id !== boot
    const fd = fs.openSync(published, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      if (!sameOriginal(prep.publication, macOriginalPath(published, fd), changed)
        || !publication(prep, published).record.read() || !isDeepStrictEqual(job.read(), prep)) fail()
      verifyPrivateExecutionJournalDirectory(directory)
      if (!sameOriginal(prep.originals.directory, macOriginalPath(directory), changed)
        || writerId && !sameOriginal(prep.originals.writer, writerId, changed)) fail()
      macOriginalPath(published, fd)
    } finally { fs.closeSync(fd) }
  }
  return { owner, boot, job, directory, writer, published, source, uid, check, publication, requirePublished }
}

/** Only the verified installer holding the original installation operation lock calls this entry. */
export function enrollMacSeatbeltAccount(selected: Selection, fresh: boolean): void {
  if (!digest(selected.releaseId) || typeof selected.assertCurrent !== 'function') fail()
  const r = accountRecords(selected, selected.assertCurrent, true)
  let prep = r.job.confirmDurable()
  if (!prep) {
    if (!fresh || [r.directory, r.published, r.source, r.source + '.tmp'].some(present)) fail()
    const id = randomUUID()
    const binding: Binding = { installation_id: id, host_boot_id: r.boot, owner_uid: r.uid,
      machine: macOriginalNative().macOriginalMachineBinding(id), scope: selected.scope, install_root: selected.installRoot,
      data_dir: selected.dataDir, control: macOriginalPath(selected.registrationDir), data: macOriginalPath(selected.dataDir) }
    prep = { version: 1, release: selected.releaseId, binding, originals: null, publication: null }
    r.job.write(prep, prior => { if (prior) fail() })
    if (!isDeepStrictEqual(r.job.confirmDurable(), prep)) fail()
  }
  r.check(prep.binding)
  const changedBoot = prep.binding.host_boot_id !== r.boot
  const stage = path.join(selected.dataDir, '.macos-native-' + prep.binding.installation_id)
  const published = present(r.published)
  if (published) {
    if (present(stage)) fail()
    const fd = fs.openSync(r.writer, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
    try { r.requirePublished(prep, macOriginalPath(r.writer, fd)) } finally { fs.closeSync(fd) }
    return
  }
  if (prep.release !== selected.releaseId || prep.publication && !present(r.source)) fail()
  let directory = present(r.directory) ? r.directory : stage
  if (directory === r.directory && (!prep.publication || present(stage))) fail()
  if (!present(directory)) {
    if (prep.originals) fail()
    fs.mkdirSync(directory, { mode: 0o700 }); syncPrivateExecutionJournalDirectory(selected.dataDir)
  }
  verifyPrivateExecutionJournalDirectory(directory)
  const writerPath = () => path.join(directory, 'writer')
  let flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  if (!present(writerPath())) {
    if (prep.originals || fs.readdirSync(directory).length) fail()
    flags |= fs.constants.O_CREAT | fs.constants.O_EXCL
  }
  const fd = fs.openSync(writerPath(), flags, 0o600)
  try {
    if (!macOriginalNative().lockMacOriginalWriter(fd) || fs.fstatSync(fd).size) fail()
    const observed = () => ({ directory: macOriginalPath(directory), writer: macOriginalPath(writerPath(), fd) })
    const update = (next: Preparation) => {
      r.check(next.binding)
      r.job.write(next, previous => { if (!isDeepStrictEqual(previous, prep)) fail() })
      if (!isDeepStrictEqual(r.job.confirmDurable(), next)) fail()
      prep = next
    }
    if (!prep.originals) {
      if (!isDeepStrictEqual(fs.readdirSync(directory), ['writer']) || present(r.source)) fail()
      fs.fsyncSync(fd); syncPrivateExecutionJournalDirectory(directory)
      update({ ...prep, originals: observed() })
    }
    const check = () => {
      r.check(prep!.binding)
      const actual = observed(), original = prep!.originals!
      if (!sameOriginal(original.directory, actual.directory, changedBoot) || !sameOriginal(original.writer, actual.writer, changedBoot)
        || !isDeepStrictEqual(r.job.read(), prep)) fail()
    }
    check()
    const initial = new ExecutionPlatformRecordFile<never[]>(path.join(directory, 'native-work-bindings.json'), maximum, check,
      value => Array.isArray(value) && !value.length ? value : fail(), fail, !prep.publication)
    if (!present(path.join(directory, 'resource-commitments.json'))) {
      if (prep.publication) fail()
      DurableExecutionResourceLedger.initialize(directory)
    }
    if (initial.read() === null) {
      if (prep.publication) fail()
      initial.write([])
    }
    const balance = new PrivateExecutionJournal(directory, 'resource-commitments.json', maximum)
    if (!isDeepStrictEqual(fs.readdirSync(directory).sort(), ['native-work-bindings.json', 'resource-commitments.json', 'writer'])
      || !isDeepStrictEqual(balance.initial, { version: 3, baselines: [], pool_baselines: [], leases: [], commitments: [] })
      || !isDeepStrictEqual(initial.confirmDurable(), [])) fail()
    balance.confirmDurable()
    if (!prep.publication) {
      const { record, wanted } = r.publication(prep, r.source)
      if (record.read() === null) record.write(wanted)
      if (!isDeepStrictEqual(record.confirmDurable(), wanted)) fail()
    }
    const sourceFd = fs.openSync(r.source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      if (!prep.publication) update({ ...prep, publication: macOriginalPath(r.source, sourceFd) })
      if (!sameOriginal(prep!.publication!, macOriginalPath(r.source, sourceFd), changedBoot) || !r.publication(prep!, r.source).record.confirmDurable()) fail()
      check()
      const files = require('../../scripts/lib/process-identity.cjs')
      if (directory === stage) {
        files.renameDirectoryNoReplace(stage, r.directory); directory = r.directory
        syncPrivateExecutionJournalDirectory(selected.dataDir); check()
      }
      macOriginalPath(r.source, sourceFd)
      files.renameFileNoReplace(r.source, r.published)
      syncPrivateExecutionJournalDirectory(selected.registrationDir)
      r.requirePublished(prep!, observed().writer)
    } finally { fs.closeSync(sourceFd) }
  } finally { fs.closeSync(fd) }
}

/** The managed Core has authenticated its own generation. No missing original is created here. */
export function openRegisteredMacLedger(selected: Selection & { coreGeneration: string }, capacity: ExecutionResourceVector) {
  if (!digest(selected.releaseId) || typeof selected.assertCurrent !== 'function') fail()
  const r = accountRecords(selected, selected.assertCurrent, false), prep = r.job.confirmDurable() ?? fail()
  const current = () => r.requirePublished(prep)
  current()
  const instance = createHash('sha256').update(String(r.uid) + '\0' + selected.dataDir).digest('hex')
  return new MacSeatbeltWorkLedger({ ...selected, installRoot: selected.registrationDir, runtimeId: selected.coreGeneration, assertCurrent: current },
    r.directory, capacity, new Map([[instance, capacity]]), maximum, false, ids => r.requirePublished(prep, ids[3]))
}

/** Read-only diagnostic for an already selected data directory. It provides no writer or work authority. */
export function inspectMacSeatbeltRegistration(location: AccountLocation): void {
  const r = accountRecords(location, null, false), prep = r.job.read() ?? fail()
  verifyPrivateExecutionJournalDirectory(r.directory)
  const fd = fs.openSync(r.writer, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
  try { r.requirePublished(prep, macOriginalPath(r.writer, fd)) } finally { fs.closeSync(fd) }
}
