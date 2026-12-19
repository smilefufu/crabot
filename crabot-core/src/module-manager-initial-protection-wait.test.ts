import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ModuleManager from './index.js'

const fixtures: Array<{ mm: any; directory: string; pending: Promise<void>[] }> = []
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.mm.stop()
    await Promise.allSettled(f.pending)
    fs.rmSync(f.directory, { recursive: true, force: true })
  }
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function fixture(moduleId = 'crabot-agent', observed = true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mm-initial-protection-'))
  const definition = { module_id: moduleId, module_type: moduleId === 'crabot-agent' ? 'agent' : 'memory',
    entry: 'node must-not-spawn', auto_start: true, start_priority: 1 }
  let ready = false
  const failure = Object.assign(new Error('protection unavailable'), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  const verify = vi.fn(async () => { if (!ready) throw failure })
  const observe = vi.fn(async (): Promise<unknown> => ({ deployment_mode: 'system', state: ready ? 'ready' : 'not_ready',
    reason_codes: ready ? [] : ['BACKEND_UNAVAILABLE'], core_version: '1.0.0', observed_at: new Date().toISOString() }))
  const mm = new ModuleManager({ modules: [definition], shutdown_timeout: .1 }, directory,
    { assertExecutionReady: verify, ...(observed ? { observeExecutionProtection: observe as any } : {}) }) as any
  mm.modules.set(moduleId, { ...definition, status: 'stopped', port: 19881 })
  mm.publishEvent = vi.fn(async () => {})
  // Stop immediately after the first protection gate, before orphan/schema/spawn work.
  const preparation = vi.spyOn(mm, 'assertWorkspaceProcessStartAllowed').mockRejectedValue(new Error('test preparation boundary'))
  const recover = vi.spyOn(mm.runtimeRegistry, 'recoverOrphans')
  const f = { mm, directory, pending: [] as Promise<void>[] }
  fixtures.push(f)
  const start = () => {
    const pending = mm.startAutoStartModules() as Promise<void>
    f.pending.push(pending)
    return pending
  }
  return { ...f, moduleId, verify, observe, preparation, recover, start, ready: () => { ready = true } }
}

it.each(['crabot-agent', 'memory-default'])('waits for current protection before %s enters preparation once', async id => {
  const f = fixture(id), pending = f.start()
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.preparation).not.toHaveBeenCalled()
  expect(f.recover).not.toHaveBeenCalled()
  expect(f.mm.processes.size).toBe(0)
  f.ready()
  await vi.advanceTimersByTimeAsync(2000)
  await pending
  expect(f.preparation).toHaveBeenCalledOnce()
  expect(f.recover).not.toHaveBeenCalled()
  expect(f.mm.processes.size).toBe(0)
})

it('expires the one initial window and does not revive it after later readiness', async () => {
  const f = fixture(), pending = f.start()
  await vi.advanceTimersByTimeAsync(14999)
  expect(f.preparation).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await pending
  const calls = f.verify.mock.calls.length + f.observe.mock.calls.length
  f.ready()
  await f.start()
  await vi.advanceTimersByTimeAsync(30000)
  expect(f.preparation).not.toHaveBeenCalled()
  expect(f.verify.mock.calls.length + f.observe.mock.calls.length).toBe(calls)
  expect(f.mm.modules.get(f.moduleId).restart_history).toBeUndefined()
})

it.each([
  { state: 'unknown', reason_codes: [] },
  { state: 'not_ready', reason_codes: ['RESOURCE_UNVERIFIED'] },
  { state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE', 'OWNER_UNVERIFIED'] },
  { state: 'ready', reason_codes: ['BACKEND_UNAVAILABLE'] },
])('ends the initial attempt for an ineligible observation %j', async change => {
  const f = fixture()
  f.observe.mockImplementation(async () => ({ deployment_mode: 'system', core_version: '1.0.0',
    observed_at: new Date().toISOString(), ...change }))
  const pending = f.start()
  await vi.advanceTimersByTimeAsync(2000)
  await pending
  expect(f.verify).toHaveBeenCalledOnce()
  expect(f.preparation).not.toHaveBeenCalled()
})

it('does not wait without the trusted system observer or for another module', async () => {
  const f = fixture('crabot-agent', false), other = fixture('other-memory')
  await f.start()
  await other.start()
  expect(f.observe).not.toHaveBeenCalled()
  expect(other.observe).not.toHaveBeenCalled()
  expect(f.verify).toHaveBeenCalledOnce()
  expect(other.verify).toHaveBeenCalledOnce()
})

it('discards a successful first query received after the deadline', async () => {
  const f = fixture()
  let release!: () => void
  f.verify.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
  const pending = f.start()
  await vi.advanceTimersByTimeAsync(15000)
  await pending
  release()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.preparation).not.toHaveBeenCalled()
  expect(f.observe).not.toHaveBeenCalled()
})

it('lets an accepted stop cancel a pending first query and prevents its late start', async () => {
  const f = fixture(), stop = vi.spyOn(f.mm, 'stopModuleProcess').mockResolvedValue(undefined)
  let release!: () => void
  f.verify.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
  const pending = f.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(await f.mm.handleStopModule({ module_id: f.moduleId })).toMatchObject({ status: 'accepted' })
  await pending
  await f.mm.lifecycleQueues.get(f.moduleId)
  expect(stop).toHaveBeenCalledOnce()
  release()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.preparation).not.toHaveBeenCalled()
})

it('keeps the initial intent when a manual restart is rejected before acceptance', async () => {
  const f = fixture(), pending = f.start()
  await vi.advanceTimersByTimeAsync(0)
  await expect(f.mm.handleRestartModule({ module_id: f.moduleId, env: { NODE_OPTIONS: 'untrusted' } }))
    .rejects.toMatchObject({ code: 'MODULE_MANAGER_CORE_MODULE_IMMUTABLE' })
  f.ready()
  await vi.advanceTimersByTimeAsync(2000)
  await pending
  expect(f.preparation).toHaveBeenCalledOnce()
})

it('finishes shutdown without waiting for a late initial query to create a module', async () => {
  const f = fixture()
  let release!: () => void
  f.verify.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
  const pending = f.start()
  await vi.advanceTimersByTimeAsync(0)
  await f.mm.stop()
  await pending
  release()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.preparation).not.toHaveBeenCalled()
})

it('continues immediately when the first check is ready and never retries later preparation', async () => {
  const f = fixture(), began = performance.now()
  f.ready()
  await f.start()
  await f.start()
  expect(performance.now()).toBe(began)
  expect(f.verify).toHaveBeenCalledOnce()
  expect(f.observe).not.toHaveBeenCalled()
  expect(f.preparation).toHaveBeenCalledOnce()
})

it('spaces additional readonly queries and keeps a single finite window', async () => {
  const f = fixture(), times: number[] = []
  f.verify.mockImplementation(async () => { times.push(performance.now());throw new Error('not ready') })
  const read = f.observe.getMockImplementation()!
  f.observe.mockImplementation(async () => { times.push(performance.now());return read() })
  const pending = f.start()
  await vi.advanceTimersByTimeAsync(15000)
  await pending
  expect(times.length).toBeGreaterThan(2)
  expect(times.every((time, index) => index === 0 || time - times[index - 1] >= 1000)).toBe(true)
  expect(times.at(-1)! - times[0]).toBeLessThan(15000)
  expect(f.preparation).not.toHaveBeenCalled()
})

it.each(['start', 'restart'])('lets an accepted manual %s replace the waiting automatic intent', async action => {
  const f = fixture(), stop = vi.spyOn(f.mm, 'stopModuleProcess').mockResolvedValue(undefined)
  const pending = f.start()
  await vi.advanceTimersByTimeAsync(0)
  f.ready()
  const accepted = action === 'start'
    ? await f.mm.handleStartModule({ module_id: f.moduleId })
    : await f.mm.handleRestartModule({ module_id: f.moduleId })
  expect(accepted).toMatchObject({ status: 'accepted' })
  await pending
  await f.mm.lifecycleQueues.get(f.moduleId)
  expect(f.preparation).toHaveBeenCalledOnce()
  expect(stop).toHaveBeenCalledTimes(action === 'restart' ? 1 : 0)
})

it.each(['start', 'restart'])('does not cancel the old intent when manual %s fails protection admission', async action => {
  const f = fixture(), pending = f.start()
  await vi.advanceTimersByTimeAsync(0)
  const request = action === 'start'
    ? f.mm.handleStartModule({ module_id: f.moduleId })
    : f.mm.handleRestartModule({ module_id: f.moduleId })
  await expect(request).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  f.ready()
  await vi.advanceTimersByTimeAsync(2000)
  await pending
  expect(f.preparation).toHaveBeenCalledOnce()
})

it('rejects a late successful check after the original module definition is replaced', async () => {
  const f = fixture()
  let release!: () => void
  f.verify.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
  const pending = f.start()
  await vi.advanceTimersByTimeAsync(0)
  f.mm.modules.set(f.moduleId, { ...f.mm.modules.get(f.moduleId), entry: 'replacement definition' })
  release()
  await pending
  expect(f.preparation).not.toHaveBeenCalled()
  expect(f.observe).not.toHaveBeenCalled()
})

it('checks a newly entered workspace maintenance fence before accepting a late result', async () => {
  const f = fixture()
  let release!: () => void
  f.verify.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
  const pending = f.start()
  await vi.advanceTimersByTimeAsync(0)
  vi.spyOn(f.mm, 'assertWorkspaceStartAllowed').mockImplementation(() => { throw new Error('workspace maintenance') })
  release()
  await pending
  expect(f.preparation).not.toHaveBeenCalled()
  expect(f.observe).not.toHaveBeenCalled()
})

it('remembers a stop for Memory while the earlier Agent initial query is still pending', async () => {
  const f = fixture(), stop = vi.spyOn(f.mm, 'stopModuleProcess').mockResolvedValue(undefined)
  const memory = { module_id: 'memory-default', module_type: 'memory', entry: 'node must-not-spawn',
    auto_start: true, start_priority: 2 }
  f.mm.config.modules.push(memory)
  f.mm.modules.set(memory.module_id, { ...memory, status: 'stopped', port: 19882 })
  let release!: () => void
  f.verify.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
  const pending = f.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(await f.mm.handleStopModule({ module_id: memory.module_id })).toMatchObject({ status: 'accepted' })
  f.ready()
  release()
  await pending
  await f.mm.lifecycleQueues.get(memory.module_id)
  expect(stop).toHaveBeenCalledWith(memory.module_id, 'shutdown')
  expect(f.preparation.mock.calls.map(args => args[0])).toEqual(['crabot-agent'])
})
