import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import ModuleManager from './index.js'

// Real MM spawn/IPC/native child identity. The domain broker is an explicit double; no Root or MCP work is claimed.
it('binds a real original Agent IPC call to its captured native birth and rejects its old capability after stop', async () => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-real-mcp-ipc-'))
  const childEntry = path.join(data, 'fixture.mjs'), receipt = path.join(data, 'receipt.json')
  const shared = pathToFileURL(require.resolve('crabot-shared')).href
  await fs.writeFile(childEntry, `
    import { RpcClient } from ${JSON.stringify(shared)}
    import fs from 'node:fs'
    const timer=setInterval(()=>{},1000)
    try {
      const result=await new RpcClient().callSensitive(Number(process.env.CRABOT_MM_PORT),'agent_mcp',
        {operation:'cancel',preparation_id:'a0000000-0000-4000-8000-000000000001'},'claimed-source-ignored',
        {authorizationBearer:process.env.CRABOT_CORE_AGENT_RUNTIME_BEARER,timeoutMs:3000})
      fs.writeFileSync(${JSON.stringify(receipt)},JSON.stringify(result))
    } catch(error) { fs.writeFileSync(${JSON.stringify(receipt)},JSON.stringify({failed:true,code:String(error.code??'unknown')})) }
    process.on('SIGTERM',()=>{clearInterval(timer);process.exit(0)})
  `)
  let guard: (() => void) | undefined, owner: unknown
  const broker = { call: vi.fn(async (original: object, _params: unknown, current: () => void, work: () => void) => {
    owner = original;guard = current;current();work();return { cancelled: true }
  }) }
  const mm = new ModuleManager({ port: 19999, modules: [], shutdown_timeout: 0.2 }, data,
    { transport: 'ipc', agentMcpBroker: broker as any }) as any
  mm.modules.set('crabot-agent', { module_id: 'crabot-agent', module_type: 'agent',
    entry: `"${process.execPath}" "${childEntry}"`, cwd: data, env: {}, port: 19998,
    auto_start: false, auto_restart: false, skip_health_check: false, start_priority: 1, status: 'stopped' })
  try {
    await mm.startModuleProcess('crabot-agent')
    await vi.waitFor(async () => expect(JSON.parse(await fs.readFile(receipt, 'utf8'))).toEqual({ cancelled: true }), { timeout: 5000 })
    const child = mm.processes.get('crabot-agent'), state = mm.childStates.get(child)
    expect(state.mcpIdentity).toMatchObject({ pid: child.pid, parent: process.pid, executable: process.execPath })
    expect(owner).toBe(state);expect(broker.call).toHaveBeenCalledOnce();expect(() => guard!()).not.toThrow()
    await mm.stopModuleProcess('crabot-agent', 'shutdown')
    expect(() => guard!()).toThrow()
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  } finally {
    await mm.stop();await fs.rm(data, { recursive: true, force: true })
  }
}, 10000)
