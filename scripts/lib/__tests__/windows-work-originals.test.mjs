import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { WindowsWorkOriginals } = require('../windows-work-originals.cjs')

const fileId = '21:' + '1'.repeat(32), dataId = '21:' + '2'.repeat(32), directoryId = '21:' + '3'.repeat(32)
const common = {
  owner: 'S-1-5-21-1-2-3-1001', machine_id: '4a496693-1b6e-47c5-9ae1-3c3d9494c147', data_id: dataId, parent_id: '21:' + '4'.repeat(32), directory_id: directoryId, file_id: fileId,
  installation_id: '6b952d25-1d12-4ab2-8ed3-6389415b2009'
}
const amount = { cpu_rate: 500, memory_bytes: 40000, pids: 4 }, limit = { cpu_rate: 1000, memory_bytes: 80000, pids: 8 }
const createRef = () => Object.freeze({ domain_id: randomUUID(), execution_id: 'builtin-shell-' + randomUUID(), kind: 'bash' })
const signal = () => new AbortController().signal
const check = () => { }
const unchangedProof = () => Object.freeze({ state: 'not_created' })
const mx = { pid: 71, parent: 33, started: '130000000000111111', owner: common.owner, executable: 'C:\\Crabot\\wxc-exec.exe' }
const observerId = { pid: 72, started: '130000000000111122', owner: common.owner, result_id: '21:' + '5'.repeat(32) }
const stop = () => Object.freeze({ state: 'stopped', active_processes: 0, process: mx, exit_code: 9 })
function fixture(t, observation = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-win-original-account-')), file = path.join(d, 'work.sqlite')
  fs.writeFileSync(file, '', { flag: 'wx' })
  const opened = [], env = { binding: { ...common }, boot: randomUUID(), core: randomUUID(), holder: true, seen: null, calls: 0, closed: 0 }
  t.after(() => {
    for (const a of opened) a.close()
    fs.rmSync(d, { recursive: true, force: true })
  })
  function open(fresh = false) {
    const result = new WindowsWorkOriginals({
      file, fresh, binding: { ...env.binding }, assertCurrent() { if (!env.holder) throw Error('lost writer') }, close() { env.closed++ }
    }, { boot_id: env.boot, core_id: env.core, core: { pid: 4, started: '130000000000000001' }, budget: limit, per_work: amount },
      {
        ...observation,
        confirm(row) {
          env.calls++
          return env.seen?.identity === row.work_id ? { work_id: row.work_id, boot_id: row.boot_id, ...env.seen.result } : undefined
        }
      })
    opened.push(result)
    return result
  }
  return { open, env, file }
}
test('account refuses creation at normal open and remembers two reservations with independent resource limits', async t => {
  const { open, env } = fixture(t)
  assert.throws(() => open(false))
  const work = open(true), a = createRef(), b = createRef()
  await work.bind(a, signal(), check)
  await work.bind(b, signal(), check)
  const rejected = createRef()
  await assert.rejects(work.bind(rejected, signal(), check), { code: 'CAPACITY_WAIT' })
  assert.equal(await work.settleOriginal(rejected, unchangedProof()), true)
  assert.equal(await work.settleOriginal(Object.freeze({ ...rejected }), unchangedProof()), false)
  assert.deepEqual(work.usage(), { cpu_rate: 1000, memory_bytes: 80000, pids: 8 })
  await assert.rejects(work.bind(Object.freeze({ ...a }), signal(), check))
  assert.equal(await work.settleOriginal(Object.freeze({ ...a }), unchangedProof()), false)
  work.close()
  env.core = randomUUID()
  const re = open(false)
  assert.equal(re.usage().pids, 8)
  const result = await re.recover(check)
  assert.deepEqual(result, { released: 2, held: 0 })
  assert.equal((await re.recover(check)).released, 0)
})
test('unknown launch keeps its original reserved share after successor opens, leaving the other share usable', async t => {
  const { open, env } = fixture(t), old = open(true), a = createRef(), b = createRef()
  await old.bind(a, signal(), check)
  old.markCreating(a)
  assert.equal(await old.settleOriginal(a, unchangedProof()), false)
  old.close()
  env.core = randomUUID()
  const re = open()
  assert.deepEqual(await re.recover(check), { released: 0, held: 1 })
  await re.bind(b, signal(), check)
  assert.equal(await re.settleOriginal(b, unchangedProof()), true)
  assert.equal(await re.settleOriginal(b, unchangedProof()), true)
  assert.equal(re.usage().pids, 4)
  assert.equal(await re.reconcileOriginal({ domain_id: a.domain_id, execution_id: a.execution_id }, check), false)
})
test('original exit needs actual observer, matching process birth, zero members and confirmed observer exit', async t => {
  const { open, env } = fixture(t), work = open(true), a = createRef()
  await work.bind(a, signal(), check)
  work.markCreating(a)
  const row = work.markObserved(a, mx, observerId)
  env.seen = { identity: row.work_id, result: { core_exited: true, mxc_pid: mx.pid, mxc_started: mx.started, exit_code: 9, active_processes: 0, observer_pid: observerId.pid, observer_started: observerId.started, observer_exited: false, result_id: observerId.result_id } }
  assert.equal(await work.settleOriginal(a, stop()), false)
  Object.assign(env.seen.result, { observer_exited: true, mxc_started: '130000000000111112' })
  assert.equal(await work.settleOriginal(a, stop()), false)
  Object.assign(env.seen.result, { mxc_started: mx.started, active_processes: 1 })
  assert.equal(await work.settleOriginal(a, stop()), false)
  Object.assign(env.seen.result, { active_processes: 0 })
  assert.equal(await work.settleOriginal(a, { ...stop(), exit_code: 0 }), false)
  assert.equal(await work.settleOriginal(a, stop()), true)
  assert.equal(work.usage().pids, 0)
})
test('successor can return only the original witnessed domain, and a different kernel alone cannot clear work', async t => {
  const { open, env } = fixture(t), work = open(true), a = createRef()
  await work.bind(a, signal(), check)
  work.markCreating(a)
  const row = work.markObserved(a, mx, observerId)
  work.close()
  env.core = randomUUID()
  env.boot = randomUUID()
  const later = open()
  assert.deepEqual(await later.recover(check), { released: 0, held: 1 })
  assert.equal(await later.reconcileOriginal({ domain_id: a.domain_id, execution_id: 'builtin-shell-' + randomUUID() }, check), false)
  env.seen = { identity: row.work_id, result: { core_exited: true, mxc_pid: mx.pid, mxc_started: mx.started, exit_code: 9, active_processes: 0, observer_pid: observerId.pid, observer_started: observerId.started, observer_exited: true, result_id: observerId.result_id } }
  assert.equal(await later.reconcileOriginal(a, check), true)
  assert.equal(await later.reconcileOriginal(a, check), true)
  assert.equal(later.usage().pids, 0)
})
test('wrong owner, data directory and original file identity cannot adopt an earlier database', async t => {
  const { open, env } = fixture(t), a = open(true)
  a.close()
  for (const [name, bad] of [['owner', 'S-1-5-21-1-2-3-1010'], ['file_id', '42:' + 'f'.repeat(32)], ['data_id', '42:' + 'b'.repeat(32)], ['installation_id', randomUUID()]]) {
    const old = env.binding[name]
    env.binding[name] = bad
    assert.throws(() => open(false))
    env.binding[name] = old
  }
  const b = open(false), ref = createRef()
  await b.bind(ref, signal(), check)
  env.holder = false
  assert.equal(await b.settleOriginal(ref, unchangedProof()), false)
  env.holder = true
  assert.equal(b.usage().pids, 4)
})


function installationFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-work-selection-'))
  const install = path.join(root, 'selected'), data = path.join(root, 'data')
  const parent = path.join(install, 'app'), dir = path.join(parent, 'work-quotas'), file = path.join(dir, 'work.sqlite')
  fs.mkdirSync(parent, { recursive: true })
  fs.mkdirSync(data)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  let available = true
  const pins = new Set(), held = new Set(), ids = new Map()
  const fileKey = p => {
    const s = fs.statSync(p, { bigint: true })
    return s.dev + ':' + s.ino.toString(16).padStart(32, '0')
  }
  const subject = {
    install_root: install, data_dir: data, installation_id: common.installation_id, owner: common.owner,
    assertCurrent() { if (!available) throw Error('selection revoked') }
  }
  const machine = common.machine_id
  const native = {
    isWindowsExecutionStandardUser: () => true,
    writePrivateFile: (p, text) => fs.writeFileSync(p, text, { flag: 'wx', mode: 0o600 }),
    renameFileNoReplace(a, b) { assert.equal(fs.existsSync(b), false); fs.renameSync(a, b) },
    isPrivateDirectory: p => fs.lstatSync(p).isDirectory(),
    isOwnerOnlyFile: p => !p.endsWith('foreign') && fs.lstatSync(p).isFile(),
    createPrivateDirectory: p => fs.mkdirSync(p, { mode: 0o700 }),
    pinDirectory(p) {
      const token = { p, identity: fileKey(p) }
      pins.add(token)
      return token
    },
    releaseDirectoryPin(p) { assert.ok(pins.delete(p)) },
    inspectDirectoryFileId: fileKey,
    readWindowsWorkObservation(journal, slot, expected) {
      assert.equal(expected, null, 'directory discovery must not query a process')
      assert.ok(held.has(journal))
      const f = path.join(dir, 'observer-' + String(slot).padStart(2, '0') + '.bin')
      return fs.existsSync(f) ? { file_id: fileKey(f) } : null
    },
    openWindowsWorkJournal(pin, expected) {
      assert.ok(pins.has(pin) && pin.p === dir && !held.size)
      if (expected === 'create') fs.writeFileSync(file, '', { flag: 'wx' })
      else assert.equal(expected, fileKey(file))
      const token = { id: fileKey(file) }
      held.add(token)
      return token
    },
    inspectWindowsWorkJournal(token) {
      assert.ok(held.has(token))
      assert.equal(token.id, fileKey(file))
      return { owner: subject.owner, machine_id: machine, file_id: token.id, parent_id: fileKey(parent), directory_id: fileKey(dir), bytes: fs.statSync(file).size }
    },
    closeWindowsWorkJournal(p) { assert.ok(held.delete(p)) }
  }
  const runtime = { boot_id: randomUUID(), core_id: randomUUID(), core: { pid: 14, started: '10000001' }, per_work: amount, budget: limit }
  return { subject, dir, file, data, parent, runtime, native, pins, held, revoke() { available = false }, fileKey }
}
test('desktop registration publishes only its original, retries a torn first launch and never recreates a missing account', t => {
  const { prepareDesktopWorkAccount } = require('../windows-work-registration.cjs')
  const f = installationFixture(t)
  const prepare = fresh => prepareDesktopWorkAccount(f.subject, fresh, f.native)
  assert.throws(() => prepare(false))
  assert.equal(fs.existsSync(f.dir), false)
  const publish = f.native.renameFileNoReplace
  f.native.renameFileNoReplace = () => { throw Error('interrupted before publication') }
  assert.throws(() => prepare(true), /interrupted/)
  const id = f.fileKey(f.file)
  f.native.renameFileNoReplace = publish
  const original = prepare(false)
  assert.equal(original.file_id, id)
  assert.deepEqual(prepare(false), original)
  assert.equal(f.pins.size + f.held.size, 0)
  fs.renameSync(f.file, f.file + '.saved')
  assert.throws(() => prepare(false))
  assert.throws(() => prepare(true))
  assert.equal(fs.existsSync(f.file), false)
  fs.writeFileSync(f.file, '')
  assert.throws(() => prepare(false))
  assert.equal(fs.statSync(f.file).size, 0)
})

test('desktop reopens only the same unfinished registration, even before the first SQLite write', t => {
  const { prepareDesktopWorkAccount } = require('../windows-work-registration.cjs')
  const f = installationFixture(t), write = f.native.writePrivateFile
  f.native.writePrivateFile = (p, data) => { write(p, data); throw Error('interrupted after identity') }
  assert.throws(() => prepareDesktopWorkAccount(f.subject, true, f.native), /interrupted/)
  assert.equal(fs.statSync(f.file).size, 0)
  const id = f.fileKey(f.file)
  assert.throws(() => prepareDesktopWorkAccount({ ...f.subject, installation_id: randomUUID() }, false, f.native))
  assert.equal(fs.statSync(f.file).size, 0)
  assert.equal(prepareDesktopWorkAccount(f.subject, false, f.native).file_id, id)
  assert.ok(fs.statSync(f.file).size > 0)
  fs.truncateSync(f.file)
  assert.throws(() => prepareDesktopWorkAccount(f.subject, false, f.native))
  assert.equal(fs.statSync(f.file).size, 0)
})

test('only the admitted successor can return a witnessed original on desktop restart', async t => {
  const { prepareDesktopWorkAccount, recoverDesktopWorkAccount } = require('../windows-work-registration.cjs')
  const f = installationFixture(t), pending = createRef(), witnessed = createRef()
  const identity = prepareDesktopWorkAccount(f.subject, true, f.native)
  const open = () => require('../windows-work-originals.cjs').openWindowsWorkOriginals(f.subject, identity, f.runtime, { confirm() {} }, f.native)
  const work = open()
  await work.bind(pending, signal(), check)
  work.markCreating(pending)
  await work.bind(witnessed, signal(), check)
  work.markCreating(witnessed)
  const row = work.markObserved(witnessed, mx, observerId)
  const generation = randomUUID()
  const recover = (owner = f.subject, id = generation) => recoverDesktopWorkAccount(owner, id, f.native)
  await assert.rejects(recover())
  work.close()
  let verified = false
  f.native.readWindowsWorkObservation = (_journal, slot, original) => {
    assert.equal(slot, 1)
    assert.deepEqual(original, row)
    return { work_id: row.work_id, boot_id: row.boot_id, file_id: row.observer.result_id,
      core_pid: row.core.pid, core_started: row.core.started, core_exited: verified,
      mxc_pid: mx.pid, mxc_started: mx.started, observer_pid: observerId.pid,
      observer_started: observerId.started, observer_exited: true, active_processes: 0, exit_code: 9 }
  }
  await assert.rejects(recover({ ...f.subject, installation_id: randomUUID() }))
  assert.deepEqual(await recover(), { released: 0, held: 2 })
  verified = true
  assert.deepEqual(await recover(f.subject, f.runtime.core_id), { released: 0, held: 2 })
  assert.deepEqual(await recover(), { released: 1, held: 1 })
  assert.deepEqual(await recover(), { released: 0, held: 1 })
  const reopened = open()
  assert.deepEqual(reopened.usage(), amount)
  reopened.close()
  assert.equal(f.pins.size + f.held.size, 0)
  f.revoke()
  await assert.rejects(recover())
})

test('a missing, linked or untrusted registration is never repaired by opening the desktop Core', async t => {
  const { prepareDesktopWorkAccount, recoverDesktopWorkAccount } = require('../windows-work-registration.cjs')
  const f = installationFixture(t)
  prepareDesktopWorkAccount(f.subject, true, f.native)
  const file = path.join(f.parent, 'work-quotas.json')
  const read = () => recoverDesktopWorkAccount(f.subject, randomUUID(), f.native)
  fs.linkSync(file, file + '.other')
  await assert.rejects(read())
  fs.unlinkSync(file)
  await assert.rejects(read())
  assert.throws(() => prepareDesktopWorkAccount(f.subject, false, f.native))
  assert.equal(fs.existsSync(file), false)
  fs.renameSync(file + '.other', file)
  f.native.isOwnerOnlyFile = () => false
  await assert.rejects(read())
  assert.equal(f.held.size + f.pins.size, 0)
})
test('only the existing installer prepares or resumes the original file and returns independently verified data and app IDs', async t => {
  const f = installationFixture(t)
  const api = require('../windows-work-originals.cjs')
  let saved
  assert.throws(() => api.prepareWindowsWorkOriginals(f.subject, {
    state: 'first', rememberOriginal(record) {
      saved = structuredClone(record)
      throw Error('install job lost response after persisting identity')
    }
  }, f.native), /lost response/)
  assert.equal(fs.statSync(f.file).size, 0)
  assert.equal(saved.parent_id, f.fileKey(f.parent))
  assert.equal(saved.data_id, f.fileKey(f.data))
  assert.notEqual(saved.data_id, saved.parent_id)
  assert.throws(() => api.prepareWindowsWorkOriginals(f.subject, { state: 'first', rememberOriginal() { } }, f.native))
  const observer = { confirm() { return undefined } }
  assert.throws(() => api.openWindowsWorkOriginals(f.subject, saved, f.runtime, observer, f.native))
  const resumed = api.prepareWindowsWorkOriginals(f.subject, { state: 'resume', record: saved }, f.native)
  assert.deepEqual(resumed, saved)
  const originals = api.openWindowsWorkOriginals(f.subject, saved, f.runtime, observer, f.native)
  await originals.bind(createRef(), signal(), check)
  assert.equal(originals.usage().pids, 4)
  originals.close()
  assert.equal(f.held.size, 0)
  assert.equal(f.pins.size, 0)
  fs.renameSync(f.file, f.file + '.prior')
  assert.throws(() => api.openWindowsWorkOriginals(f.subject, saved, f.runtime, observer, f.native))
  assert.equal(fs.existsSync(f.file), false)
  fs.renameSync(f.file + '.prior', f.file)
  for (const key of ['directory_id', 'parent_id', 'data_id']) {
    assert.throws(() => api.openWindowsWorkOriginals(f.subject, { ...saved, [key]: '8:' + 'b'.repeat(32) }, f.runtime, observer, f.native))
  }
  fs.writeFileSync(f.file + '-wal', 'unexpected')
  assert.throws(() => api.openWindowsWorkOriginals(f.subject, saved, f.runtime, observer, f.native))
  fs.unlinkSync(f.file + '-wal')
  fs.linkSync(f.file, f.file + '-journal')
  assert.throws(() => api.openWindowsWorkOriginals(f.subject, saved, f.runtime, observer, f.native))
  fs.unlinkSync(f.file + '-journal')
  assert.equal(f.held.size, 0)
  assert.equal(f.pins.size, 0)
})
test('published-file verification refuses an empty original and never consumes an untrusted first-install response', t => {
  const api = require('../windows-work-originals.cjs')
  const f = installationFixture(t)
  let saved
  assert.throws(() => api.prepareWindowsWorkOriginals(f.subject, {
    state: 'first',
    rememberOriginal(record) { saved = { ...record }; return { ...record, data_id: record.parent_id } }
  }, f.native))
  assert.equal(fs.statSync(f.file).size, 0)
  assert.throws(() => api.prepareWindowsWorkOriginals(f.subject, { state: 'verify', record: saved }, f.native))
  assert.equal(fs.statSync(f.file).size, 0)
  assert.deepEqual(api.prepareWindowsWorkOriginals(f.subject, { state: 'resume', record: saved }, f.native), saved)
  assert.deepEqual(api.prepareWindowsWorkOriginals(f.subject, { state: 'verify', record: saved }, f.native), saved)
})

test('only the exact charged reference can start its own bounded observer slot and bind an ordinary distinct witness', async t => {
  const { open, env } = fixture(t)
  const records = open(true), first = createRef(), second = createRef()
  await records.bind(first, signal(), check)
  await records.bind(second, signal(), check)
  assert.throws(() => records.markCreating(Object.freeze({ ...first })))
  const a = records.markCreating(first), b = records.markCreating(second)
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.resources))
  assert.notEqual(a.work_id, b.work_id)
  assert.deepEqual([a.slot, b.slot], [0, 1])
  assert.equal(a.boot_id, env.boot)
  assert.deepEqual(a.resources, amount)
  assert.throws(() => records.markCreating(first))
  const matching = { ...observerId, owner: common.owner, result_id: '21:' + '5'.repeat(32) }
  for (const invalid of [
    { ...matching, owner: 'S-1-5-21-1-2-3-1002' },
    { ...matching, pid: mx.pid },
    { ...matching, result_id: common.file_id },
  ]) {
    assert.throws(() => records.markObserved(first, mx, invalid))
  }
  const result = records.markObserved(first, mx, matching)
  assert.equal(result.work_id, a.work_id)
  assert.deepEqual(records.usage(), limit)
})

test('a funded creation ticket admits one original observer, and cannot be reused across a sibling or after an uncertain bind', async t => {
  const business = {cpu_rate:400,memory_bytes:39000,pids:3}
  const witness = {cpu_rate:100,memory_bytes:1000,pids:1}
  const job = Object.freeze({})
  const entered=Promise.withResolvers(),resume=Promise.withResolvers()
  const {open} = fixture(t, {budget:witness, async bind(request) {
    assert.equal(request.work,job)
    assert.equal(request.ticket.slot,0)
    assert.equal(request.ticket.resources.pids,4)
    entered.resolve()
    await resume.promise
    return { mxc:mx, observer:observerId }
  }})
  const originals=open(true),a=createRef(),b=createRef()
  await originals.bind(a,signal(),check);await originals.bind(b,signal(),check)
  assert.throws(()=>originals.markCreating(a,{...business,pids:4}))
  const ticket=originals.markCreating(a,business), other=originals.markCreating(b,business)
  await assert.rejects(originals.bindSuspended(b,ticket,job,signal()))
  const bind=originals.bindSuspended(a,ticket,job,signal())
  await entered.promise
  await assert.rejects(originals.bindSuspended(a,ticket,job,signal()))
  await assert.rejects(originals.bindSuspended(a,other,job,signal()))
  resume.resolve()
  assert.equal(await bind,true)
  await assert.rejects(originals.bindSuspended(a,ticket,job,signal()))
  assert.deepEqual(originals.usage(),limit)
})

test('an observation alone cannot credit an active Core before its ordinary work handle is closed', async t => {
  const {open,env}=fixture(t), originals=open(true),ref=createRef()
  await originals.bind(ref,signal(),check)
  originals.markCreating(ref)
  const row=originals.markObserved(ref,mx,observerId)
  env.seen={identity:row.work_id,result:{mxc_pid:mx.pid,mxc_started:mx.started,exit_code:9,active_processes:0,
    observer_pid:observerId.pid,observer_started:observerId.started,observer_exited:true,result_id:observerId.result_id}}
  assert.deepEqual(await originals.recover(check),{released:0,held:1})
  assert.equal(await originals.reconcileOriginal(ref,check),false)
  assert.equal(await originals.settleOriginal(ref,stop()),true)
})

test('reopening the original account permits only bounded observer files with an original slot', async t => {
  const api=require('../windows-work-originals.cjs')
  const f=installationFixture(t), dir=path.dirname(f.file)
  const original=api.prepareWindowsWorkOriginals(f.subject,{state:'first',rememberOriginal:r=>r},f.native)
  const reopen=()=>api.openWindowsWorkOriginals(f.subject,original,f.runtime,{confirm:()=>undefined},f.native)
  const work=reopen(),ref=createRef()
  await work.bind(ref,signal(),check);work.markCreating(ref);work.close()
  const fixed=path.join(dir,'observer-00.bin')
  fs.writeFileSync(fixed,'',{flag:'wx'})
  const held=reopen()
  assert.equal((await held.recover(check)).held,1)
  held.close()
  for (const bad of ['observer-01.bin','observer-32.bin','observer-0.bin','other.bin']) {
    const name=path.join(dir,bad);fs.writeFileSync(name,'',{flag:'wx'})
    assert.throws(reopen);fs.unlinkSync(name)
  }
  fs.writeFileSync(fixed,Buffer.alloc(125))
  assert.throws(reopen)
  fs.unlinkSync(fixed);fs.linkSync(f.file,fixed)
  assert.throws(reopen)
})

test('a replaced observation file keeps its own reservation while the successor can use the sibling budget', async t => {
  const api=require('../windows-work-originals.cjs')
  const f=installationFixture(t)
  const original=api.prepareWindowsWorkOriginals(f.subject,{state:'first',rememberOriginal:r=>r},f.native)
  const observer={confirm:()=>undefined}
  const open=()=>api.openWindowsWorkOriginals(f.subject,original,f.runtime,observer,f.native)
  const first=open(), work=createRef(), sibling=createRef()
  await first.bind(work,signal(),check)
  first.markCreating(work)
  const file=path.join(f.dir,'observer-00.bin')
  fs.writeFileSync(file,'',{flag:'wx'})
  first.markObserved(work,mx,{...observerId,result_id:f.fileKey(file)})
  first.close()
  fs.renameSync(file,path.join(f.data,'old-result'))
  fs.writeFileSync(file,'',{flag:'wx'})
  f.runtime.core_id=randomUUID()
  const next=open()
  t.after(()=>next.close())
  assert.deepEqual(await next.recover(check),{released:0,held:1})
  await next.bind(sibling,signal(),check)
  assert.deepEqual(next.usage(),limit)
  assert.equal(await next.settleOriginal(sibling,unchangedProof()),true)
  assert.deepEqual(next.usage(),amount)
})
