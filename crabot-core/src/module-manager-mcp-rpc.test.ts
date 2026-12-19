import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ModuleManager from './index.js'

// Actual MM dispatch, bearer and native comparisons. Child objects and the domain broker are explicit doubles.
const fixtures: Array<{ mm: any; directory: string }> = []
afterEach(async () => {
  for (const f of fixtures.splice(0)) { f.mm.processes.clear();f.mm.modules.clear();await f.mm.stop();fs.rmSync(f.directory, { recursive: true, force: true }) }
  vi.restoreAllMocks()
})
function fixture(method: 'agent_mcp' | 'agent_schedule_script' = 'agent_mcp') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mm-mcp-rpc-'))
  const broker = {
    call: vi.fn(async (_owner, _params, current, work) => { current();work();return { verified: true } }),
    drain: async () => {},
  }
  const brokers = method === 'agent_mcp' ? { agentMcpBroker: broker as any } : { agentScheduleBroker: broker as any }
  const mm = new ModuleManager({ port: 19999, modules: [], shutdown_timeout: 0.1 }, directory, { transport: 'ipc', ...brokers }) as any
  fixtures.push({ mm, directory })
  const native = require('../../scripts/lib/process-identity.cjs'), identity = native.inspectProcess(process.pid)
  const child = { pid: process.pid, exitCode: null, signalCode: null }, state = { moduleId: 'crabot-agent', child, runtimeId: 'original', rootExited: false, finalizeStarted: false, mcpIdentity: { ...identity } }
  const credential = { child, token: 'private-original-bearer', revoked: false }
  mm.processes.set('crabot-agent', child);mm.childStates.set(child, state);mm.runtimeBearers.set('crabot-agent', credential)
  const request = { target: 19999, source: 'forged-source-is-ignored', method, params: { operation: 'cancel', preparation_id: 'a0000000-0000-4000-8000-000000000001' }, metadata: { authorizationBearer: credential.token } }
  return { mm, broker, child, state, credential, request, call: (c: object | undefined = child) => mm.dispatchRuntimeCall(request, undefined, c) }
}
describe('MM direct original-Agent execution RPC authorization', () => {
  it.each(['agent_mcp', 'agent_schedule_script'] as const)('%s uses the actual original child state capability', async method => {
    const f = fixture(method);await f.call()
    expect(f.broker.call.mock.calls[0][0]).toBe(f.state)
    expect(f.broker.call).toHaveBeenCalledOnce()
  })
  it.each(['agent_mcp', 'agent_schedule_script'] as const)('%s rejects forwarding and another child with the original bearer', async method => {
    const f = fixture(method)
    await expect(f.mm.dispatchRuntimeCall(f.request)).rejects.toHaveProperty('code', 'FORBIDDEN')
    const other = { ...f.child };f.mm.childStates.set(other, { ...f.state, child: other, moduleId: 'admin-web' })
    await expect(f.call(other)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.broker.call).not.toHaveBeenCalled()
  })
  it.each(['bearer', 'revoked', 'state', 'native', 'exit'] as const)('refuses changed %s before dispatch', async kind => {
    const f = fixture()
    if (kind === 'bearer') f.request.metadata.authorizationBearer = 'not-the-bearer'
    if (kind === 'revoked') f.credential.revoked = true
    if (kind === 'state') f.mm.childStates.set(f.child, { ...f.state })
    if (kind === 'native') f.state.mcpIdentity.started += '-replacement'
    if (kind === 'exit') f.state.rootExited = true
    if (kind === 'state') {
      // The same bearer cannot authorize an old saved state after asynchronous preparation.
      let release!: () => void
      f.broker.call.mockImplementation(async (_owner, _params, current) => { await new Promise<void>(r => { release = r });current();return { verified: true } })
      const pending = f.call();await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      f.mm.childStates.set(f.child, f.state);release();await expect(pending).rejects.toHaveProperty('code', 'FORBIDDEN')
    } else {
      await expect(f.call()).rejects.toThrow();expect(f.broker.call).not.toHaveBeenCalled()
    }
  })
})
