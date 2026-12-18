import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { AdminModule } from './index.js'
import { WorkerImplementationStore } from './worker-implementation-store.js'
import type { WorkerImplementationConfig } from './types.js'

describe('Worker implementation policy in system mode', () => {
  let directory: string
  let store: WorkerImplementationStore
  const location = require('../../scripts/lib/cli-location.cjs')
  const getStatus = vi.fn()

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-worker-policy-'))
    store = new WorkerImplementationStore(directory)
    store.setMutationRunner(async (_domains, _snapshot, persist) => persist())
    vi.spyOn(location, 'assertSelectedCli').mockReturnValue({ scope: 'system', selected: true })
    getStatus.mockReset().mockResolvedValue({ items: [{ impl: 'codex', ready: false, execution_restriction: 'system mode' }] })
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(directory, { recursive: true, force: true })
  })

  async function save(config: WorkerImplementationConfig) {
    const admin = Object.assign(Object.create(AdminModule.prototype), { workerImplementationStore: store, callAgentRpc: getStatus })
    const request = Readable.from([Buffer.from(JSON.stringify({ expected_revision: config.revision, config }))])
    const response = { writeHead: vi.fn(), end: vi.fn() }
    await admin.handlePutWorkerImplementationsApi(request, response)
    return { status: response.writeHead.mock.calls[0][0], body: JSON.parse(response.end.mock.calls[0][0]) }
  }

  it.each(['enable', 'disable', 'preference', 'connection', 'default'] as const)('keeps the original file and revision when changing %s', async field => {
    const initial = await store.load()
    if (field === 'default' || field === 'disable') {
      await store.update(initial.revision, current => ({ ...current,
        implementations: { ...current.implementations, codex: { enabled: true } },
      }))
    }
    const before = await store.load()
    const next = structuredClone(before)
    if (field === 'enable') next.implementations.codex.enabled = true
    if (field === 'disable') next.implementations.codex.enabled = false
    if (field === 'preference') {
      getStatus.mockRejectedValue(new Error('Agent unavailable'))
      next.implementations['claude-code'].preference = '用于整理报告'
    }
    if (field === 'connection') next.implementations.codex.connection = { mode: 'native_account' }
    if (field === 'default') next.default_impl = 'codex'
    expect(await save(next)).toEqual({ status: 400, body: { code: 'ADMIN_WORKER_IMPL_INVALID', error: expect.stringMatching(/只读/) } })
    expect(await new WorkerImplementationStore(directory).load()).toEqual(before)
    expect(getStatus).not.toHaveBeenCalled()
  })

  it('preserves legacy CLI settings when resubmitted or when returning to the builtin default', async () => {
    const initial = await store.load()
    const legacy = await store.update(initial.revision, current => ({ ...current, default_impl: 'codex',
      implementations: { ...current.implementations, codex: { enabled: true, connection: { mode: 'existing_host' }, preference: '原偏好' } },
    }))
    getStatus.mockRejectedValue(new Error('Agent unavailable'))
    const unchanged = await save({ ...legacy, implementations: { ...legacy.implementations,
      codex: { preference: '原偏好', connection: { mode: 'existing_host' }, enabled: true },
    } })
    expect(unchanged.status).toBe(200)
    expect(unchanged.body.config.implementations.codex).toEqual(legacy.implementations.codex)
    const next: WorkerImplementationConfig = unchanged.body.config
    next.default_impl = 'builtin'
    next.implementations.builtin.preference = '优先使用内置工具'
    expect((await save(next)).status).toBe(200)
    const persisted = await new WorkerImplementationStore(directory).load()
    expect(persisted).toEqual({ ...next, revision: next.revision + 1 })
    expect((await save(next)).status).toBe(409)
    expect(getStatus).not.toHaveBeenCalled()
  })

  it('retains offline preference editing on an unrestricted installation', async () => {
    vi.spyOn(location, 'assertSelectedCli').mockReturnValue(null)
    vi.spyOn(require('../../scripts/lib/system-host-execution.cjs'), 'requiresManagedSystemExecution').mockReturnValue(false)
    getStatus.mockRejectedValue(new Error('Agent unavailable'))
    const next = structuredClone(await store.load())
    next.implementations['claude-code'].preference = '原来的使用习惯'
    expect((await save(next)).status).toBe(200)
    expect((await new WorkerImplementationStore(directory).load()).implementations).toEqual(next.implementations)
  })
})
