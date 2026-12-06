import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ShellLivenessSweep } from '../../../src/engine/bg-entities/liveness-sweep'
import { BgEntityRegistry } from '../../../src/engine/bg-entities/registry'
import type { BgShellRegistryRecord } from '../../../src/engine/bg-entities/types'

function makeRunningShell(overrides: Partial<BgShellRegistryRecord> = {}): BgShellRegistryRecord {
  return {
    entity_id: 'shell-live-001',
    type: 'shell',
    status: 'running',
    owner: { friend_id: '__system_w-1', worker_id: 'w-1' },
    spawned_by_task_id: 'w-1',
    spawned_at: new Date().toISOString(),
    exit_code: null,
    ended_at: null,
    last_activity_at: new Date().toISOString(),
    command: 'sleep 60',
    log_file: '/tmp/shell-live-001.log',
    pid: 12345,
    pgid: 12345,
    process_started_at: new Date().toISOString(),
    ...overrides,
  }
}

function fakeRegistry(list: BgShellRegistryRecord[], reaped: { status: 'completed' | 'failed' | 'killed'; exit_code: number } | null) {
  return {
    list: vi.fn(async () => list),
    reapShellIfDead: vi.fn(async () => reaped),
    get: vi.fn(async (id: string) => list.find(record => record.entity_id === id) ?? null),
  }
}

beforeEach(() => {
  vi.useRealTimers()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ShellLivenessSweep', () => {
  it('已死的 running shell 被收口并按既有通知字段回调一次', async () => {
    const record = makeRunningShell()
    const registry = fakeRegistry([record], { status: 'completed', exit_code: 0 })
    const onDeadShell = vi.fn()

    const sweep = new ShellLivenessSweep(registry, onDeadShell)
    await sweep.poll()

    expect(registry.reapShellIfDead).toHaveBeenCalledWith(record)
    expect(onDeadShell).toHaveBeenCalledTimes(1)
    expect(onDeadShell).toHaveBeenCalledWith(expect.objectContaining({
      entity_id: 'shell-live-001',
      command: 'sleep 60',
      status: 'completed',
      exit_code: 0,
      spawned_by_task_id: 'w-1',
      worker_id: 'w-1',
      owner_friend_id: '__system_w-1',
    }))
  })

  it('存活或无法判定的 shell 不收口', async () => {
    const registry = fakeRegistry([makeRunningShell()], null)
    const onDeadShell = vi.fn()

    await new ShellLivenessSweep(registry, onDeadShell).poll()

    expect(onDeadShell).not.toHaveBeenCalled()
  })

  it('重复巡检不会重复通知', async () => {
    const record = makeRunningShell()
    const registry = fakeRegistry([record], { status: 'completed', exit_code: 0 })
    const onDeadShell = vi.fn()
    const sweep = new ShellLivenessSweep(registry, onDeadShell)

    await sweep.poll()
    // 第二次巡检时该记录已被收口，不再出现在 running 列表
    registry.list.mockResolvedValueOnce([])
    await sweep.poll()

    expect(onDeadShell).toHaveBeenCalledTimes(1)
  })

  it('已终态记录不会被再次收口', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bg-registry-reap-guard-'))
    process.env.CRABOT_AGENT_DATA_DIR = dir
    try {
      const registry = new BgEntityRegistry()
      await registry.register(makeRunningShell({
        entity_id: 'shell-already-done',
        status: 'completed',
        exit_code: 0,
        ended_at: new Date().toISOString(),
        exit_notification: { status: 'delivered', updated_at: new Date().toISOString(), attempts: 1 },
      }))
      const record = (await registry.get('shell-already-done')) as BgShellRegistryRecord
      await expect(registry.reapShellIfDead(record)).resolves.toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
      delete process.env.CRABOT_AGENT_DATA_DIR
    }
  })

  it('按 300s 周期触发，stop 后不再触发', async () => {
    vi.useFakeTimers()
    const registry = fakeRegistry([], null)
    const sweep = new ShellLivenessSweep(registry, vi.fn())

    sweep.start()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(registry.list).toHaveBeenCalledTimes(1)

    sweep.stop()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(registry.list).toHaveBeenCalledTimes(1)
  })
})
