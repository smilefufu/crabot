import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { openLegacyMmRpc } from '../legacy-mm-rpc.mjs'
import { probeSystemReadiness } from '../system-control.mjs'
import { promisify } from 'node:util'
import control from '../runtime-control.cjs'
import { probeMmModules, probeMmHealthy, probeHealthStatus } from '../mm-probe.mjs'
const require = createRequire(import.meta.url)
const identity = require('../process-identity.cjs')
const root = fileURLToPath(new URL('../../..', import.meta.url))

test('private runtime calls bind the current OS peer and keep bearer separate from params', async () => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-control-'))
  const before = identity.listListeningTcpPorts(process.pid)
  const transport = require('../local-auth-transport.cjs')
  assert.notEqual(transport.authAddress(data), transport.authAddress(data, identity.inspectProcess(process.pid), 'runtime'))
  let observed
  const server = await control.startRuntimeControl({ dataDir: data, root, target: 19000, dispatch(call, peer) {
    observed = { call, peer }
    return { text: call.params.text, binary: new Uint8Array([1, 2]) }
  } })
  try {
    assert.equal(control.hasRuntimeControl(data), true)
    const result = await control.callRuntimeControl(data, { target: 19000, source: 'not-an-authenticated-identity', method: 'fixture',
      params: { text: 'synthetic' }, metadata: { authorizationBearer: 'metadata-only' } })
    assert.equal(result.text, 'synthetic')
    assert.deepEqual([...result.binary], [1, 2])
    assert.equal(observed.peer.pid, process.pid)
    assert.equal(observed.call.metadata.authorizationBearer, 'metadata-only')
    assert.equal(JSON.stringify(observed.call.params).includes('metadata-only'), false)
    assert.deepEqual(identity.listListeningTcpPorts(process.pid), before)
    const file = path.join(data, 'runtime-control.json')
    const description = JSON.parse(await fs.readFile(file, 'utf8'))
    await fs.writeFile(file, JSON.stringify({ ...description, server: { ...description.server, started: 'stale' } }))
    await assert.rejects(control.callRuntimeControl(data, { target: 19000, source: 'fixture', method: 'fixture', params: {} }))
    await fs.writeFile(file, JSON.stringify(description) + '\n')
  } finally { await server.close(); await fs.rm(data, { recursive: true, force: true }) }
})


test('standalone shared client uses verified local control and retains sensitive error types', async () => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-control-client-'))
  const { RuntimeRpcError } = require('../../../crabot-shared/dist/index.js')
  const origins = []
  const server = await control.startRuntimeControl({ dataDir: data, root, target: 19000, dispatch(call, peer) {
    origins.push(peer.pid)
    assert.equal(call.source, 'untrusted-source')
    if (call.metadata?.authorizationBearer !== 'synthetic-bearer') throw new RuntimeRpcError('FORBIDDEN', 'Denied')
    assert.deepEqual(call.params, { expected_module_id: 'crabot-agent' })
    return { verified: true }
  } })
  try {
    const entry = path.join(root, 'crabot-shared/dist/index.js')
    const source = `
      const {RpcClient,RpcCallError}=require(${JSON.stringify(entry)})
      const client=new RpcClient(19000)
      ;(async()=>{
        const result=await client.callSensitive(19000,'verify_core_agent_runtime',{expected_module_id:'crabot-agent'},'untrusted-source',{authorizationBearer:'synthetic-bearer'})
        let denied=false
        try {await client.callSensitive(19000,'verify_core_agent_runtime',{expected_module_id:'crabot-agent'},'untrusted-source',{})}
        catch(error){denied=error instanceof RpcCallError&&error.code==='FORBIDDEN'}
        console.log(JSON.stringify({verified:result.verified,denied}))
      })().catch(()=>{process.exitCode=1})
    `
    const result = await promisify(execFile)(process.execPath, ['--input-type=commonjs', '-e', source], {
      env: { ...process.env, CRABOT_RPC_TRANSPORT: 'ipc', CRABOT_HOME: root, CRABOT_RUNTIME_DATA_DIR: data }, timeout: 5000,
    })
    assert.deepEqual(JSON.parse(result.stdout), { verified: true, denied: true })
    assert.ok(origins.every(pid => pid !== process.pid))
    assert.equal(result.stderr, '')
  } finally { await server.close(); await fs.rm(data, { recursive: true, force: true }) }
})


test('health probes use the verified local pipe and never fall back to an unrelated HTTP listener', async () => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-control-probe-'))
  const calls = []
  const server = await control.startRuntimeControl({ dataDir: data, root, target: 19000, dispatch(call) {
    calls.push(call)
    if (call.method === 'list_modules') return { modules: [{ module_id: 'admin-web', status: 'running', port: 19001 }] }
    return { status: call.target === 19000 ? 'healthy' : 'degraded' }
  } })
  const noHttp = () => { throw new Error('Unexpected HTTP probe') }
  try {
    assert.equal((await probeMmModules(19000, noHttp, { dataDir: data }))[0].module_id, 'admin-web')
    assert.equal(await probeMmHealthy(19000, noHttp, { dataDir: data }), true)
    assert.equal(await probeHealthStatus(19001, noHttp, { dataDir: data }), 'degraded')
    assert.equal(calls.length, 3)
    const file = path.join(data, 'runtime-control.json')
    const description = JSON.parse(await fs.readFile(file, 'utf8'))
    await fs.writeFile(file, JSON.stringify({ ...description, server: { ...description.server, started: 'changed' } }))
    let attempts = 0
    assert.equal(await probeHealthStatus(19000, () => { attempts++; return {} }, { dataDir: data }), null)
    assert.equal(attempts, 0)
    await fs.writeFile(file, JSON.stringify(description) + '\n')
  } finally { await server.close(); await fs.rm(data, { recursive: true, force: true }) }
})

test('runtime byte streams keep the caller deadline beyond a handshake and carry frames over 64 KiB', { timeout: 15000 }, async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-control-stream-'))
  const server = await control.startRuntimeControl({ dataDir: data, root, target: 19000, async dispatch(call) {
    if (call.method === 'delayed') await new Promise(resolve => setTimeout(resolve, 6500))
    return call.params
  } })
  t.after(async () => { await server.close(); await fs.rm(data, { recursive: true, force: true }) })
  const bytes = new Uint8Array(256 * 1024).fill(37)
  const large = await control.callRuntimeControl(data, { target: 19000, source: 'fixture', method: 'echo', params: { bytes } }, { timeoutMs: 2000 })
  assert.deepEqual(Buffer.from(large.bytes), Buffer.from(bytes))
  assert.deepEqual(await control.callRuntimeControl(data, { target: 19000, source: 'fixture', method: 'delayed', params: { completed: true } }, { timeoutMs: 10000 }), { completed: true })
})


test('a required local generation checks the original peer and sends one shutdown after the definition read', async t => {
  const data = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-pinned-generation-')))
  const self = identity.inspectProcess(process.pid), generation = randomUUID(), calls = []
  await fs.writeFile(path.join(data, 'instance-runtime.json'), JSON.stringify({ schema_version: 2, control_transport: 'pipe',
    instance_id: 'a'.repeat(64), generation, data_dir: data, install_root: await fs.realpath(root),
    controller: self, mm: self, mm_port: 19000 }), { mode: 0o600 })
  const server = await control.startRuntimeControl({ dataDir: data, root, target: 19000, dispatch(call) {
    calls.push([call.method, call.params])
    return call.method === 'get_module_definition' ? { definition: { module_id: 'crabot-agent' } } : {}
  } })
  t.after(async () => { await server.close(); await fs.rm(data, { recursive: true, force: true }) })

  await assert.rejects(openLegacyMmRpc(self, 19000, { dataDir: data, expectedGeneration: randomUUID() }))
  await assert.rejects(openLegacyMmRpc({ ...self, started: 'fixture-old' }, 19000, { dataDir: data, expectedGeneration: generation }))
  const unopened = await openLegacyMmRpc(self, 19000, { dataDir: data, expectedGeneration: generation })
  try { await assert.rejects(unopened.shutdown()) } finally { unopened.close() }
  assert.deepEqual(calls, [])
  const rpc = await openLegacyMmRpc(self, 19000, { dataDir: data, expectedGeneration: generation })
  try {
    assert.equal((await rpc.getDefinition('crabot-agent')).module_id, 'crabot-agent')
    await rpc.shutdown()
    await assert.rejects(rpc.shutdown())
  } finally { rpc.close() }
  assert.deepEqual(calls, [['get_module_definition', { module_id: 'crabot-agent' }], ['shutdown', { expected_generation: generation }]])

  const missingRecord = await openLegacyMmRpc(self, 19000, { dataDir: data, expectedGeneration: generation })
  await missingRecord.getDefinition('crabot-agent')
  await fs.rename(path.join(data, 'instance-runtime.json'), path.join(data, 'retained-record.json'))
  try { await assert.rejects(missingRecord.shutdown()) } finally { missingRecord.close() }
  assert.deepEqual(calls.map(([method]) => method), ['get_module_definition', 'shutdown', 'get_module_definition'])

})

test('missing preview IPC cannot select an HTTP listener during stop or restored health checks', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-missing-pipe-'))
  await fs.writeFile(path.join(data, 'mm.pid'), String(process.pid))
  let connections = 0
  const server = createServer((_, response) => response.end('{"success":true,"data":{"modules":[]}}'))
  server.on('connection', () => connections++)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await fs.rm(data, { recursive: true, force: true })
  })
  const port = server.address().port, self = identity.inspectProcess(process.pid)
  await assert.rejects(async () => {
    const rpc = await openLegacyMmRpc(self, port, { dataDir: data, expectedGeneration: randomUUID() })
    rpc.close()
  })
  assert.deepEqual(await probeSystemReadiness(port, data, { expectedServer: self }), { ready: false, health: 'unhealthy' })
  assert.equal(connections, 0)
})
