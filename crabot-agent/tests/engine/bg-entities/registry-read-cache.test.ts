import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { BgEntityRegistry } from '../../../src/engine/bg-entities/registry'
import type { BgShellRegistryRecord } from '../../../src/engine/bg-entities/types'

function makeShellRecord(overrides: Partial<BgShellRegistryRecord> = {}): BgShellRegistryRecord {
  return {
    entity_id: 'shell-cache-001',
    type: 'shell',
    status: 'running',
    owner: { friend_id: 'user-A', session_id: 'ses-1' },
    spawned_by_task_id: 'task-1',
    spawned_at: new Date().toISOString(),
    exit_code: null,
    ended_at: null,
    last_activity_at: new Date().toISOString(),
    command: 'echo hello',
    log_file: '/tmp/shell-cache-001.log',
    pid: process.pid,
    pgid: process.pid,
    process_started_at: new Date().toISOString(),
    ...overrides,
  }
}

let tmpDir: string
let registry: BgEntityRegistry
let registryFile: string

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'bg-registry-cache-'))
  process.env.CRABOT_AGENT_DATA_DIR = tmpDir
  registryFile = path.join(tmpDir, 'bg-entities', 'registry.json')
  registry = new BgEntityRegistry()
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.CRABOT_AGENT_DATA_DIR
})

describe('BgEntityRegistry 读缓存', () => {
  it('文件版本不变时复用解析结果，不重复读正文', async () => {
    await registry.register(makeShellRecord())
    const readSpy = vi.spyOn(fs, 'readFile')
    readSpy.mockClear()

    await registry.get('shell-cache-001')
    await registry.get('shell-cache-001')
    await registry.list({ type: 'shell' })

    expect(readSpy).toHaveBeenCalledTimes(1)
  })

  it('外部改写文件后按版本失效并返回新内容', async () => {
    await registry.register(makeShellRecord())
    expect((await registry.get('shell-cache-001'))?.command).toBe('echo hello')

    const raw = JSON.parse(await fs.readFile(registryFile, 'utf8'))
    raw.entities['shell-cache-001'].command = 'echo changed'
    await fs.writeFile(registryFile, JSON.stringify(raw))

    expect((await registry.get('shell-cache-001'))?.command).toBe('echo changed')
  })

  it('调用方修改返回值不会污染缓存', async () => {
    await registry.register(makeShellRecord())

    const first = (await registry.get('shell-cache-001')) as BgShellRegistryRecord
    first.owner.friend_id = 'intruder'
    first.command = 'tampered'

    const second = (await registry.get('shell-cache-001')) as BgShellRegistryRecord
    expect(second.owner.friend_id).toBe('user-A')
    expect(second.command).toBe('echo hello')
  })

  it('损坏的 JSON 自动隔离并写入 corrupt 副本，不污染缓存且修复后可恢复读取', async () => {
    await registry.register(makeShellRecord())
    await registry.get('shell-cache-001')

    await fs.writeFile(registryFile, 'not-json')
    await expect(registry.get('shell-cache-001')).resolves.toBeNull()
    const entries = await fs.readdir(path.dirname(registryFile))
    const quarantine = entries.find((name) => name.startsWith('registry.json.corrupt.'))
    expect(quarantine).toBeDefined()
    expect(await fs.readFile(path.join(path.dirname(registryFile), quarantine!), 'utf8')).toBe('not-json')

    await fs.writeFile(registryFile, JSON.stringify({ entities: { 'shell-cache-001': makeShellRecord({ command: 'echo recovered' }) } }))
    await expect(registry.get('shell-cache-001')).resolves.toMatchObject({ command: 'echo recovered' })
  })

  it('读写串行：rename 不会与读正文重叠', async () => {
    await registry.register(makeShellRecord())

    const originalRead = fs.readFile.bind(fs)
    const originalRename = fs.rename.bind(fs)
    let readEndedAt = 0
    let renameStartedAt = 0

    vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      const result = await originalRead(...args)
      await new Promise((resolve) => setTimeout(resolve, 50))
      readEndedAt = Date.now()
      return result
    })
    vi.spyOn(fs, 'rename').mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
      renameStartedAt = Date.now()
      return originalRename(...args)
    })

    const reading = registry.get('shell-cache-001')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const writing = registry.update('shell-cache-001', { last_activity_at: new Date().toISOString() })

    await Promise.all([reading, writing])
    expect(readEndedAt).toBeGreaterThan(0)
    expect(renameStartedAt).toBeGreaterThanOrEqual(readEndedAt)
  })

  it('owner_worker_id 与 owner_worker_ids 索引精确筛选、克隆隔离并随写/删更新', async () => {
    await registry.register(makeShellRecord({ entity_id: 'shell-w1-a', status: 'running', owner: { friend_id: 'u1', worker_id: 'w-1' }, spawned_by_task_id: 'w-1' }))
    await registry.register(makeShellRecord({ entity_id: 'shell-w1-b', type: 'agent' as never, status: 'completed', owner: { friend_id: 'u1', worker_id: 'w-1' }, spawned_by_task_id: 'w-1' }))
    await registry.register(makeShellRecord({ entity_id: 'shell-w2-a', status: 'running', owner: { friend_id: 'u2', worker_id: 'w-2' }, spawned_by_task_id: 'w-2' }))
    await registry.register(makeShellRecord({ entity_id: 'shell-no-worker', status: 'running', owner: { friend_id: 'u3' }, spawned_by_task_id: 't-3' }))

    // Cold read populates cache + byWorkerId index.
    const w1All = await registry.list({ owner_worker_id: 'w-1' })
    expect(w1All.map((r) => r.entity_id).sort()).toEqual(['shell-w1-a', 'shell-w1-b'])
    w1All[0].status = 'killed'

    const readSpy = vi.spyOn(fs, 'readFile')
    readSpy.mockClear()

    expect((await registry.list({ owner_worker_id: 'w-1', status: ['running'] })).map((r) => r.entity_id)).toEqual(['shell-w1-a'])
    expect((await registry.list({ owner_worker_ids: new Set(['w-1', 'w-2']), type: 'shell' })).map((r) => r.entity_id).sort()).toEqual(['shell-w1-a', 'shell-w2-a'])
    expect(await registry.list({ owner_worker_id: 'w-missing' })).toEqual([])
    expect(readSpy).not.toHaveBeenCalled()

    await registry.update('shell-w1-a', { status: 'completed', exit_code: 0 })
    await registry.settleExitNotification('shell-w1-a', 'delivered')
    await registry.removeTerminalShellsByTask('w-1')
    expect((await registry.list({ owner_worker_id: 'w-1', type: 'shell' }))).toEqual([])
    expect((await registry.list({ owner_worker_ids: new Set(['w-1', 'w-2']), status: ['running'] })).map((r) => r.entity_id)).toEqual(['shell-w2-a'])
  })
})
