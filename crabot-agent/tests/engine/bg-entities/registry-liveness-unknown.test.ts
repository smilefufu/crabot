import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { BgEntityRegistry } from '../../../src/engine/bg-entities/registry'
import { readProcStartTimeStrict } from '../../../src/engine/bg-entities/bg-shell'
import type { BgShellRegistryRecord } from '../../../src/engine/bg-entities/types'

vi.mock('../../../src/engine/bg-entities/bg-shell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/engine/bg-entities/bg-shell')>()
  return {
    ...actual,
    readProcStartTimeStrict: vi.fn(async () => null),
  }
})

function makeShellRecord(overrides: Partial<BgShellRegistryRecord> = {}): BgShellRegistryRecord {
  return {
    entity_id: 'shell-liveness-001',
    type: 'shell',
    status: 'running',
    owner: { friend_id: 'user-A' },
    spawned_by_task_id: 'task-1',
    spawned_at: new Date().toISOString(),
    exit_code: null,
    ended_at: null,
    last_activity_at: new Date().toISOString(),
    command: 'sleep 60',
    log_file: '/tmp/shell-liveness-001.log',
    pid: process.pid,
    pgid: process.pid,
    // 模拟长跑 shell：记录里的启动时间明显早于 now；Windows 上无法用 ps 核实
    process_started_at: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  }
}

let tmpDir: string
let registry: BgEntityRegistry

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'bg-registry-liveness-'))
  process.env.CRABOT_AGENT_DATA_DIR = tmpDir
  registry = new BgEntityRegistry()
  vi.mocked(readProcStartTimeStrict).mockResolvedValue(null)
})

afterEach(() => {
  vi.clearAllMocks()
  rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.CRABOT_AGENT_DATA_DIR
})

describe('reapShellIfDead 判活可靠性', () => {
  it('无法核实启动时间时不把存活进程判死', async () => {
    const record = makeShellRecord()
    await registry.register(record)

    await expect(registry.reapShellIfDead(record)).resolves.toBeNull()
    expect((await registry.get(record.entity_id))?.status).toBe('running')
  })

  it('PID 不存在时仍按死亡收口', async () => {
    const record = makeShellRecord({ pid: 999999, pgid: 999999 })
    await registry.register(record)

    await expect(registry.reapShellIfDead(record)).resolves.toEqual({ status: 'failed', exit_code: -1 })
    expect((await registry.get(record.entity_id))?.status).toBe('failed')
  })

  it('能核实启动时间且与记录不符时（PID 复用）判定死亡', async () => {
    const record = makeShellRecord()
    await registry.register(record)

    vi.mocked(readProcStartTimeStrict).mockResolvedValue(new Date().toISOString())
    const result = await registry.reapShellIfDead(record)
    expect(result).not.toBeNull()
  })

  it('已被另一个路径收口的记录不再重复收口', async () => {
    const record = makeShellRecord()
    await registry.register(record)
    await registry.update(record.entity_id, { status: 'completed', exit_code: 0, ended_at: new Date().toISOString() })

    // reaper / 巡检持有的是收口前的旧快照
    await expect(registry.reapShellIfDead(record)).resolves.toBeNull()
  })
})
