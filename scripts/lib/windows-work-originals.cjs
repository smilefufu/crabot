'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { DatabaseSync } = require('node:sqlite')

const fileId = /^[0-9]{1,20}:[0-9a-f]{32}$/
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const positive = n => Number.isSafeInteger(n) && n > 0
const isUuid = text => typeof text === 'string' && uuid.test(text) && text !== '00000000-0000-0000-0000-000000000000'
const generation = text => typeof text === 'string' && /^[1-9][0-9]{0,19}$/.test(text)
const selectedKeys = ['installation_id', 'machine_id', 'owner', 'data_id', 'parent_id', 'directory_id', 'file_id']
const resourceNames = ['cpu_rate', 'memory_bytes', 'pids']
const phases = ['reserved', 'creating', 'observing', 'settled']
const createTable = 'CREATE TABLE original (one INTEGER PRIMARY KEY CHECK(one=1), binding TEXT NOT NULL, slots TEXT NOT NULL CHECK(length(slots)<=131072)) STRICT'
const unavailable = (code = 'NOT_READY') => Object.assign(Error('Windows 原工作额度记录无法核实。请在原安装中重新核实。'), { code })
function requireOriginal(test) { if (!test) throw unavailable() }
function vector(value) {
  requireOriginal(value && resourceNames.every(k => positive(value[k])) && value.cpu_rate <= 10000)
  return Object.fromEntries(resourceNames.map(k => [k, value[k]]))
}
function binding(value) {
  requireOriginal(value && isUuid(value.installation_id) && isUuid(value.machine_id) && /^S-1-[0-9]+(?:-[0-9]+){1,15}$/.test(value.owner)
    && ['data_id', 'parent_id', 'directory_id', 'file_id'].every(k => typeof value[k] === 'string' && fileId.test(value[k])))
  return Object.fromEntries(selectedKeys.map(k => [k, value[k]]))
}
function isDomain(d) {
  return !!d && isUuid(d.domain_id) && typeof d.execution_id === 'string' && /^(?:builtin-shell|mcp)-[0-9a-f-]{36}$/.test(d.execution_id)
    && isUuid(d.execution_id.slice(-36))
}
function processId(identity) {
  requireOriginal(identity && positive(identity.pid) && identity.pid <= 0x7fffffff && generation(identity.started))
  return { pid: identity.pid, started: identity.started }
}
function checkedRows(encoded) {
  requireOriginal(typeof encoded === 'string' && encoded.length <= 131072)
  const rows = JSON.parse(encoded)
  requireOriginal(Array.isArray(rows) && rows.length <= 32)
  const domains = new Set(), execs = new Set(), workIds = new Set()
  for (const r of rows) {
    requireOriginal(r && isDomain(r) && isUuid(r.work_id) && isUuid(r.boot_id) && isUuid(r.core_id) && phases.includes(r.phase)
      && isDeepStrictEqual(Object.keys(r).sort(), ['boot_id', 'core', 'core_id', 'domain_id', 'execution_id', 'mxc', 'observer', 'phase', 'proof', 'resources', 'work_id'])
      && !domains.has(r.domain_id) && !execs.has(r.execution_id) && !workIds.has(r.work_id) && isDeepStrictEqual(vector(r.resources), r.resources))
    requireOriginal(isDeepStrictEqual(processId(r.core), r.core))
    if (r.phase === 'settled') {
      if (r.proof === 'not_created') requireOriginal(r.mxc === null && r.observer === null)
      else requireOriginal(Number.isInteger(r.proof) && r.proof >= 0 && r.proof <= 0xffffffff && r.mxc && r.observer)
    } else requireOriginal(r.proof === null)
    if (r.phase === 'observing' || r.mxc !== null || r.observer !== null) {
      requireOriginal((r.phase === 'observing' || r.phase === 'settled') && r.mxc && r.observer && isDeepStrictEqual(processId(r.mxc), r.mxc)
        && isDeepStrictEqual(Object.keys(r.observer).sort(), ['pid', 'result_id', 'started'])
        && typeof r.observer.result_id === 'string' && fileId.test(r.observer.result_id))
      processId(r.observer)
    }
    domains.add(r.domain_id)
    execs.add(r.execution_id)
    workIds.add(r.work_id)
  }
  return rows
}
function sameDomain(row, domain) { return row.domain_id === domain.domain_id && row.execution_id === domain.execution_id }
function matchesRecordedExit(row, outcome) {
  return !!outcome && outcome.work_id === row.work_id && outcome.boot_id === row.boot_id
    && outcome.mxc_pid === row.mxc.pid && outcome.mxc_started === row.mxc.started && outcome.active_processes === 0
    && Number.isSafeInteger(outcome.exit_code) && outcome.exit_code >= 0 && outcome.exit_code <= 0xffffffff
    && outcome.observer_pid === row.observer.pid && outcome.observer_started === row.observer.started
    && outcome.observer_exited === true && outcome.result_id === row.observer.result_id
}
function usage(rows) {
  const value = { cpu_rate: 0, memory_bytes: 0, pids: 0 }
  for (const r of rows) if (r.phase !== 'settled') for (const k of resourceNames) {
    value[k] += r.resources[k]
    requireOriginal(Number.isSafeInteger(value[k]))
  }
  return value
}

function readRows(db, identity) {
  const record = db.prepare('SELECT binding,slots FROM original WHERE one=1').get()
  requireOriginal(record && isDeepStrictEqual(JSON.parse(record.binding), identity))
  return checkedRows(record.slots)
}

function openDatabase(lease) {
  const identity = binding(lease.binding)
  lease.assertCurrent()
  const stat = fs.lstatSync(lease.file)
  requireOriginal(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= 262144)
  requireOriginal(lease.fresh === (stat.size === 0))
  const db = new DatabaseSync(lease.file, { allowExtension: false })
  try {
    db.exec('PRAGMA trusted_schema=OFF;PRAGMA temp_store=MEMORY;PRAGMA synchronous=EXTRA')
    const settings = [
      ['PRAGMA locking_mode=EXCLUSIVE', 'exclusive'], ['PRAGMA journal_mode', 'delete'],
      ['PRAGMA synchronous', 3], ['PRAGMA page_size', 4096], ['PRAGMA max_page_count=64', 64]
    ]
    for (const [statement, expected] of settings) {
      requireOriginal(Object.values(db.prepare(statement).get())[0] === expected)
    }
    db.exec('BEGIN EXCLUSIVE')
    if (lease.fresh) {
      db.exec(createTable)
      db.prepare('INSERT INTO original VALUES(1,?,?)').run(JSON.stringify(identity), '[]')
    }
    const objects = db.prepare('SELECT sql FROM sqlite_schema').all()
    requireOriginal(objects.length === 1 && objects[0].sql === createTable && db.prepare('PRAGMA quick_check').get().quick_check === 'ok')
    const rows = readRows(db, identity)
    lease.verifyObserverSlots?.(rows)
    lease.assertCurrent()
    db.exec('COMMIT')
    readRows(db, identity)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

// The caller is the selected installation, holding the original install lock for preparation.
// A normal Core receives a previously published identity; it has no create-on-missing path.
function acquireJournal(selection, expected, prepare, native) {
  selection.assertCurrent()
  requireOriginal(isUuid(selection.installation_id) && typeof selection.owner === 'string'
    && native.isWindowsExecutionStandardUser() === true)
  const install = selection.install_root, data = selection.data_dir
  requireOriginal(path.isAbsolute(install) && path.normalize(install) === install && path.isAbsolute(data) && path.normalize(data) === data)
  const parent = path.join(install, 'app'), directory = path.join(parent, 'work-quotas')
  const apart = value => value === '..' || value.startsWith('..' + path.sep) || path.isAbsolute(value)
  requireOriginal(apart(path.relative(data, directory)) && apart(path.relative(directory, data)))
  if (process.platform === 'win32') requireOriginal(/^[a-z]:\\/i.test(install) && /^[a-z]:\\/i.test(data))
  const file = path.join(directory, 'work.sqlite')
  const pins = []
  let handle, closed = false
  function pin(name) {
    const value = native.pinDirectory(name)
    pins.push(value)
    return value
  }
  function close() {
    if (closed) return
    closed = true
    try {
      if (handle) native.closeWindowsWorkJournal(handle)
    } finally {
      while (pins.length) native.releaseDirectoryPin(pins.pop())
    }
  }
  try {
    pin(install)
    const originalData = pin(data), originalParent = pin(parent)
    if (prepare === 'first' && !fs.existsSync(directory)) native.createPrivateDirectory(directory)
    const originalDirectory = pin(directory)
    requireOriginal(native.isPrivateDirectory(directory) === true)
    const wanted = expected ? binding(expected) : undefined
    requireOriginal(prepare === 'first' ? !wanted : !!wanted)
    selection.assertCurrent()
    handle = native.openWindowsWorkJournal(originalDirectory, wanted ? wanted.file_id : 'create')
    const first = native.inspectWindowsWorkJournal(handle)
    const identity = Object.freeze(binding({
      installation_id: selection.installation_id, owner: first.owner, machine_id: first.machine_id,
      parent_id: first.parent_id, directory_id: first.directory_id,
      data_id: originalData.identity, file_id: first.file_id
    }))
    requireOriginal(identity.owner === selection.owner && identity.parent_id === originalParent.identity
      && identity.directory_id === originalDirectory.identity && (!wanted || isDeepStrictEqual(identity, wanted)))
    function assertCurrent() {
      selection.assertCurrent()
      requireOriginal(!closed && native.isWindowsExecutionStandardUser() === true && native.isPrivateDirectory(directory) === true)
      const opened = native.inspectWindowsWorkJournal(handle)
      requireOriginal(opened.owner === identity.owner && opened.machine_id === identity.machine_id && opened.file_id === identity.file_id
        && opened.directory_id === identity.directory_id && opened.parent_id === identity.parent_id
        && native.inspectDirectoryFileId(data) === identity.data_id && native.inspectDirectoryFileId(parent) === identity.parent_id
        && native.inspectDirectoryFileId(directory) === identity.directory_id)
    }
    assertCurrent()
    // SQLite may need to roll back a private journal from an interrupted transaction.
    // Other files, links and alternate journal modes have never been published here.
    const observers = []
    const entries = fs.opendirSync(directory)
    try {
      for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
        if (entry.name === 'work.sqlite') continue
        const name = /^observer-(0[0-9]|[12][0-9]|3[01])\.bin$/.exec(entry.name)
        if (name) {
          const slot = Number(name[1]), leaf = path.join(directory, entry.name), st = fs.lstatSync(leaf)
          requireOriginal(st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size <= 124 && native.isOwnerOnlyFile(leaf) === true)
          const original = native.readWindowsWorkObservation(handle, slot, null)
          requireOriginal(original && fileId.test(original.file_id))
          observers.push(slot)
          continue
        }
        requireOriginal(entry.name === 'work.sqlite-journal')
        const candidate = path.join(directory, entry.name), stat = fs.lstatSync(candidate)
        requireOriginal(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= 524288
          && native.isOwnerOnlyFile(candidate) === true)
      }
    } finally { entries.closeSync() }
    function verifyObserverSlots(rows) {
      for (const slot of observers) {
        // An unexplained file blocks the store. A known slot is independently checked
        // against its original receipt before any process query or credit for that work.
        const row = rows[slot]
        requireOriginal(row && (row.phase === 'creating' || row.observer))
      }
    }
    return Object.freeze({ file, nativeJournal: handle, binding: identity, fresh: !!prepare && first.bytes === 0, assertCurrent, verifyObserverSlots, close })
  } catch (error) {
    close()
    throw error
  }
}

function prepareWindowsWorkOriginals(selection, preparation, native = require('./process-identity.cjs')) {
  const state = preparation?.state
  requireOriginal(state === 'first' && typeof preparation.rememberOriginal === 'function' || (state === 'resume' || state === 'verify') && preparation.record)
  const lease = acquireJournal(selection, preparation.record, state === 'verify' ? undefined : state, native)
  try {
    if (state === 'first') {
      // Only a read-back of the installation's own durable record can authorize initial SQLite materialization.
      requireOriginal(isDeepStrictEqual(preparation.rememberOriginal(lease.binding), lease.binding))
    }
    openDatabase(lease).close()
    lease.assertCurrent()
    return lease.binding
  } finally { lease.close() }
}

function openWindowsWorkOriginals(selection, record, runtime, observer, native = require('./process-identity.cjs')) {
  return new WindowsWorkOriginals(acquireJournal(selection, record, undefined, native), runtime, observer)
}

// Recovery can precede workload qualification. It never creates a work budget, a job or a new observer.
const recoveryOnly = Symbol('recover')
async function recoverWindowsWorkOriginals(selection, record, generation, native) {
  const { confirmWindowsWorkExit } = require('./windows-work-observer.cjs')
  const prior = new WindowsWorkOriginals(acquireJournal(selection, record, undefined, native),
    { core_id: generation }, { confirm: confirmWindowsWorkExit.bind(null, native) }, recoveryOnly)
  try { return await prior.recover(selection.assertCurrent) }
  finally { prior.close() }
}

/** One native private writer owns this database. Neither callers nor the observer can credit a work slot. */
class WindowsWorkOriginals {
  #db
  #lease
  #selected
  #runtime
  #budget
  #work
  #observer
  #closed = false
  #references = new WeakMap()
  #uncharged = new WeakSet()
  #tickets = new WeakMap()
  constructor(lease, runtime, observer, mode) {
    this.#lease = lease
    try {
      lease.assertCurrent()
      this.#selected = binding(lease.binding)
      requireOriginal(isUuid(runtime.core_id) && typeof observer?.confirm === 'function')
      this.#runtime = { core_id: runtime.core_id }
      if (mode !== recoveryOnly) {
        requireOriginal(isUuid(runtime.boot_id))
        this.#runtime.boot_id = runtime.boot_id
        this.#runtime.core = processId(runtime.core)
        this.#budget = vector(runtime.budget)
        this.#work = vector(runtime.per_work)
        requireOriginal(resourceNames.every(k => this.#work[k] <= this.#budget[k]))
      }
      this.#observer = observer
      this.#db = openDatabase(lease)
    } catch (error) {
      this.close()
      throw error
    }
  }
  #rows() {
    requireOriginal(!this.#closed)
    this.#lease.assertCurrent()
    return readRows(this.#db, this.#selected)
  }
  #update(change) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const rows = this.#rows(), result = change(rows)
      const encoded = JSON.stringify(rows)
      checkedRows(encoded)
      this.#lease.assertCurrent()
      requireOriginal(this.#db.prepare('UPDATE original SET slots=? WHERE one=1').run(encoded).changes === 1)
      this.#db.exec('COMMIT')
      requireOriginal(isDeepStrictEqual(this.#rows(), rows))
      return result
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw error
    }
  }
  #find(ref, rows) {
    const id = this.#references.get(ref)
    const original = rows.find(r => r.work_id === id && sameDomain(r, ref))
    requireOriginal(original && original.core_id === this.#runtime.core_id && original.boot_id === this.#runtime.boot_id)
    return original
  }
  usage() { return usage(this.#rows()) }
  async bind(ref, signal, current) {
    signal.throwIfAborted()
    current()
    requireOriginal(this.#work && isDomain(ref) && Object.isFrozen(ref))
    const prior = this.#references.get(ref)
    if (prior) {
      const row = this.#find(ref, this.#rows())
      requireOriginal(row.phase === 'reserved')
      return
    }
    const id = randomUUID()
    // Retain the same identity if a write result is unknown. A second call must read it back.
    this.#references.set(ref, id)
    const capacity = unavailable('CAPACITY_WAIT')
    try {
      this.#update(rows => {
        signal.throwIfAborted()
        current()
        requireOriginal(!rows.some(r => r.domain_id === ref.domain_id || r.execution_id === ref.execution_id))
        const consumed = usage(rows)
        if (resourceNames.some(k => this.#work[k] > this.#budget[k] - consumed[k])) throw capacity
        const retired = rows.findIndex((row, slot) => {
          if (row.phase !== 'settled') return false
          if (!row.observer) return true
          // An old writer can have stopped between retirement of this exact file and commit.
          try { return this.#observer.retire?.(structuredClone(row), this.#lease.nativeJournal, slot) === true } catch { return false }
        })
        if (retired < 0 && rows.length >= 32) throw capacity
        const original = { domain_id: ref.domain_id, execution_id: ref.execution_id, work_id: id, ...this.#runtime, resources: { ...this.#work }, phase: 'reserved', mxc: null, observer: null, proof: null }
        if (retired >= 0) rows[retired] = original
        else rows.push(original)
      })
    } catch (error) {
      if (error === capacity) this.#uncharged.add(ref)
      throw error
    }
  }
  markCreating(ref, businessLimit) {
    const ticket = this.#update(rows => {
      const row = this.#find(ref, rows)
      requireOriginal(row.phase === 'reserved')
      if (businessLimit !== undefined) {
        const business = vector(businessLimit), observation = vector(this.#observer.budget)
        requireOriginal(typeof this.#observer.bind === 'function' && resourceNames.every(k => business[k] <= row.resources[k] - observation[k]))
      }
      row.phase = 'creating'
      return Object.freeze({ work_id: row.work_id, boot_id: row.boot_id, slot: rows.indexOf(row), resources: Object.freeze({ ...row.resources }) })
    })
    if (businessLimit !== undefined) this.#tickets.set(ref, ticket)
    return ticket
  }
  async bindSuspended(ref, ticket, work, signal) {
    signal.throwIfAborted()
    requireOriginal(ticket && this.#tickets.get(ref) === ticket)
    const rows = this.#rows(), row = this.#find(ref, rows)
    requireOriginal(row.phase === 'creating' && row.work_id === ticket.work_id && rows[ticket.slot] === row)
    // An interrupted bind may already have created the observer. Never start a second one.
    this.#tickets.delete(ref)
    const result = await this.#observer.bind({ work, ticket, journal: this.#lease.nativeJournal, signal })
    this.markObserved(ref, result.mxc, result.observer)
    return true
  }
  markObserved(ref, mxc, observer) {
    const process = processId(mxc), witness = { ...processId(observer), result_id: observer.result_id }
    requireOriginal(mxc.owner === this.#selected.owner && observer.owner === this.#selected.owner && process.pid !== witness.pid
      && fileId.test(witness.result_id) && !['parent_id', 'directory_id', 'file_id', 'data_id'].some(k => this.#selected[k] === witness.result_id))
    return this.#update(rows => {
      const row = this.#find(ref, rows)
      requireOriginal(row.phase === 'creating')
      Object.assign(row, { phase: 'observing', mxc: process, observer: witness })
      return Object.freeze({ ...row })
    })
  }
  #settle(row, outcome) {
    return this.#update(rows => {
      const current = rows.find(r => r.work_id === row.work_id)
      requireOriginal(current && isDeepStrictEqual(current, row))
      current.phase = 'settled'
      current.proof = outcome ? outcome.exit_code : 'not_created'
      return true
    })
  }
  async #readExit(row) {
    const slot = this.#rows().findIndex(current => current.work_id === row.work_id)
    requireOriginal(slot >= 0)
    return this.#observer.confirm(structuredClone(row), this.#lease.nativeJournal, slot)
  }
  async settleOriginal(ref, proof) {
    try {
      if (this.#uncharged.has(ref) && proof?.state === 'not_created') return true
      const row = this.#find(ref, this.#rows())
      if (row.phase === 'settled') return true
      if (proof?.state === 'not_created') return row.phase === 'reserved' && this.#settle(row)
      if (row.phase !== 'observing' || proof?.state !== 'stopped' || proof.active_processes !== 0 || proof.process?.owner !== this.#selected.owner
        || !isDeepStrictEqual(processId(proof.process), row.mxc)) return false
      const outcome = await this.#readExit(row)
      if (!matchesRecordedExit(row, outcome) || outcome.exit_code !== proof.exit_code) return false
      return this.#settle(row, outcome)
    } catch { return false }
  }
  async #reconcile(row, current) {
    if (row.phase === 'settled') return true
    // The current owner must close its actual work handle through the ordinary stop path.
    if (row.core_id === this.#runtime.core_id) return false
    if (row.phase === 'reserved') {
      current()
      return this.#settle(row)
    }
    if (row.phase !== 'observing') return false
    const proof = await this.#readExit(row)
    current()
    return proof?.core_exited === true && matchesRecordedExit(row, proof) && this.#settle(row, proof)
  }
  async reconcileOriginal(domain, current) {
    try {
      current()
      if (!isDomain(domain)) return false
      const row = this.#rows().find(r => sameDomain(r, domain))
      return !!row && await this.#reconcile(row, current)
    } catch { return false }
  }
  async recover(current) {
    current()
    let released = 0
    const pending = this.#rows().filter(r => r.phase !== 'settled')
    for (const row of pending) {
      try {
        current()
        if (await this.#reconcile(row, current)) released++
      } catch { /* Retain the original reservation. */ }
    }
    current()
    return { released, held: this.#rows().filter(r => r.phase !== 'settled').length }
  }
  close() {
    if (this.#closed) return
    this.#closed = true
    try { this.#db?.close() } finally { this.#lease.close() }
  }
}
module.exports = { WindowsWorkOriginals, prepareWindowsWorkOriginals, openWindowsWorkOriginals, recoverWindowsWorkOriginals }
