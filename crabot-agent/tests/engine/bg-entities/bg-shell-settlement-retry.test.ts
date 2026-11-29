import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { BgEntityRegistry } from '../../../src/engine/bg-entities/registry'
import { runShellWithGrace } from '../../../src/engine/bg-entities/bg-shell'
import type { BgEntityRecord, BgShellRegistryRecord } from '../../../src/engine/bg-entities/types'

class FlakyUpdateRegistry extends BgEntityRegistry {
  updates = 0

  constructor(private readonly failures: number) {
    super()
  }

  override async update(entityId: string, patch: Partial<BgEntityRecord>): Promise<BgEntityRecord | null> {
    this.updates += 1
    if (this.updates <= this.failures) {
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
    }
    return super.update(entityId, patch)
  }
}

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'bg-shell-retry-'))
  process.env.CRABOT_AGENT_DATA_DIR = tmpDir
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  delete process.env.CRABOT_AGENT_DATA_DIR
})

describe('promoted shell 退出结算重试', () => {
  it('写入遇到 EPERM 后重试，成功后才发通知且只发一次', async () => {
    const registry = new FlakyUpdateRegistry(2)
    const onShellExit = vi.fn()

    const result = await runShellWithGrace({
      command: 'sleep 0.1; exit 0',
      cwd: tmpDir,
      owner: { friend_id: '__system_w-1', worker_id: 'w-1' },
      spawned_by_task_id: 'w-1',
      registry,
      gracePeriodMs: 10,
      onShellExit,
    })

    expect(result.kind).toBe('background')
    if (result.kind !== 'background') return
    await vi.waitFor(() => expect(onShellExit).toHaveBeenCalledTimes(1), { timeout: 5_000 })

    expect(onShellExit).toHaveBeenCalledWith(expect.objectContaining({
      entity_id: result.entity_id,
      status: 'completed',
      exit_code: 0,
    }))
    // 两次失败 + 一次成功
    expect(registry.updates).toBe(3)

    const shell = await registry.get(result.entity_id) as BgShellRegistryRecord
    expect(shell.status).toBe('completed')
    expect(shell.exit_notification?.status).toBe('pending')
  })
})
