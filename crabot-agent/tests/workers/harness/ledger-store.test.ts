import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  LedgerStore,
  managerKeyToFilename,
  filenameToManagerKey,
} from '../../../src/workers/harness/ledger-store'
import {
  type ManagerKey,
  type LedgerWorker,
} from '../../../src/workers/harness/ledger-types'

function makeWorker(workerId: string, overrides: Partial<LedgerWorker> = {}): LedgerWorker {
  const now = new Date().toISOString()
  return {
    worker_id: workerId,
    task: {
      id: `task-${workerId}`,
      title: 'test task',
      status: 'running',
      created_at: now,
    },
    origin: {
      trigger_type: 'message',
    },
    report_to: { channel_id: 'wechat', session_id: 'sess-1' },
    incarnations: [],
    updated_at: now,
    ...overrides,
  }
}

describe('LedgerStore', () => {
  it('rejects ambiguous capacity evidence on write and when reopening the original private ledger', async () => {
    const key = 'fixture::requests' as ManagerKey
    const origin: LedgerWorker['origin'] = { trigger_type: 'message', request: { schema_version: 1, execution_scope: 'request',
      request_id: 'a'.repeat(64), source_sha256: 'b'.repeat(64) } }
    const proof: NonNullable<LedgerWorker['capacity_wait']> = { incarnation_id: 'b1721cb0-4691-4bf8-97d7-7c2d66cb53da', impl: 'codex', request_sha256: 'c'.repeat(64),
      initial: { delivery_id: 'a57de53c-c042-497b-a60f-2719a3d94c0c', sha256: 'd'.repeat(64) } }
    const worker = makeWorker('capacity-original', { manager_key: key, origin, capacity_wait: proof })
    worker.task.status = 'queued'
    await store.upsertWorker(key, worker.worker_id, () => worker)
    expect((await new LedgerStore(dir).findWorker(worker.worker_id))?.worker.capacity_wait).toEqual(proof)
    for (const capacity_wait of [{ ...proof, incarnation_id: 'unknown' }, { ...proof, impl: 'builtin' }, { ...proof, initial: null },
      { ...proof, initial: { ...proof.initial, text: 'sample' } }, { ...proof, extra_field: true }, { ...proof, request_sha256: 'A'.repeat(64) }]) {
      await expect(store.upsertWorker(key, worker.worker_id, () => ({ ...worker, capacity_wait } as LedgerWorker))).rejects.toThrow('Invalid Worker capacity wait')
    }
    await expect(store.upsertWorker(key, worker.worker_id, () => ({ ...worker, task: { ...worker.task, status: 'running' } }))).rejects.toThrow('Invalid Worker capacity wait')
    await expect(store.upsertWorker(key, 'unbound', () => ({ ...worker, worker_id: 'unbound', origin: { trigger_type: 'message' } }))).rejects.toThrow('Invalid Worker capacity wait')
    const file = join(dir, managerKeyToFilename(key))
    const envelope = JSON.parse(await fs.readFile(file, 'utf8'))
    envelope.ledger.workers[0].capacity_wait.initial.delivery_id = 'unknown'
    await fs.writeFile(file, JSON.stringify(envelope))
    await expect(new LedgerStore(dir).init()).rejects.toThrow('Invalid Worker capacity wait')
  })

  it.each(['queued', 'running', 'halted'] as const)('cannot reopen closed Workers as %s through replacement or in-place updates', async status => {
    const key = 'fixture::closed' as ManagerKey
    const closed = makeWorker('closed', { manager_key: key, task: { id: 'closed-task', title: 'keep history', status: 'closed', created_at: '2026-10-20T00:00:00.000Z',
      closed: { at: '2026-10-21T01:00:00.000Z', by: 'migration', note: 'original workspace migration' } } })
    await store.upsertWorker(key, closed.worker_id, () => closed)
    const file = join(dir, managerKeyToFilename(key)), before = await fs.readFile(file)
    await expect(store.upsertWorker(key, closed.worker_id, previous => ({ ...previous!, task: { ...previous!.task, status } }))).rejects.toThrow('closed Worker cannot reopen')
    await expect(store.upsertWorker(key, closed.worker_id, previous => { previous!.task.status = status; return previous })).rejects.toThrow('closed Worker cannot reopen')
    expect(await fs.readFile(file)).toEqual(before)
    expect((await new LedgerStore(dir).findWorker(closed.worker_id))?.worker.task).toEqual(closed.task)
  })

  it('allows historical observation updates while keeping the original closed disposition', async () => {
    const key = 'fixture::closed' as ManagerKey
    await store.upsertWorker(key, 'closed', () => makeWorker('closed', { manager_key: key, task: { id: 'closed-task', title: 'keep history', status: 'closed', created_at: '2026-10-20T00:00:00.000Z',
      closed: { at: '2026-10-21T01:00:00.000Z', by: 'migration', note: 'original workspace migration' } } }))
    const before = (await store.findWorker('closed'))!.worker.task
    await store.upsertWorker(key, 'closed', previous => { previous!.updated_at = '2026-10-21T02:00:00.000Z'; return previous })
    expect((await new LedgerStore(dir).findWorker('closed'))!.worker.task).toEqual(before)
  })

  it('an established workspace binding is immutable even when a mutator edits its input in place', async () => {
    const key = 'fixture::project' as ManagerKey
    await store.upsertWorker(key, 'bound', () => makeWorker('bound', { manager_key: key, workspace_id: 'default' }))
    await expect(store.upsertWorker(key, 'bound', previous => {
      previous!.workspace_id = '12345678-1234-4123-8123-123456789abc'
      return previous
    })).rejects.toThrow('workspace_id is immutable')
    expect((await store.findWorker('bound'))?.worker.workspace_id).toBe('default')
    await store.upsertWorker(key, 'old', () => makeWorker('old', { manager_key: key }))
    await expect(store.upsertWorker(key, 'old', previous => ({ ...previous!, workspace_id: 'default' }))).rejects.toThrow('workspace_id is immutable')
  })

  let dir: string
  let store: LedgerStore

  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'ledger-store-test-'))
    store = new LedgerStore(dir)
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('upsert 新建 worker 后 getLedger 可见且文件落盘', async () => {
    const id = `test::friend-1` as ManagerKey
    const result = await store.upsertWorker(id, 'worker-1', (prev) => {
      expect(prev).toBeUndefined()
      return makeWorker('worker-1', { manager_key: id })
    })
    expect(result?.worker_id).toBe('worker-1')

    const ledger = await store.getLedger(id)
    expect(ledger.manager_key).toBe(id)
    expect(ledger.workers).toHaveLength(1)
    expect(ledger.workers[0].worker_id).toBe('worker-1')

    const filePath = join(dir, managerKeyToFilename(id))
    const raw = await fs.readFile(filePath, 'utf-8')
    const onDisk = JSON.parse(raw)
    expect(onDisk.workers).toHaveLength(1)
    expect(onDisk.workers[0].worker_id).toBe('worker-1')
  })

  it('同一对话对象并发 10 次 upsert 不丢', async () => {
    const id = `wechat::group-1` as ManagerKey
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.upsertWorker(id, `worker-${i}`, (prev) => {
          expect(prev).toBeUndefined()
          return makeWorker(`worker-${i}`, { manager_key: id })
        })
      )
    )
    const workers = await store.listWorkers(id)
    expect(workers).toHaveLength(10)
    const ids = new Set(workers.map((w) => w.worker_id))
    expect(ids.size).toBe(10)
  })

  it('findWorker 跨文件命中', async () => {
    const idA = `test::friend-a` as ManagerKey
    const idB = `test::friend-b` as ManagerKey
    await store.upsertWorker(idA, 'worker-a', () => makeWorker('worker-a', { manager_key: idA }))
    await store.upsertWorker(idB, 'worker-b', () => makeWorker('worker-b', { manager_key: idB }))

    const foundA = await store.findWorker('worker-a')
    expect(foundA?.managerKey).toBe(idA)
    expect(foundA?.worker.worker_id).toBe('worker-a')

    const foundB = await store.findWorker('worker-b')
    expect(foundB?.managerKey).toBe(idB)
    expect(foundB?.worker.worker_id).toBe('worker-b')
  })

  it('索引未命中时重扫目录再判(外部进程写入的场景)', async () => {
    await store.init()

    // 手工往目录塞一个文件,不经过 store 的写入路径(模拟外部进程写入)
    const externalId = `test::friend-external` as ManagerKey
    const filename = managerKeyToFilename(externalId)
    const worker = makeWorker('worker-external', { manager_key: externalId })
    await fs.writeFile(
      join(dir, filename),
      JSON.stringify({ manager_key: externalId, workers: [worker] }),
      'utf-8'
    )

    const found = await store.findWorker('worker-external')
    expect(found?.managerKey).toBe(externalId)
    expect(found?.worker.worker_id).toBe('worker-external')
  })

  it('文件名编码对含 : 与 / 的 id 双向可逆', () => {
    const idWithSlash = `test::user/with:colon` as ManagerKey as ManagerKey
    const idGroup = `chan/nel::sess:ion/x` as ManagerKey
    for (const id of [idWithSlash, idGroup]) {
      const filename = managerKeyToFilename(id)
      expect(filename.endsWith('.json')).toBe(true)
      const decoded = filenameToManagerKey(filename)
      expect(decoded).toBe(id)
    }
  })

  it('mutator 返回 undefined 时不写盘', async () => {
    const id = `test::friend-none` as ManagerKey
    const result = await store.upsertWorker(id, 'worker-none', () => undefined)
    expect(result).toBeUndefined()

    const filePath = join(dir, managerKeyToFilename(id))
    await expect(fs.access(filePath)).rejects.toThrow()

    const ledger = await store.getLedger(id)
    expect(ledger.workers).toHaveLength(0)
  })

  it('recovery notice 只能关联唯一的可执行主线化身', async () => {
    const id = `test::recovery-notice` as ManagerKey
    const now = new Date().toISOString()
    const worker = makeWorker('worker-recovery-notice', {
      manager_key: id,
      incarnations: [{
        incarnation_id: 'inc-mainline',
        seq: 1,
        impl: 'builtin',
        state: 'exited',
        workspace: '/tmp/ws',
        session_ref: 'session-mainline',
        started_at: now,
        ended_at: now,
        ended_reason: 'crashed',
      }],
      recovery_notices: [{
        notice_id: 'notice-mainline',
        incarnation_id: 'inc-mainline',
        status: 'pending',
        created_at: now,
        attempts: 0,
      }],
    })

    await expect(store.upsertWorker(id, worker.worker_id, () => worker)).resolves.toMatchObject({
      recovery_notices: [{ notice_id: 'notice-mainline', incarnation_id: 'inc-mainline' }],
    })

    const forkOnly = {
      ...worker,
      worker_id: 'worker-recovery-fork',
      incarnations: [{
        ...worker.incarnations[0],
        incarnation_id: 'inc-fork',
        forked_from: 'inc-parent',
      }],
      recovery_notices: [{
        notice_id: 'notice-fork',
        incarnation_id: 'inc-fork',
        status: 'pending' as const,
        created_at: now,
        attempts: 0,
      }],
    }
    await expect(store.upsertWorker(id, forkOnly.worker_id, () => forkOnly)).rejects.toThrow(/recovery notice.*mainline/i)
  })

  it('legacy source and first incarnation are immutable while ordinary upserts may append v3 incarnations', async () => {
    const key = 'test::legacy' as ManagerKey
    const now = new Date().toISOString()
    const legacy = makeWorker('w-legacy', {
      manager_key: key,
      task: { id: 'w-legacy' as never, title: 'old', status: 'halted', created_at: now, halt: { halted_at: now, halt_reason: 'pre_migration' } },
      incarnations: [{ impl: 'legacy', seq: 1, state: 'exited', workspace: '/tmp', started_at: now, ended_at: now, ended_reason: 'pre_migration' }],
      legacy_source: { kind: 'v2_admin_task', admin_task_id: 'old-task' as never, trace_ids: [], imported_at: now },
    })
    await store.importLegacyWorker(key, legacy)
    await store.upsertWorker(key, legacy.worker_id, previous => ({ ...previous!, task: { ...previous!.task, status: 'running' }, incarnations: [...previous!.incarnations, { impl: 'builtin', seq: 2, state: 'running', workspace: '/tmp', started_at: now, session_ref: 'session' }] }))
    expect((await store.findWorker(legacy.worker_id))?.worker.incarnations).toHaveLength(2)
    await expect(store.upsertWorker(key, legacy.worker_id, previous => ({ ...previous!, legacy_source: { ...previous!.legacy_source!, admin_task_id: 'other' as never } }))).rejects.toThrow('immutable legacy source')
    await expect(store.upsertWorker(key, legacy.worker_id, previous => ({ ...previous!, legacy_source: undefined }))).rejects.toThrow('invalid legacy worker')
    const corrupt = new LedgerStore(dir)
    await fs.writeFile(join(dir, managerKeyToFilename(key)), JSON.stringify({ manager_key: key, workers: [{ ...legacy, incarnations: [] }] }))
    await expect(corrupt.getLedger(key)).rejects.toThrow('invalid legacy worker')
  })

  it('cannot reopen a terminal legacy Worker after normal read-time status migration', async () => {
    const key = 'fixture::legacy-closed' as ManagerKey, now = new Date().toISOString()
    const legacy = makeWorker('legacy-closed', { manager_key: key,
      task: { id: 'legacy-closed', title: 'old completed work', status: 'completed', created_at: now },
      incarnations: [{ impl: 'legacy', seq: 1, state: 'exited', workspace: '/tmp', started_at: now, ended_at: now, ended_reason: 'pre_migration' }],
      legacy_source: { kind: 'v2_admin_task', admin_task_id: 'old-task' as never, trace_ids: [], imported_at: now } })
    await store.importLegacyWorker(key, legacy)
    expect((await store.findWorker(legacy.worker_id))!.worker.task.status).toBe('closed')
    const file = join(dir, managerKeyToFilename(key)), before = await fs.readFile(file)
    await expect(store.upsertWorker(key, legacy.worker_id, previous => { previous!.task.status = 'running'; return previous })).rejects.toThrow('closed Worker cannot reopen')
    expect(await fs.readFile(file)).toEqual(before)
  })

  it('2026-08-31 状态迁移:旧 6 态台账读取时归一为新 4 态并回写', async () => {
    const key = 'test::status-migration' as ManagerKey
    const at = '2026-08-20T00:00:00.000Z'
    const mk = (id: string, status: string): Partial<LedgerWorker> => ({
      manager_key: key,
      task: { id, title: 't', status: status as never, created_at: at },
      incarnations: [{ seq: 1, impl: 'builtin', state: 'exited', workspace: '/tmp/ws', started_at: at, ended_at: at, ended_reason: 'completed', session_ref: 'r1' }],
    })
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(join(dir, managerKeyToFilename(key)), JSON.stringify({
      manager_key: key,
      workers: [
        { ...makeWorker('w-old-waiting', mk('w-old-waiting', 'waiting_input')) },
        { ...makeWorker('w-old-completed', mk('w-old-completed', 'completed')) },
        { ...makeWorker('w-old-cancelled', mk('w-old-cancelled', 'cancelled')) },
      ],
    }))

    const ledger = await store.getLedger(key)
    const byId = new Map(ledger.workers.map((w) => [w.worker_id, w]))
    // waiting_input → halted(turn_end),evidence 时间戳取化身 ended_at
    expect(byId.get('w-old-waiting')?.task.status).toBe('halted')
    expect(byId.get('w-old-waiting')?.task.halt).toMatchObject({ halted_at: at, halt_reason: 'turn_end' })
    // 旧终态 → closed(by migration),旧值记入 note
    expect(byId.get('w-old-completed')?.task.status).toBe('closed')
    expect(byId.get('w-old-completed')?.task.closed).toMatchObject({ at: at, by: 'migration', note: expect.stringContaining('completed') })
    expect(byId.get('w-old-cancelled')?.task.status).toBe('closed')

    // 迁移结果落盘:第二次读取(新实例)幂等,不再变化
    const persisted = JSON.parse(await fs.readFile(join(dir, managerKeyToFilename(key)), 'utf8'))
    expect(persisted.workers.map((w: LedgerWorker) => w.task.status).sort()).toEqual(['closed', 'closed', 'halted'])
    const reread = await new LedgerStore(dir).getLedger(key)
    expect(reread).toEqual(ledger)
  })

  it('同 seq 的 numeric fork 歧义会原子归档 worker，不让整份台账不可读', async () => {
    const key = 'test::ambiguous-v3' as ManagerKey
    const at = '2026-08-20T00:00:00.000Z'
    const originalIncarnations = [
      { impl: 'builtin', seq: 1, state: 'exited', workspace: '/first', started_at: at, ended_at: at, ended_reason: 'completed', session_ref: 'builtin-1' },
      { impl: 'claude-code', seq: 1, state: 'exited', workspace: '/latest', started_at: at, ended_at: at, ended_reason: 'completed', session_ref: 'claude-1' },
      { impl: 'claude-code', seq: 2, state: 'running', workspace: '/latest', started_at: at, session_ref: 'claude-2', forked_from: 1 },
    ]
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(join(dir, managerKeyToFilename(key)), JSON.stringify({
      manager_key: key,
      workers: [makeWorker('w-ambiguous-v3', {
        manager_key: key,
        task: { id: 'w-ambiguous-v3' as never, title: 'old', status: 'running', created_at: at },
        incarnations: originalIncarnations,
      })],
    }))

    const ledger = await store.getLedger(key)
    const archived = ledger.workers[0]
    expect(archived.task.status).toBe('halted')
    expect(archived.incarnations).toEqual([expect.objectContaining({
      impl: 'legacy',
      state: 'exited',
      ended_reason: 'pre_migration',
      workspace: '/latest',
    })])
    expect(archived.legacy_source).toMatchObject({
      kind: 'ambiguous_v3_ledger',
      original_incarnations: originalIncarnations,
    })

    const persisted = JSON.parse(await fs.readFile(join(dir, managerKeyToFilename(key)), 'utf8'))
    expect(persisted.workers[0]).toMatchObject({
      task: { status: 'halted' },
      legacy_source: { kind: 'ambiguous_v3_ledger', original_incarnations: originalIncarnations },
    })
    await expect(new LedgerStore(dir).getLedger(key)).resolves.toEqual(ledger)
  })

  it('init 扫描遇到坏 JSON 文件时 fail loud，不继续建立不完整索引', async () => {
    const badId = `test::friend-good` as ManagerKey
    await fs.writeFile(join(dir, managerKeyToFilename(badId)), 'not json', 'utf-8')

    await expect(store.init()).rejects.toThrow(/invalid ledger/)
  })

  it('getLedger 读到坏 JSON 文件应抛明确错误,不静默当空', async () => {
    const id = `test::friend-corrupt` as ManagerKey
    await fs.writeFile(join(dir, managerKeyToFilename(id)), 'not json', 'utf-8')

    await expect(store.getLedger(id)).rejects.toThrow()
  })

  it('removeClosedWorker keeps readCache warm for ineligible workers and declined removals while still deleting eligible workers', async () => {
    const key = 'fixture::retire-cache' as ManagerKey
    const oldAt = '2020-01-01T00:00:00.000Z'
    const recentAt = new Date().toISOString()
    const cutoff = Date.now() - 30 * 86_400_000
    await store.upsertWorker(key, 'w-running', () => makeWorker('w-running', {
      manager_key: key,
      updated_at: oldAt,
      task: { id: 't-run', title: 'run', status: 'running', created_at: oldAt },
    }))
    await store.upsertWorker(key, 'w-recent-closed', () => makeWorker('w-recent-closed', {
      manager_key: key,
      updated_at: recentAt,
      task: { id: 't-recent', title: 'recent', status: 'closed', created_at: oldAt },
    }))
    await store.upsertWorker(key, 'w-declined', () => makeWorker('w-declined', {
      manager_key: key,
      updated_at: oldAt,
      task: { id: 't-declined', title: 'declined', status: 'closed', created_at: oldAt },
    }))
    await store.upsertWorker(key, 'w-delete', () => makeWorker('w-delete', {
      manager_key: key,
      updated_at: oldAt,
      task: { id: 't-delete', title: 'delete', status: 'closed', created_at: oldAt },
    }))

    // Warm readCache with a single read
    expect(await store.listWorkers(key)).toHaveLength(4)

    const ledgerFilename = managerKeyToFilename(key)
    const openSpy = vi.spyOn(fs, 'open')
    const readFileSpy = vi.spyOn(fs, 'readFile')
    const countLedgerReads = () =>
      openSpy.mock.calls.filter(([p]) => String(p).endsWith(ledgerFilename)).length
      + readFileSpy.mock.calls.filter(([p]) => String(p).endsWith(ledgerFilename)).length

    try {
      expect(await store.removeClosedWorker('w-running', cutoff, async () => true)).toBe(false)
      expect(await store.removeClosedWorker('w-recent-closed', cutoff, async () => true)).toBe(false)
      expect(await store.removeClosedWorker('w-declined', cutoff, async () => false)).toBe(false)
      expect(countLedgerReads()).toBe(0)

      // Eligible worker removal commits deletion to disk and updates workerIndex
      expect(await store.removeClosedWorker('w-delete', cutoff, async () => true)).toBe(true)
      expect(await store.findWorker('w-delete')).toBeUndefined()
      expect((await store.listWorkers(key)).map(w => w.worker_id).sort()).toEqual([
        'w-declined', 'w-recent-closed', 'w-running',
      ])
    } finally {
      openSpy.mockRestore()
      readFileSpy.mockRestore()
    }
  })

  it('persists occupied external_presences on win32 without opening the ledger directory handle', async () => {
    const key = 'fixture::win32-external-presence' as ManagerKey
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const openSpy = vi.spyOn(fs, 'open')
    const presence = {
      incarnation_id: '9ac912ec-b830-4cc0-af57-0d3f783927db',
      impl: 'codex' as const,
      phase: 'prepared' as const,
    }
    try {
      await store.upsertWorker(key, 'worker-win32-ext', () => makeWorker('worker-win32-ext', { manager_key: key }))
      await store.replaceExternalPresence(key, 'worker-win32-ext', undefined, presence)
      expect(openSpy.mock.calls.some(([target]) => String(target) === dir)).toBe(false)
      const reloaded = await new LedgerStore(dir).findWorker('worker-win32-ext')
      expect(reloaded?.worker.external_presences).toEqual([presence])
    } finally {
      openSpy.mockRestore()
      platformSpy.mockRestore()
    }
  })
})
