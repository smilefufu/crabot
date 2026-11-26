import { afterEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ModuleManager from './index.js'

const fixtures: Array<{ mm: any; directory: string }> = []
afterEach(async () => {
  for (const f of fixtures.splice(0)) { await f.mm.stop();fs.rmSync(f.directory, { recursive: true, force: true }) }
  vi.restoreAllMocks()
})
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mm-execution-'))
  const marker = path.join(directory, 'business-ran')
  const entry = `node -e "require('node:fs').writeFileSync('${marker}','ran');setInterval(()=>{},1000)"`
  const modules = [
    { module_id: 'admin-web', module_type: 'admin', entry: 'node -e "setInterval(()=>{},1000)"', auto_start: false, start_priority: 1, skip_health_check: true },
    { module_id: 'test-memory', module_type: 'memory', entry, auto_start: false, start_priority: 2, skip_health_check: true },
  ]
  let ready = false
  const assertExecutionReady = vi.fn(async () => { if (!ready) throw Object.assign(new Error('protection unavailable'), { code: 'CRABOT_EXECUTION_UNAVAILABLE' }) })
  const mm = new ModuleManager({ modules, shutdown_timeout: 0.1 }, directory, { assertExecutionReady }) as any
  modules.forEach((m, i) => mm.modules.set(m.module_id, { ...m, status: 'stopped', port: 19881 + i }))
  mm.publishEvent = vi.fn(async () => {})
  fixtures.push({ mm, directory })
  return { mm, directory, marker, assertExecutionReady, ready: (value: boolean) => { ready = value } }
}

it('rejects business at acceptance and direct launch before creating a runtime or executing payload', async () => {
  const f = fixture()
  await expect(f.mm.handleStartModule({ module_id: 'test-memory' })).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  await expect(f.mm.startModuleProcess('test-memory')).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  expect(f.mm.processes.size).toBe(0);expect(fs.existsSync(f.marker)).toBe(false)
  expect(fs.existsSync(path.join(f.directory, 'module-runtime-registry', 'records'))).toBe(false)
})

it('refuses a business restart before stopping its existing runtime, while explicit stop remains available', async () => {
  const f = fixture(), stop = vi.spyOn(f.mm, 'stopModuleProcess').mockResolvedValue(undefined)
  await expect(f.mm.handleRestartModule({ module_id: 'test-memory' })).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  expect(stop).not.toHaveBeenCalled()
  await f.mm.handleStopModule({ module_id: 'test-memory' });await f.mm.lifecycleQueues.get('test-memory')
  expect(stop).toHaveBeenCalledOnce()
})

it('keeps the fixed Admin available for repair but refuses executable or environment overrides', async () => {
  const f = fixture()
  await expect(f.mm.handleStartModule({ module_id: 'admin-web', entry_override: 'node -e 1' })).rejects.toMatchObject({ code: 'MODULE_MANAGER_CORE_MODULE_IMMUTABLE' })
  await expect(f.mm.handleStartModule({ module_id: 'admin-web', env: { NODE_OPTIONS: '--require=untrusted' } })).rejects.toMatchObject({ code: 'MODULE_MANAGER_CORE_MODULE_IMMUTABLE' })
  await f.mm.startModuleProcess('admin-web')
  expect(f.mm.processes.has('admin-web')).toBe(true);expect(f.assertExecutionReady).not.toHaveBeenCalled()
})

it('rechecks protection after asynchronous orphan preparation and does not dispatch a late business process', async () => {
  const f = fixture();f.ready(true)
  vi.spyOn(f.mm.runtimeRegistry, 'recoverOrphans').mockImplementation(async () => { f.ready(false) })
  await expect(f.mm.startModuleProcess('test-memory')).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  expect(f.assertExecutionReady).toHaveBeenCalledTimes(2)
  expect(f.mm.processes.size).toBe(0);expect(fs.existsSync(f.marker)).toBe(false)
})

it('does not use execution readiness to bypass the original cutover gate', async () => {
  const f = fixture();f.ready(true);f.mm.managementOnly = true
  await expect(f.mm.startModuleProcess('test-memory')).rejects.toMatchObject({ code: 'MODULE_MANAGER_CUTOVER_INCOMPLETE' })
  expect(f.mm.processes.size).toBe(0);expect(f.assertExecutionReady).not.toHaveBeenCalled()
})

it('does not spawn after shutdown begins during the final execution check', async () => {
  const f = fixture();f.ready(true)
  f.assertExecutionReady.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => { await f.mm.stop() })
  await expect(f.mm.startModuleProcess('test-memory')).rejects.toMatchObject({ code: 'MODULE_MANAGER_SHUTTING_DOWN' })
  expect(f.mm.processes.size).toBe(0);expect(fs.existsSync(f.marker)).toBe(false)
})

it('does not spend crash-restart allowance or queue a retry for unavailable execution protection', async () => {
  const f = fixture(), runtime = f.mm.modules.get('test-memory');runtime.auto_restart = true
  await f.mm.scheduleAutomaticRestart(runtime)
  expect(f.mm.restartTimers.size).toBe(0);expect(runtime.restart_history).toBeUndefined()
  expect(f.mm.processes.size).toBe(0)
})

it('allows an explicit new business start after the same runtime becomes ready', async () => {
  const f = fixture()
  await expect(f.mm.startModuleProcess('test-memory')).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  f.ready(true);await f.mm.startModuleProcess('test-memory')
  const deadline = Date.now() + 3000
  while (!fs.existsSync(f.marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  expect(fs.readFileSync(f.marker, 'utf8')).toBe('ran');expect(f.mm.processes.has('test-memory')).toBe(true)
})
