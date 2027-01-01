import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { NativeActivityStore } from '../../../src/workers/harness/native-activity-store'
import { WorkerControlOperationStore } from '../../../src/workers/harness/worker-control-operation-store'
import { InputDeliveryStore } from '../../../src/workers/harness/input-delivery-store'
import { QueryReceiptStore } from '../../../src/workers/harness/query-receipt-store'
import type { ManagerKey } from '../../../src/workers/harness/ledger-types'

const MANAGER_KEY = 'wechat::session-1' as ManagerKey
const NOW = '2026-12-01T10:00:00.000Z'

let root: string

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'sweep-store-cache-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

describe('sweep store versioned caches', () => {
  it('NativeActivityStore caches pending notifications, isolates clones, and quarantines corrupt JSON cleanly', async () => {
    const store = new NativeActivityStore(root)
    const workerId = 'w-native-1'
    await store.commitObservation({
      worker_id: workerId,
      cursor: { incarnation_id: 'inc-1', impl: 'claude-code', seq: 1, offset: 1 },
      activity: [{ ts: NOW, kind: 'message', role: 'assistant', summary: 'step 1', source: 'native', source_offset: 0 }],
    })
    const recorded = await store.record({
      worker_id: workerId,
      manager_key: MANAGER_KEY,
      incarnation_id: 'inc-1',
      impl: 'claude-code',
      seq: 1,
      activity_from: 'o1',
      activity_through: 'o2',
      preview: 'done',
      event: { worker_id: workerId, seq: 1, kind: 'turn_completed', detail: { text: 'done' }, ts: NOW },
    })

    const readSpy = vi.spyOn(fs, 'readFile')
    const p1 = await store.pending(workerId)
    const d1 = await store.due(workerId, NOW)
    expect(p1).toHaveLength(1)
    expect(d1).toHaveLength(1)
    expect(readSpy).toHaveBeenCalledTimes(1)

    // Caller mutation must not corrupt cached notification.
    p1[0].preview = 'mutated'
    expect((await store.due(workerId, NOW))[0].preview).toBe('done')
    expect(readSpy).toHaveBeenCalledTimes(1)

    // In-store mutation invalidates cache.
    await store.markConsumedIfUnchanged(workerId, recorded.notification_id, 'o2', NOW)
    readSpy.mockClear()
    expect(await store.due(workerId, NOW)).toEqual([])
    expect(readSpy).toHaveBeenCalledTimes(1)
    expect(await store.pending(workerId)).toEqual([])
    expect(readSpy).toHaveBeenCalledTimes(1)

    // External same-size mtime overwrite invalidates cache.
    const file = join(root, workerId, 'native-activity.json')
    const raw = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(raw)
    parsed.notifications[0].preview = 'ext!'
    delete parsed.notifications[0].consumed_at
    await fs.writeFile(file, JSON.stringify(parsed, null, 2) + '\n', 'utf8')
    const stat = await fs.stat(file)
    await fs.utimes(file, stat.atime, new Date(stat.mtimeMs + 2_000))
    expect((await store.pending(workerId))[0]?.preview).toBe('ext!')

    // Corrupt B-class JSON auto-quarantines cleanly without poisoning cache, and recovers on subsequent write.
    await fs.writeFile(file, '{bad-json', 'utf8')
    await expect(store.pending(workerId)).resolves.toEqual([])
    const entries = await fs.readdir(join(root, workerId))
    const quarantine = entries.find((name) => name.startsWith('native-activity.json.corrupt.'))
    expect(quarantine).toBeDefined()
    expect(await fs.readFile(join(root, workerId, quarantine!), 'utf8')).toBe('{bad-json')
    await fs.writeFile(file, JSON.stringify(parsed, null, 2) + '\n', 'utf8')
    expect((await store.pending(workerId))[0]?.preview).toBe('ext!')
  })

  it('WorkerControlOperationStore caches per-worker operations & notifications safely', async () => {
    const store = new WorkerControlOperationStore(root)
    const workerId = 'w-control-1'

    // Missing file (ENOENT) should not call fs.readFile and detects creation later.
    const readSpy = vi.spyOn(fs, 'readFile')
    expect(await store.active(workerId)).toEqual([])
    expect(await store.pendingNotifications(workerId)).toEqual([])
    expect(readSpy).not.toHaveBeenCalled()

    const op = await store.create({
      worker_id: workerId,
      manager_key: MANAGER_KEY,
      incarnation_id: 'inc-1',
      impl: 'builtin',
      seq: 1,
      kind: 'stop',
      actor: 'system',
      created_at: NOW,
    })

    readSpy.mockClear()
    const a1 = await store.active(workerId)
    const l1 = await store.list(workerId)
    expect(a1).toHaveLength(1)
    expect(l1).toHaveLength(1)
    expect(readSpy).toHaveBeenCalledTimes(1)

    a1[0].detail = 'tampered'
    expect((await store.list(workerId))[0].detail).toBeUndefined()
    expect(readSpy).toHaveBeenCalledTimes(1)

    await store.transition(workerId, op.operation_id, 'succeeded', NOW, 'stopped')
    readSpy.mockClear()
    expect(await store.active(workerId)).toEqual([])
    expect(await store.pendingNotifications(workerId)).toHaveLength(1)
    expect(readSpy).toHaveBeenCalledTimes(1)

    // Corrupt JSON fails closed and recovers when restored.
    const file = join(root, workerId, 'control-operations.json')
    const valid = await fs.readFile(file, 'utf8')
    await fs.writeFile(file, '{invalid', 'utf8')
    await expect(store.pendingNotifications(workerId)).rejects.toThrow()
    await fs.writeFile(file, valid, 'utf8')
    expect(await store.pendingNotifications(workerId)).toHaveLength(1)
  })

  it('InputDeliveryStore and QueryReceiptStore cache per-worker reads cleanly', async () => {
    const inputStore = new InputDeliveryStore(root)
    const queryStore = new QueryReceiptStore(root)
    const workerId = 'w-receipts-1'

    await inputStore.create({
      delivery_id: 'del-1',
      worker_id: workerId,
      manager_key: MANAGER_KEY,
      raw: false,
      text_preview: 'hello',
      created_at: NOW,
      updated_at: NOW,
      deadline_at: '2099-01-01T00:00:00.000Z',
      state: 'pending',
      phase: 'queued',
      manager_notification: { status: 'not_required' },
    })
    await queryStore.create({
      query_id: 'qry-1',
      worker_id: workerId,
      manager_key: MANAGER_KEY,
      question_preview: 'status?',
      created_at: NOW,
      updated_at: NOW,
      establishment_deadline_at: '2099-01-01T00:00:00.000Z',
      state: 'starting',
      manager_notification: { status: 'not_required' },
    })

    const readSpy = vi.spyOn(fs, 'readFile')
    const d1 = await inputStore.listPendingDeliveries()
    const dn1 = await inputStore.listPendingNotifications()
    const q1 = await queryStore.listInFlight()
    const qn1 = await queryStore.listPendingNotifications()
    expect(d1).toHaveLength(1)
    expect(dn1).toEqual([])
    expect(q1).toHaveLength(1)
    expect(qn1).toEqual([])
    expect(readSpy).toHaveBeenCalledTimes(2)

    d1[0].text_preview = 'mutated'
    q1[0].question_preview = 'mutated'
    expect((await inputStore.get(workerId, 'del-1'))?.text_preview).toBe('hello')
    expect((await queryStore.get(workerId, 'qry-1'))?.question_preview).toBe('status?')
    expect(readSpy).toHaveBeenCalledTimes(2)

    await inputStore.settleFailed(workerId, 'del-1', { reason_code: 'delivery_attempt_failed', reason: 'err', certainty: 'unknown' }, NOW)
    await queryStore.settleFailed(workerId, 'qry-1', { reason_code: 'fork_create_failed', reason: 'err', phase: 'establishment', certainty: 'unknown' }, NOW)
    readSpy.mockClear()
    expect(await inputStore.listPendingDeliveries()).toEqual([])
    expect(await inputStore.listPendingNotifications()).toHaveLength(1)
    expect(await queryStore.listInFlight()).toEqual([])
    expect(await queryStore.listPendingNotifications()).toHaveLength(1)
    expect(readSpy).toHaveBeenCalledTimes(2)

    // External mtime + content overwrite invalidates cache; corrupt fails closed.
    const inputFile = join(root, workerId, 'input-deliveries.json')
    const rawInput = await fs.readFile(inputFile, 'utf8')
    await fs.writeFile(inputFile, '{corrupt', 'utf8')
    await expect(inputStore.listPendingNotifications()).rejects.toThrow()
    await fs.writeFile(inputFile, rawInput, 'utf8')
    expect(await inputStore.listPendingNotifications()).toHaveLength(1)
  })
})
