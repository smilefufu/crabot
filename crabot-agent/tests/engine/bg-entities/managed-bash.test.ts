import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentBuiltinShellRequest, AgentBuiltinShellResult } from 'crabot-shared'
import { BgEntityRegistry } from '../../../src/engine/bg-entities/registry.js'
import { createBashTool } from '../../../src/engine/tools/bash-tool.js'
import { createKillTool } from '../../../src/engine/tools/kill-tool.js'
import { createOutputTool } from '../../../src/engine/tools/output-tool.js'

const worker_id = 'w-601f178f-da54-4f3f-bf99-fb80b2c9374c'
const domain_id = '3d55e2c7-d199-403b-a8c9-9cc37f659575'
const work = new Set<string>()
const command = "printf '%s' '报告完成'"

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all([...work].map(root => fs.rm(root, { recursive: true, force: true })))
  work.clear()
})

async function fixture(read: () => AgentBuiltinShellResult, stop: () => boolean = () => true) {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-managed-bash-'))
  work.add(data)
  vi.stubEnv('CRABOT_AGENT_DATA_DIR', path.join(data, 'agent'))
  const cwd = path.join(data, 'workspaces', 'default', 'tasks', worker_id)
  await fs.mkdir(cwd, { recursive: true, mode: 0o700 })
  const file = path.join(data, 'agent', 'registry.json')
  const rpc = vi.fn(async (request: AgentBuiltinShellRequest): Promise<AgentBuiltinShellResult> => {
    if (request.operation === 'prepare') return { prepared: true, domain: { domain_id, execution_id: 'builtin-shell-' + request.attempt_id } }
    if (request.operation === 'start') return { started: true }
    if (request.operation === 'read') return read()
    if (request.operation === 'cancel') return { stopped: stop() }
    return { stopped: false }
  })
  const registry = new BgEntityRegistry(file, () => rpc)
  const onShellExit = vi.fn()
  const options = { registry, owner: { friend_id: 'fixture-friend', worker_id }, taskId: worker_id, onShellExit }
  const bgDeps = { registry, cursorMap: new Map<string, number>(), ownerWorkerId: worker_id, taskId: worker_id }
  return { cwd, file, rpc, registry, onShellExit, options, bgDeps }
}

it('runs regular Bash against the original default task identity and renders a real scoped exit response', async () => {
  const f = await fixture(() => ({ output: { outcome: 'exited', exit_code: 7, cleanup: 'complete',
    chunks: [{ stream: 'stdout', data_base64: Buffer.from('报告完成').toString('base64') }], next_offset: 12 } }))
  const tool = createBashTool(() => f.cwd, undefined, f.options)
  const result = await tool.call({ command }, {} as never)
  expect(result.output).toContain('报告完成')
  expect(result.output).toMatch(/7/)
  const inode = (await fs.stat(f.cwd, { bigint: true })).ino.toString()
  expect(f.rpc.mock.calls[0][0]).toMatchObject({ operation: 'prepare', task_workspace: { worker_id, inode, layout: 'default_task' } })
  expect(f.rpc.mock.calls[1][0]).toMatchObject({ operation: 'start', source: command })
  expect(await f.registry.list()).toEqual([])
})

it('promotes the same working domain and confirms the exact cancellation via the existing Kill tool', async () => {
  let stopped = false
  const f = await fixture(() => ({ output: { outcome: stopped ? 'aborted' : 'running',
    exit_code: null, cleanup: stopped ? 'complete' : 'pending', chunks: [], next_offset: 0 } }), () => { stopped = true; return true })
  const tool = createBashTool(() => f.cwd, undefined, f.options, 25)
  const response = await tool.call({ command }, {} as never)
  const entityId = /shell_[a-f0-9-]+/.exec(response.output)?.[0]
  expect(entityId).toBeTruthy()
  const original = await f.registry.get(entityId!)
  expect(original).toMatchObject({ type: 'shell', status: 'running', managed_domain: { domain_id } })
  expect(original).not.toHaveProperty('pid')
  expect((await createKillTool(f.bgDeps).call({ entity_id: entityId }, {} as never)).isError).toBe(false)
  await vi.waitFor(() => expect(f.onShellExit).toHaveBeenCalledWith(expect.objectContaining({ entity_id: entityId, status: 'killed' })))
  expect(f.rpc.mock.calls.filter(([request]) => request.operation === 'start')).toHaveLength(1)
  const preparation = f.rpc.mock.calls[0][0]
  expect(f.rpc.mock.calls.find(([request]) => request.operation === 'cancel')?.[0])
    .toMatchObject({ attempt_id: 'attempt_id' in preparation ? preparation.attempt_id : '' })
})

it('preserves unknown state and resolves only the original managed domain after replacement', async () => {
  const f = await fixture(() => ({ output: { outcome: 'outcome_unknown', exit_code: null, cleanup: 'unknown', chunks: [], next_offset: 0 } }), () => false)
  const result = await createBashTool(() => f.cwd, undefined, f.options).call({ command }, {} as never)
  expect(result.isError).toBe(true)
  const original = (await f.registry.list())[0]
  expect(original).toMatchObject({ type: 'shell', status: 'running', managed_cleanup_unknown: true })
  const output = await createOutputTool(f.bgDeps).call({ entity_id: original.entity_id }, {} as never)
  expect(output.output).toContain('outcome_unknown')
  const confirm = vi.fn(async () => ({ stopped: true as const }))
  const restored = new BgEntityRegistry(f.file, () => confirm)
  const repair = await restored.recoverPersistent()
  expect(repair.deadShells).toHaveLength(1)
  expect(repair.deadShells[0]).toMatchObject({ status: 'failed', exit_notification: { status: 'pending' } })
  expect(confirm).toHaveBeenCalledOnce()
  expect(confirm).toHaveBeenCalledWith({ operation: 'reconcile', domain: expect.objectContaining({ domain_id }) })
})

it('rejects a sibling or unqualified directory before any domain request', async () => {
  const f = await fixture(() => { throw new Error('not reached') })
  const unverified = path.join(f.cwd, '..', 'other_task')
  const result = await createBashTool(() => unverified, undefined, f.options).call({ command }, {} as never)
  expect(result.isError).toBe(true)
  expect(result.output).toContain('工作区')
  expect(f.rpc).not.toHaveBeenCalled()
})

