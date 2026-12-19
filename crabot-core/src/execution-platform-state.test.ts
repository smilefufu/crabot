import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import Database from 'better-sqlite3'
import { ExecutionPlatformState, readExecutionPlatformRecord, readExecutionPlatformCurrentRecord } from './execution-platform-state.js'
import type { ExecutionPlatformStateChange } from './execution-platform-state.js'
import type { ExecutionPlatformStoreLimits, ExecutionPlatformInstance } from './execution-platform-state-types.js'

const profile: ExecutionPlatformStoreLimits = { database_bytes: 65536, journal_bytes: 131072, record_bytes: 4096,
  records: 50, transaction_bytes: 32768, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
const temporary: string[] = [], opened: ExecutionPlatformState[] = []
const owner = () => {}
const file = (directory: string) => path.join(directory, 'execution-state.sqlite')
const instance = (id: string): ExecutionPlatformInstance => ({ instance_id: id, limit: { memory_bytes: 1000, pids: 20 } })
const add = (id: string): ExecutionPlatformStateChange => ({ kind: 'instance', key: id, before: null, after: instance(id) })
function directory(): string {
  const value = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-platform-state-')))
  temporary.push(value);fs.chmodSync(value, 0o700);return value
}
function create(p = profile, rows: ExecutionPlatformStateChange[] = [add('b')]) {
  const state = directory();ExecutionPlatformState.initialize(state, p, rows, owner)
  const db = new ExecutionPlatformState(state, p, owner);opened.push(db)
  return { state, db }
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const db of opened.splice(0)) db.close()
  for (const value of temporary.splice(0)) fs.rmSync(value, { recursive: true, force: true })
})

describe('exact bounded transaction confirmation for recovery', () => {
  it('preflights original rows and byte limits without changing SQL or freezing healthy admission', () => {
    const { state, db } = create(), before = fs.readFileSync(file(state))
    db.validateChanges([add('a')])
    expect(() => db.validateChanges([{ kind: 'instance', key: 'b', before: instance('wrong'), after: null }])).toThrow()
    expect(() => db.validateChanges([add('x'.repeat(5000))])).toThrow()
    expect(fs.readFileSync(file(state))).toEqual(before);expect(db.persistenceBlocked).toBe(false)
    expect(db.read('instance', 'b')).toEqual(instance('b'))
  })

  it('confirms actual durable rows after one lost commit acknowledgment without retrying the write', () => {
    const { state, db } = create(), native = (db as any).db as Database.Database
    const transaction = native.transaction.bind(native)
    const writes = vi.spyOn(native, 'transaction').mockImplementation(((callback: () => void) => {
      const original = transaction(callback)
      return { immediate: () => { original.immediate();throw new Error('controlled native commit acknowledgment loss') } }
    }) as any)
    db.commitAndConfirm([add('a'), add('c')])
    expect(writes).toHaveBeenCalledOnce();expect(db.persistenceBlocked).toBe(false)
    expect(readExecutionPlatformRecord(state, profile, 'instance', 'a')).toEqual(instance('a'))
    expect(db.read('instance', 'c')).toEqual(instance('c'));expect(db.read('instance', 'b')).toEqual(instance('b'))
    expect(fs.readdirSync(state)).toEqual(['execution-state.sqlite'])
  })

  it('also reads back a successful ordinary transaction before reporting confirmation', () => {
    const { db } = create()
    db.commitAndConfirm([add('a')])
    expect(db.read('instance', 'a')).toEqual(instance('a'));expect(db.persistenceBlocked).toBe(false)
  })

  it('rejects record capacity before dispatch without freezing healthy existing records', () => {
    const { state, db } = create({ ...profile, records: 1, transaction_records: 1 }), before = fs.readFileSync(file(state))
    expect(() => db.validateChanges([add('a')])).toThrow('Execution state unavailable')
    db.validateChanges([{ kind: 'instance', key: 'b', before: instance('b'), after: null }])
    expect(db.persistenceBlocked).toBe(false);expect(fs.readFileSync(file(state))).toEqual(before)
  })

  it('retains the full original transaction when SQLite actually exhausts its bounded pages', () => {
    const p = { ...profile, database_bytes: 16384, records: 200, transaction_records: 100 }
    const { state, db } = create(p)
    expect(() => db.commitAndConfirm(Array.from({ length: 70 }, (_value, index) => add(String(index).padEnd(220, 'x'))))).toThrow('Execution state unavailable')
    expect(db.persistenceBlocked).toBe(true);expect(fs.statSync(file(state)).size).toBeLessThanOrEqual(p.database_bytes)
    const recovered = new ExecutionPlatformState(state, p, owner);opened.push(recovered)
    expect(recovered.list('instance')).toEqual([instance('b')])
  })

  it('retains a rolled-back original and blocks after a failed actual compare-and-swap', () => {
    const { state, db } = create()
    expect(() => db.commitAndConfirm([add('a'), { kind: 'instance', key: 'b', before: { ...instance('b'), limit: { memory_bytes: 1, pids: 1 } }, after: null }])).toThrow('Execution state unavailable')
    expect(db.persistenceBlocked).toBe(true)
    expect(readExecutionPlatformRecord(state, profile, 'instance', 'a')).toBeNull()
    expect(readExecutionPlatformRecord(state, profile, 'instance', 'b')).toEqual(instance('b'))
  })

  it.each(['partial', 'external_writer', 'replacement', 'owner', 'sync', 'journal'] as const)(
    'never confirms an uncertain %s outcome or unblocks other storage failures', fault => {
      let owned = true
      const state = directory();ExecutionPlatformState.initialize(state, profile, [add('b')], owner)
      const db = new ExecutionPlatformState(state, profile, () => { if (!owned) throw new Error('owner lost') });opened.push(db)
      const native = (db as any).db as Database.Database, transaction = native.transaction.bind(native)
      vi.spyOn(native, 'transaction').mockImplementation(((callback: () => void) => {
        const original = transaction(callback)
        return { immediate: () => {
          if (fault === 'partial') native.prepare('INSERT INTO execution_records VALUES (?, ?, ?)').run('instance', 'a', JSON.stringify(instance('a')))
          else original.immediate()
          if (fault === 'external_writer') {
            const external = new Database(file(state))
            try { external.prepare('INSERT INTO execution_records VALUES (?, ?, ?)').run('instance', 'external', JSON.stringify(instance('external'))) }
            finally { external.close() }
          }
          if (fault === 'replacement') { fs.renameSync(file(state), file(state) + '.old');fs.copyFileSync(file(state) + '.old', file(state));fs.chmodSync(file(state), 0o600) }
          if (fault === 'owner') owned = false
          if (fault === 'sync') vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw new Error('controlled fsync uncertainty') })
          if (fault === 'journal') fs.writeFileSync(file(state) + '-journal', '', { mode: 0o600 })
          throw new Error('controlled acknowledgment loss')
        } }
      }) as any)
      expect(() => db.commitAndConfirm([add('a'), add('c')])).toThrow('Execution state unavailable')
      expect(db.persistenceBlocked).toBe(true)
      expect(() => db.commitAndConfirm([add('later')])).toThrow('Execution state unavailable')
    })

  it('does not use confirmation to clear an earlier independent storage block', () => {
    const { db } = create()
    expect(() => db.commit([{ kind: 'instance', key: 'b', before: instance('wrong'), after: null }])).toThrow()
    expect(() => db.commitAndConfirm([add('a')])).toThrow('Execution state unavailable')
    expect(db.persistenceBlocked).toBe(true)
  })

  it.each(['empty', 'unchanged', 'reordered', 'readonly'] as const)('refuses a %s pseudo-confirmation', mode => {
    const f = create()
    const db = mode === 'readonly' ? new ExecutionPlatformState(f.state, profile, owner, true) : f.db
    if (db !== f.db) opened.push(db)
    const same = instance('b')
    let changes: ExecutionPlatformStateChange[] = [add('a')]
    if (mode === 'empty') changes = []
    else if (mode === 'unchanged' || mode === 'reordered') {
      const before = mode === 'reordered' ? { limit: same.limit, instance_id: same.instance_id } : same
      changes = [{ kind: 'instance', key: 'b', before, after: same }]
    }
    expect(() => db.commitAndConfirm(changes)).toThrow('Execution state unavailable')
    expect(readExecutionPlatformRecord(f.state, profile, 'instance', 'a')).toBeNull()
  })
})

describe.skipIf(process.platform === 'win32')('Root-private execution SQLite records', () => {
  it('uses the real locked SQLite library, DELETE journal, private files and bounded schema', () => {
    const { state, db } = create()
    expect(fs.readFileSync(file(state)).subarray(0, 16).toString()).toBe('SQLite format 3\0')
    expect(fs.statSync(file(state)).mode & 0o777).toBe(0o600)
    expect(db.read('instance', 'b')).toEqual(instance('b'))
    const actual = new Database(file(state), { readonly: true })
    try {
      expect(actual.pragma('journal_mode', { simple: true })).toBe('delete')
      expect(actual.pragma('user_version', { simple: true })).toBe(4)
      expect(actual.prepare('SELECT kind, id FROM execution_records').all()).toEqual([{ kind: 'instance', id: 'b' }])
    } finally { actual.close() }
    expect(fs.readdirSync(state)).toEqual(['execution-state.sqlite'])
  })

  it('commits A records together without replacing B, and returns independent copies', () => {
    const { state, db } = create()
    const baseline = { baseline_id: 'a-control', instance_id: 'a', resources: { memory_bytes: 100, pids: 2 } }
    db.commit([add('a'), { kind: 'baseline', key: baseline.baseline_id, before: null, after: baseline }])
    const loaded = db.read('baseline', baseline.baseline_id)!
    loaded.resources.memory_bytes = 1
    expect(db.read('baseline', baseline.baseline_id)).toEqual(baseline)
    expect(db.read('instance', 'b')).toEqual(instance('b'))
    db.close()
    const recovered = new ExecutionPlatformState(state, profile, owner);opened.push(recovered)
    expect(recovered.list('instance')).toEqual([instance('a'), instance('b')])
    expect(recovered.list('baseline')).toEqual([baseline])
  })

  it('rolls back earlier rows when a later original-record comparison fails, then freezes admission', () => {
    const { state, db } = create()
    expect(() => db.commit([add('a'), { kind: 'instance', key: 'b', before: { ...instance('b'), limit: { memory_bytes: 1, pids: 1 } }, after: null }])).toThrow('Execution state unavailable')
    expect(db.persistenceBlocked).toBe(true)
    expect(readExecutionPlatformRecord(state, profile, 'instance', 'a')).toBeNull()
    expect(readExecutionPlatformRecord(state, profile, 'instance', 'b')).toEqual(instance('b'))
    expect(() => db.commit([add('c')])).toThrow()
  })

  it.each(['rows', 'transaction_rows', 'transaction_bytes', 'record_bytes', 'duplicate', 'wrong_key'])('rejects %s without a partial commit', failure => {
    const p = { ...profile, records: failure === 'rows' ? 2 : 50, transaction_records: failure === 'rows' ? 2 : failure === 'transaction_rows' ? 1 : 20,
      transaction_bytes: failure === 'transaction_bytes' ? 150 : 32768, record_bytes: failure === 'transaction_bytes' || failure === 'record_bytes' ? 150 : 4096 }
    const { state, db } = create(p)
    let changes: ExecutionPlatformStateChange[] = [add('a'), add('c')]
    if (failure === 'duplicate') changes = [add('a'), add('a')]
    if (failure === 'transaction_bytes') changes.push(add('d'))
    if (failure === 'record_bytes') changes = [add('a'.repeat(200))]
    if (failure === 'wrong_key') changes = [{ ...add('a'), key: 'different' }]
    expect(() => db.commit(changes)).toThrow('Execution state unavailable')
    expect(readExecutionPlatformRecord(state, p, 'instance', 'b')).toEqual(instance('b'))
    expect(readExecutionPlatformRecord(state, p, 'instance', 'a')).toBeNull()
  })

  it('rejects a real SQLITE_FULL transaction, preserving the original database and B record', () => {
    const p = { ...profile, database_bytes: 16384, records: 200, transaction_records: 100 }
    const { state, db } = create(p)
    expect(() => db.commit(Array.from({ length: 70 }, (_, n) => add(String(n).padEnd(220, 'x'))))).toThrow('Execution state unavailable')
    expect(fs.statSync(file(state)).size).toBeLessThanOrEqual(p.database_bytes)
    const recovered = new ExecutionPlatformState(state, p, owner);opened.push(recovered)
    expect(recovered.list('instance')).toEqual([instance('b')])
  })

  it('refuses missing, corrupt, old-schema and different-profile stores without initializing or using JSON', () => {
    const absent = directory()
    fs.writeFileSync(path.join(absent, 'resource-commitments.json'), '{"version":2,"baselines":[],"commitments":[]}', { mode: 0o600 })
    expect(() => new ExecutionPlatformState(absent, profile, owner)).toThrow()
    expect(fs.existsSync(file(absent))).toBe(false)
    expect(() => ExecutionPlatformState.initialize(absent, profile, [], owner)).toThrow()
    const corrupt = directory();fs.writeFileSync(file(corrupt), 'corrupt-private-state', { mode: 0o600 })
    expect(() => new ExecutionPlatformState(corrupt, profile, owner)).toThrow()
    expect(fs.readFileSync(file(corrupt), 'utf8')).toBe('corrupt-private-state')
    const { state, db } = create();db.close()
    expect(() => new ExecutionPlatformState(state, { ...profile, records: 49 }, owner)).toThrow()
    for (const version of [1, 2, 3]) {
      const raw = new Database(file(state));raw.pragma('user_version = ' + version);raw.close()
      expect(() => new ExecutionPlatformState(state, profile, owner)).toThrow()
    }
  })

  it.each(['mode', 'hardlink', 'symlink', 'fifo', 'journal', 'wal', 'dangling_wal', 'directory'])('rejects unsafe %s before SQLite can use it', type => {
    const { state, db } = create();db.close()
    if (type === 'mode') fs.chmodSync(file(state), 0o644)
    if (type === 'hardlink') fs.linkSync(file(state), path.join(state, 'alias'))
    if (type === 'symlink') { fs.renameSync(file(state), path.join(state, 'original'));fs.symlinkSync('original', file(state)) }
    if (type === 'fifo') { fs.unlinkSync(file(state));execFileSync('/usr/bin/mkfifo', ['-m', '600', file(state)]) }
    if (type === 'journal') fs.writeFileSync(file(state) + '-journal', '', { mode: 0o644 })
    if (type === 'wal') fs.writeFileSync(file(state) + '-wal', '', { mode: 0o600 })
    if (type === 'dangling_wal') fs.symlinkSync('missing', file(state) + '-wal')
    if (type === 'directory') fs.chmodSync(state, 0o755)
    expect(() => new ExecutionPlatformState(state, profile, owner)).toThrow('Execution state unavailable')
  })

  it.each(['-wal', '-shm'])('checks for %s on every read without throwing for an absent entry', suffix => {
    const { state, db } = create(), name = file(state) + suffix
    const stat = vi.spyOn(fs, 'lstatSync')
    expect(db.read('instance', 'b')).toEqual(instance('b'))
    expect(db.list('instance')).toEqual([instance('b')])
    const results = stat.mock.results.filter((_, i) => stat.mock.calls[i][0] === name)
    expect(results.map(r => r.type)).toEqual(['return', 'return'])
    fs.symlinkSync('missing', name)
    expect(() => db.read('instance', 'b')).toThrow('Execution state unavailable')
    expect(db.persistenceBlocked).toBe(true)
  })

  it('blocks subsequent reads when the absence of a SQLite side file is uncertain', () => {
    const { state, db } = create(), stat = fs.lstatSync
    vi.spyOn(fs, 'lstatSync').mockImplementation(((name, options) => {
      if (name === file(state) + '-shm') throw Object.assign(new Error('controlled lookup failure'), { code: 'EIO' })
      return stat(name, options)
    }) as typeof fs.lstatSync)
    expect(() => db.list('instance')).toThrow('Execution state unavailable')
    vi.restoreAllMocks()
    expect(() => db.read('instance', 'b')).toThrow('Execution state unavailable')
  })

  it('detects owner loss before writes, external writers and replacement files', () => {
    const { state, db } = create();db.close()
    let owned = true
    const guarded = new ExecutionPlatformState(state, profile, () => { if (!owned) throw new Error('owner secret') });opened.push(guarded)
    owned = false
    expect(() => guarded.commit([add('a')])).toThrow('Execution state unavailable')
    expect(readExecutionPlatformRecord(state, profile, 'instance', 'a')).toBeNull()
    const observer = new ExecutionPlatformState(state, profile, owner);opened.push(observer)
    const raw = new Database(file(state));raw.prepare('UPDATE execution_records SET content = ? WHERE id = ?').run(JSON.stringify({ ...instance('b'), limit: { memory_bytes: 900, pids: 19 } }), 'b');raw.close()
    expect(() => observer.read('instance', 'b')).toThrow()
    expect(observer.persistenceBlocked).toBe(true)
    const original = new ExecutionPlatformState(state, profile, owner);opened.push(original)
    fs.renameSync(file(state), file(state) + '.old');fs.copyFileSync(file(state) + '.old', file(state));fs.chmodSync(file(state), 0o600)
    expect(() => original.read('instance', 'b')).toThrow()
  })

  it('isolates invalid Core content from unrelated valid records and closes helper read connections', () => {
    const { state, db } = create();db.close()
    const raw = new Database(file(state))
    raw.prepare('INSERT INTO execution_records VALUES (?, ?, ?)').run('core', 'a-control', JSON.stringify({ baseline_id: 'replacement' }))
    raw.close()
    const recovered = new ExecutionPlatformState(state, profile, owner);opened.push(recovered)
    expect(() => recovered.read('core', 'a-control')).toThrow()
    expect(recovered.persistenceBlocked).toBe(false)
    expect(recovered.read('instance', 'b')).toEqual(instance('b'))
    expect(readExecutionPlatformRecord(state, profile, 'instance', 'b')).toEqual(instance('b'))
    const exclusive = new Database(file(state), { timeout: 20 })
    try { exclusive.exec('BEGIN EXCLUSIVE');exclusive.exec('ROLLBACK') } finally { exclusive.close() }
  })

  it('derives helper bounds only from the original protected metadata and leaves the database unchanged', () => {
    const { state, db } = create(), before = fs.readFileSync(file(state))
    expect(readExecutionPlatformCurrentRecord(state, 'instance', 'b')).toEqual(instance('b'))
    expect(fs.readFileSync(file(state))).toEqual(before)
    expect(db.read('instance', 'b')).toEqual(instance('b'))
    const raw = new Database(file(state), { timeout: 20 })
    try { raw.exec('BEGIN EXCLUSIVE');raw.exec('ROLLBACK') } finally { raw.close() }
  })

  it('lets a helper read the current committed row while the sole Root writer updates other records', () => {
    const { state, db } = create(), reader = new ExecutionPlatformState(state, profile, owner, true);opened.push(reader)
    db.commit([add('a')])
    expect(reader.read('instance', 'b')).toEqual(instance('b'))
    const changed = { ...instance('b'), limit: { memory_bytes: 900, pids: 19 } }
    db.commit([{ kind: 'instance', key: 'b', before: instance('b'), after: changed }])
    expect(reader.read('instance', 'b')).toEqual(changed)
    expect(db.persistenceBlocked).toBe(false)
  })

  it('detects an external same-inode file rewrite even when SQLite change counters are unchanged', () => {
    const { state, db } = create(), bytes = fs.readFileSync(file(state)), before = fs.statSync(file(state))
    fs.writeFileSync(file(state), bytes)
    fs.utimesSync(file(state), before.atime, before.mtime)
    expect(() => db.read('instance', 'b')).toThrow('Execution state unavailable')
    expect(db.persistenceBlocked).toBe(true)
  })

  it.each(['missing', 'large_metadata', 'changed_schema'])('refuses unsafe helper bootstrap %s without initializing or falling back', failure => {
    const { state, db } = create();db.close()
    if (failure === 'missing') fs.unlinkSync(file(state))
    else {
      const raw = new Database(file(state))
      if (failure === 'large_metadata') raw.prepare('UPDATE platform_metadata SET profile = ?').run('x'.repeat(1025))
      if (failure === 'changed_schema') raw.exec('CREATE TABLE unexpected (value TEXT)')
      raw.close()
    }
    fs.writeFileSync(path.join(state, 'resource-slots.json'), '{"version":1,"slots":[]}', { mode: 0o600 })
    expect(() => readExecutionPlatformCurrentRecord(state, 'instance', 'b')).toThrow('Execution state unavailable')
    if (failure === 'missing') expect(fs.existsSync(file(state))).toBe(false)
  })

  it.each([false, true])('recovers complete records after a real writer is killed, committed=%s', async committed => {
    const p = { ...profile, database_bytes: 262144, journal_bytes: 524288, records: 300 }
    const { state, db } = create(p);db.close()
    // Fault injector uses the same native library and schema. It is not a substitute for the installed Root-process qualification.
    const child = spawn(process.execPath, ['-e', `
      const DB = require(process.argv[1]), db = new DB(process.argv[2]);
      db.pragma('synchronous = EXTRA');db.pragma('cache_size = 1');db.pragma('cache_spill = 1');
      db.exec('BEGIN IMMEDIATE');
      const insert = db.prepare('INSERT INTO execution_records VALUES (?, ?, ?)');
      for (let n = 0; n < 200; n++) {
        const id = 'a-' + String(n).padEnd(220, 'x');
        insert.run('instance', id, JSON.stringify({instance_id:id,limit:{memory_bytes:1000,pids:20}}));
      }
      db.prepare('UPDATE execution_records SET content = ? WHERE id = ?').run(JSON.stringify({instance_id:'b',limit:{memory_bytes:900,pids:19}}), 'b');
      if (process.argv[3] === 'true') db.exec('COMMIT');
      process.stdout.write('ready');setInterval(() => {}, 1000);
    `, createRequire(import.meta.url).resolve('better-sqlite3'), file(state), String(committed)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let deadline: ReturnType<typeof setTimeout> | undefined
    const exited = new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (_code, signal) => signal === 'SIGKILL' ? resolve() : reject(new Error('Fault injector exited before interruption')))
    })
    try {
      await new Promise<void>((resolve, reject) => {
        deadline = setTimeout(() => reject(new Error('Bounded fault injector did not reach interruption point')), 3000)
        child.once('error', reject)
        child.stdout.once('data', () => resolve())
      })
      if (!committed) {
        expect(fs.existsSync(file(state) + '-journal')).toBe(true)
        expect(fs.readFileSync(file(state) + '-journal').subarray(0, 8).equals(Buffer.alloc(8))).toBe(false)
      }
      child.kill('SIGKILL');await exited
      const recovered = new ExecutionPlatformState(state, p, owner);opened.push(recovered)
      expect(recovered.list('instance')).toHaveLength(committed ? 201 : 1)
      expect(recovered.read('instance', 'b')).toEqual(committed ? { instance_id: 'b', limit: { memory_bytes: 900, pids: 19 } } : instance('b'))
      expect(fs.existsSync(file(state) + '-journal')).toBe(false)
    } finally {
      if (deadline) clearTimeout(deadline)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited.catch(() => {})
    }
  })
})
