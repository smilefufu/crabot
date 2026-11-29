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

  it('损坏的 JSON 不进入缓存，修复后恢复读取', async () => {
    await registry.register(makeShellRecord())
    await registry.get('shell-cache-001')

    await fs.writeFile(registryFile, 'not-json')
    await expect(registry.get('shell-cache-001')).rejects.toThrow()

    await fs.writeFile(registryFile, JSON.stringify({ entities: {} }))
    await expect(registry.get('shell-cache-001')).resolves.toBeNull()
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
})
