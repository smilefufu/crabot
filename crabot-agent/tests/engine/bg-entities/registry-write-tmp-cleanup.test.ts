import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { BgEntityRegistry } from '../../../src/engine/bg-entities/registry'
import type { BgShellRegistryRecord } from '../../../src/engine/bg-entities/types'

vi.mock('../../../src/core/atomic-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/core/atomic-file')>()
  return {
    ...actual,
    renameWithRetry: vi.fn(async () => {
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
    }),
  }
})

function makeShellRecord(): BgShellRegistryRecord {
  return {
    entity_id: 'shell-tmp-001',
    type: 'shell',
    status: 'running',
    owner: { friend_id: 'user-A' },
    spawned_by_task_id: 'task-1',
    spawned_at: new Date().toISOString(),
    exit_code: null,
    ended_at: null,
    last_activity_at: new Date().toISOString(),
    command: 'echo hello',
    log_file: '/tmp/shell-tmp-001.log',
    pid: process.pid,
    pgid: process.pid,
    process_started_at: new Date().toISOString(),
  }
}

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'bg-registry-tmp-'))
  process.env.CRABOT_AGENT_DATA_DIR = tmpDir
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.CRABOT_AGENT_DATA_DIR
})

describe('BgEntityRegistry 原子写失败清理', () => {
  it('rename 最终失败时删除本次 tmp，并保持失败语义', async () => {
    const registry = new BgEntityRegistry()

    await expect(registry.register(makeShellRecord())).rejects.toThrow(/EPERM/)

    const entries = readdirSync(path.join(tmpDir, 'bg-entities'))
    expect(entries.filter((name) => name.includes('.tmp.'))).toEqual([])
  })
})
