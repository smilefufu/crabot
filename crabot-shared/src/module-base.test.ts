import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import {
  ModuleBase,
  RpcClient,
  RpcCallError,
  RpcError,
  formatHandlerError,
  rpcErrorHttpStatus,
  isSensitiveRpcCall,
  type SensitiveRpcMethod,
  type TraceStoreInterface,
} from './module-base.js'
import { isExecutionTaskWorkspaceBinding } from './agent-builtin-shell.js'
import { MEMORY_DATA_RPC_METHODS } from './memory-access.js'

const SENSITIVE_METHODS: SensitiveRpcMethod[] = [
  'verify_user_sandbox_human',
  'verify_user_external_worker_source',
  'admin_user_sandbox_setting',
  'agent_user_external_worker',
  'agent_builtin_shell',
  'agent_mcp',
  'get_mcp_call_admission_status',
  'verify_workspace_interrupted_recovery_execution', 'capture_workspace_interrupted_recovery_execution', 'stop_workspace_interrupted_recovery_workers', 'prepare_workspace_interrupted_recovery_worker_stops', 'complete_workspace_interrupted_recovery_worker_stops',
  'verify_workspace_interrupted_recovery_runtime', 'verify_workspace_interrupted_recovery_root', 'prepare_workspace_interrupted_recovery_web', 'resume_workspace_interrupted_recovery_web', 'verify_workspace_interrupted_recovery_web',
  'resolve_request_permission_source', 'resolve_request_permission_sources',
  'get_voice_config', 'submit_voice_turn', 'get_voice_turn_status', 'get_authorized_voice_turn', 'confirm_voice_turn',
  'verify_voice_runtime', 'register_voice_runtime', 'voice_admin_action', 'verify_voice_admin', 'sync_voice_terminal',
  'verify_memory_access',
  'verify_workspace_relocation_job_query', 'preview_workspace_relocation_recovery', 'start_workspace_relocation_recovery', 'get_workspace_relocation_status', 'start_workspace_relocation', 'verify_workspace_relocation_start', 'verify_workspace_relocation_request', 'quiesce_workspace_relocation_web',
  'verify_workspace_relocation_recovery_request', 'verify_workspace_relocation_recovery_admission', 'verify_workspace_relocation_finalization', 'prepare_workspace_relocation_completion', 'resume_workspace_relocation_web',
  'verify_workspace_relocation_recovery_runtime', 'verify_workspace_relocation_recovery_root',
  'resume_workspace_relocation_recovery_web', 'verify_workspace_relocation_recovery_release', 'verify_workspace_relocation_recovery_finalization', 'prepare_workspace_relocation_recovery_completion',
  'verify_workspace_relocation_runtime', 'verify_workspace_relocation_root', 'verify_workspace_relocation_coordinator',
  'capture_workspace_relocation_processes', 'capture_workspace_relocation_workers', 'stop_workspace_relocation_workers',
  'prepare_workspace_relocation_worker_stops', 'complete_workspace_relocation_worker_stops',
  'get_agent_config',
  'resolve_worker_connection',
  'verify_core_agent_runtime',
  'verify_execution_ready',
  'complete_core_agent_cutover',
  'complete_daily_reflection',
  'consume_daily_reflection_trigger',
  'trigger_schedule',
  'register_core_agent',
  'consume_admin_chat_assertion',
  'request_admin_chat_reactivation',
  'reactivate_admin_chat',
  'consume_workboard_admin_assertion',
  'consume_worker_operation_assertion',
  'process_message',
  'change_workboard_admin',
  'install_worker_implementation',
  'verify_worker_implementation',
  'cancel_worker_implementation_operation',
]

test('RPC wall deadline destroys a stalled partial response instead of leaving playback pending', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let sent!: (error?: Error | null) => void, disconnected!: () => void
  const partial = new Promise<void>((resolve, reject) => { sent = error => error ? reject(error) : resolve() })
  const closed = new Promise<void>(resolve => { disconnected = resolve })
  const server = http.createServer((req, res) => {
    req.resume()
    res.on('close', disconnected)
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"success":', sent)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const port = (server.address() as { port: number }).port
  let settled = false
  const response = new RpcClient().call(port, 'send_message', {}, 'voice-probe', undefined, { timeoutMs: 80 })
    .finally(() => { settled = true })
  const timedOut = assert.rejects(response, /timed out/)
  // Establish the actual partial response before advancing the registered timer;
  // slow localhost lookup or delivery of a close event is not an RPC leak.
  await partial
  t.mock.timers.tick(79); await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  await timedOut
  await closed
})

test('interrupted RPC bodies fail promptly even without an explicit call deadline', async () => {
  const server = http.createServer((req, res) => {
    req.resume(); res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"success":')
    setTimeout(() => res.destroy(), 20)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as { port: number }).port
    await assert.rejects(new RpcClient().call(port, 'send_message', {}, 'voice-probe'), /interrupted|aborted|reset/i)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('Memory data closure requires sensitive transport only with host context', async () => {
  const client = new RpcClient()
  for (const method of MEMORY_DATA_RPC_METHODS) {
    const params = { access_context: { actor_kind: 'conversation', memory_enabled: true } }
    assert.equal(isSensitiveRpcCall(method, params), true)
    assert.equal(isSensitiveRpcCall(method, {}), false)
    await assert.rejects(client.call(1, method, params, 'test'),
      (error: unknown) => (error as { code?: string }).code === 'SENSITIVE_RPC_REQUIRES_NO_TRACE_TRANSPORT')
  }
})

test('authentication errors preserve RPC codes and map to HTTP 401/403', () => {
  for (const ErrorType of [RpcError, RpcCallError]) {
    for (const [code, status] of [['UNAUTHORIZED', 401], ['FORBIDDEN', 403]] as const) {
      const error = new ErrorType(code, `expected ${code}`)
      const response = formatHandlerError(error, 'request')
      assert.equal(response.success, false)
      assert.equal(response.error?.code, code)
      assert.equal(rpcErrorHttpStatus(error), status)
    }
    assert.equal(rpcErrorHttpStatus(new ErrorType('SERVICE_UNAVAILABLE', 'unavailable')), 503)
  }
  assert.equal(rpcErrorHttpStatus(new Error('ordinary failure')), 500)
})

test('sensitive RPC classifier requires no-trace transport', () => {
  for (const method of SENSITIVE_METHODS) {
    const params = method === 'process_message' ? { source_type: 'admin_chat' } : method === 'trigger_schedule' ? { reflection_proof: 'proof' } : {}
    assert.equal(isSensitiveRpcCall(method, params), true, method)
  }
})

test('ordinary Channel process_message remains non-sensitive', () => {
  assert.equal(isSensitiveRpcCall('trigger_schedule', { is_builtin: true }), false)
  assert.equal(isSensitiveRpcCall('process_message', { source_type: 'channel' }), false)
  assert.equal(isSensitiveRpcCall('health', {}), false)
})

test('ordinary call rejects a sensitive method before network I/O or trace creation', async () => {
  const traces: TraceStoreInterface = {
    startSpan: () => { throw new Error('trace must not start') },
    endSpan: () => { throw new Error('trace must not end') },
  }
  const client = new RpcClient()
  await assert.rejects(
    client.call(1, 'get_agent_config', { instance_id: 'crabot-agent' }, 'test', {
      traceStore: traces,
      traceId: 'trace-secret',
    }),
    (error: unknown) => (error as { code?: string }).code === 'SENSITIVE_RPC_REQUIRES_NO_TRACE_TRANSPORT',
  )
})

test('personal setting login verification rejects ordinary transport before tracing or network I/O', async () => {
  const trace = { startSpan: () => { throw new Error('trace must not start') }, endSpan: () => {} }
  await assert.rejects(new RpcClient().call(1, 'verify_user_sandbox_human', {}, 'module-manager', {
    traceStore: trace, traceId: 'fixture',
  }), (error: unknown) => (error as { code?: string }).code === 'SENSITIVE_RPC_REQUIRES_NO_TRACE_TRANSPORT')
})

test('workspace relocation RPCs cannot use ordinary traced transport', async () => {
  const client = new RpcClient(), trace = { startSpan: () => { throw new Error('trace must not start') }, endSpan: () => {} }
  for (const method of ['resume_workspace_relocation_recovery_web', 'verify_workspace_relocation_recovery_release', 'verify_workspace_relocation_recovery_finalization', 'prepare_workspace_relocation_recovery_completion', 'verify_workspace_relocation_recovery_runtime', 'verify_workspace_relocation_recovery_root', 'verify_workspace_relocation_recovery_request', 'verify_workspace_relocation_recovery_admission', 'verify_workspace_relocation_finalization', 'prepare_workspace_relocation_completion', 'resume_workspace_relocation_web', 'verify_workspace_relocation_request', 'quiesce_workspace_relocation_web', 'verify_workspace_relocation_coordinator', 'capture_workspace_relocation_processes', 'capture_workspace_relocation_workers', 'stop_workspace_relocation_workers', 'prepare_workspace_relocation_worker_stops', 'complete_workspace_relocation_worker_stops']) await assert.rejects(client.call(1, method, { intent_id: 'fixed' }, 'forged-source', {
    traceStore: trace, traceId: 'fixture',
  }), (error: unknown) => (error as { code?: string }).code === 'SENSITIVE_RPC_REQUIRES_NO_TRACE_TRANSPORT')
})

test('callSensitive rejects methods outside the sensitive closure before network I/O', async () => {
  const client = new RpcClient()
  await assert.rejects(
    client.callSensitive(1, 'health' as SensitiveRpcMethod, {}, 'test'),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_SENSITIVE_RPC_METHOD',
  )
  await assert.rejects(
    client.callSensitive(1, 'process_message', { source_type: 'channel' }, 'test'),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_SENSITIVE_RPC_METHOD',
  )
})

test('get_agent_config puts bearer only in Authorization on sensitive transport', async () => {
  const method = 'get_agent_config'
  const bearer = 'wire-bearer-marker-7f3bc89a'
  const responseSecret = 'response-secret-marker-b96fd470'
  let capturedBody = ''
  let capturedAuthorization: string | undefined
  const server = http.createServer((req, res) => {
    capturedAuthorization = req.headers.authorization
    req.setEncoding('utf8')
    req.on('data', (chunk) => { capturedBody += chunk })
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'response', success: true, data: { connection: responseSecret }, timestamp: new Date().toISOString() }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const result = await new RpcClient().callSensitive(
      address.port,
      method,
      { instance_id: 'crabot-agent' },
      'forged-audit-source',
      { authorizationBearer: bearer },
    )
    assert.deepEqual(result, { connection: responseSecret })
    assert.equal(capturedAuthorization, `Bearer ${bearer}`)
    assert.equal(capturedBody.includes(bearer), false)
    assert.equal(capturedBody.includes('forged-audit-source'), true)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
})

test('sensitive local controls never use HTTP or standalone control, and the HTTP listener has no corresponding methods', async () => {
  const methods = ['admin_user_sandbox_setting', 'verify_user_sandbox_human', 'agent_user_external_worker', 'verify_user_external_worker_source'] as const
  let server!: http.Server, requests = 0, calls = 0
  class Probe extends ModuleBase {
    protected async onStart() { for (const method of methods) this.registerMethod(method, () => { calls++; return {} }) }
    protected async onStop() {}
    protected get listenHost() { return '127.0.0.1' }
    protected createServer(handler: http.RequestListener) {
      server = http.createServer((req, res) => { requests++; handler(req, res) })
      return server
    }
  }
  const module = new Probe({ moduleId: 'probe', moduleType: 'probe', port: 0, version: '1', protocolVersion: '1' })
  const transport = process.env.CRABOT_RPC_TRANSPORT
  delete process.env.CRABOT_RPC_TRANSPORT
  try {
    await module.start()
    const port = (server.address() as { port: number }).port
    for (const mode of ['http', 'ipc']) {
      process.env.CRABOT_RPC_TRANSPORT = mode
      for (const method of methods) {
        await assert.rejects(new RpcClient(port).callModuleManagerSensitive(method, {}, 'probe', { authorizationBearer: 'fixture-only' }),
          (error: RpcError) => error.code === 'FORBIDDEN')
      }
    }
    assert.equal(requests, 0)
    for (const method of methods) {
      const res = await fetch('http://127.0.0.1:' + port + '/' + method, { method: 'POST', body: '{}' })
      assert.equal(res.status, 404)
      await res.text()
    }
    assert.equal(calls, 0)
  } finally {
    if (transport === undefined) delete process.env.CRABOT_RPC_TRANSPORT
    else process.env.CRABOT_RPC_TRANSPORT = transport
    server?.closeAllConnections()
    await module.stop()
  }
})

test('concurrent sensitive calls keep transport bearers request-scoped', async () => {
  const seen = new Map<string, string | undefined>()
  const server = http.createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const request = JSON.parse(body) as { params: { request_id: string } }
      seen.set(request.params.request_id, req.headers.authorization)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: request.params.request_id, success: true, data: { ok: true }, timestamp: new Date().toISOString() }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const client = new RpcClient()
    await Promise.all([
      client.callSensitive(address.port, 'verify_core_agent_runtime', { request_id: 'one' }, 'test', { authorizationBearer: 'token-one' }),
      client.callSensitive(address.port, 'verify_core_agent_runtime', { request_id: 'two' }, 'test', { authorizationBearer: 'token-two' }),
    ])
    assert.equal(seen.get('one'), 'Bearer token-one')
    assert.equal(seen.get('two'), 'Bearer token-two')
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
})

// ── 代理配置持久化（启动即联网模块等不到注册后的推送）──

test('ModuleBase restores persisted proxy config at construction and persists updates', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { ModuleBase } = await import('./module-base.js')
  const { proxyManager } = await import('./proxy-manager.js')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-proxy-persist-'))
  process.env.DATA_DIR = dir

  class ProbeModule extends ModuleBase {
    protected async onStart(): Promise<void> {}
    protected async onStop(): Promise<void> {}
    exposeHandler(name: string): ((params: unknown) => unknown) | undefined {
      return this.methodHandlers.get(name) as ((params: unknown) => unknown) | undefined
    }
  }

  const baseConfig = {
    moduleId: 'probe-1',
    moduleType: 'probe',
    version: '0.0.1',
    protocolVersion: '0.0.1',
    port: 0,
  }

  // 1) 无持久化记录 → system
  new ProbeModule(baseConfig)
  assert.equal((proxyManager as unknown as { config: { mode: string } }).config.mode, 'system')

  // 2) 推送 custom → 立即生效且落盘
  const mod = new ProbeModule(baseConfig)
  const handler = mod.exposeHandler('update_proxy_config')!
  const result = handler({ proxy: { mode: 'custom', custom_url: 'http://127.0.0.1:7890' } }) as { success: true }
  assert.equal(result.success, true)
  assert.equal((proxyManager as unknown as { config: { mode: string } }).config.mode, 'custom')
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'proxy-config.json'), 'utf-8'))
  assert.deepEqual(persisted, { mode: 'custom', custom_url: 'http://127.0.0.1:7890' })

  // 3) 新实例（模拟重启）构造即恢复 custom——不等推送
  new ProbeModule(baseConfig)
  const restored = (proxyManager as unknown as { config: { mode: string; custom_url?: string } }).config
  assert.equal(restored.mode, 'custom')
  assert.equal(restored.custom_url, 'http://127.0.0.1:7890')

  // 4) 损坏文件回退 system，不阻塞启动
  fs.writeFileSync(path.join(dir, 'proxy-config.json'), '{broken')
  new ProbeModule(baseConfig)
  assert.equal((proxyManager as unknown as { config: { mode: string } }).config.mode, 'system')

  delete process.env.DATA_DIR
  fs.rmSync(dir, { recursive: true, force: true })
})

test('shutdown starts cleanup immediately and repeated stop waits for the same cleanup', async () => {
  const { ModuleBase } = await import('./module-base.js')
  let startCleanup!: () => void
  let finishCleanup!: () => void
  const cleanupStarted = new Promise<void>((resolve) => { startCleanup = resolve })
  const cleanupFinished = new Promise<void>((resolve) => { finishCleanup = resolve })
  let onStopCalls = 0

  class ProbeModule extends ModuleBase {
    protected override async onStop(): Promise<void> {
      onStopCalls += 1
      startCleanup()
      await cleanupFinished
    }
    shutdownHandler(): () => Promise<unknown> {
      return this.methodHandlers.get('shutdown') as () => Promise<unknown>
    }
  }

  const mod = new ProbeModule({
    moduleId: 'shutdown-probe',
    moduleType: 'probe',
    version: '0.0.1',
    protocolVersion: '0.0.1',
    port: 0,
  })

  await mod.shutdownHandler()()
  await cleanupStarted
  assert.equal(onStopCalls, 1)

  let secondStopResolved = false
  const secondStop = mod.stop().then(() => { secondStopResolved = true })
  await Promise.resolve()
  assert.equal(secondStopResolved, false)

  finishCleanup()
  await secondStop
  assert.equal(onStopCalls, 1)
})

test('runtime identity probe returns only the MM-injected runtime identity', async () => {
  const { ModuleBase } = await import('./module-base.js')
  const previousInstanceId = process.env.CRABOT_INSTANCE_ID
  const previousRuntimeId = process.env.CRABOT_MODULE_RUNTIME_ID
  process.env.CRABOT_INSTANCE_ID = 'instance-test'
  process.env.CRABOT_MODULE_RUNTIME_ID = 'runtime-test'

  class ProbeModule extends ModuleBase {
    runtimeIdentityHandler(): () => Promise<unknown> {
      return this.methodHandlers.get('get_runtime_identity') as () => Promise<unknown>
    }
  }

  try {
    const mod = new ProbeModule({
      moduleId: 'probe-runtime',
      moduleType: 'probe',
      version: '0.0.1',
      protocolVersion: '0.0.1',
      port: 0,
    })
    assert.deepEqual(await mod.runtimeIdentityHandler()(), {
      instance_id: 'instance-test',
      module_id: 'probe-runtime',
      runtime_id: 'runtime-test',
    })
  } finally {
    if (previousInstanceId === undefined) delete process.env.CRABOT_INSTANCE_ID
    else process.env.CRABOT_INSTANCE_ID = previousInstanceId
    if (previousRuntimeId === undefined) delete process.env.CRABOT_MODULE_RUNTIME_ID
    else process.env.CRABOT_MODULE_RUNTIME_ID = previousRuntimeId
  }
})

test('runtime identity probe fails closed when MM identity is missing', async () => {
  const { ModuleBase } = await import('./module-base.js')
  const previousInstanceId = process.env.CRABOT_INSTANCE_ID
  const previousRuntimeId = process.env.CRABOT_MODULE_RUNTIME_ID
  delete process.env.CRABOT_INSTANCE_ID
  delete process.env.CRABOT_MODULE_RUNTIME_ID

  class ProbeModule extends ModuleBase {
    runtimeIdentityHandler(): () => Promise<unknown> {
      return this.methodHandlers.get('get_runtime_identity') as () => Promise<unknown>
    }
  }

  try {
    const mod = new ProbeModule({
      moduleId: 'probe-runtime',
      moduleType: 'probe',
      version: '0.0.1',
      protocolVersion: '0.0.1',
      port: 0,
    })
    await assert.rejects(
      mod.runtimeIdentityHandler()(),
      (error: unknown) => (error as { code?: string }).code === 'SERVICE_UNAVAILABLE',
    )
  } finally {
    if (previousInstanceId === undefined) delete process.env.CRABOT_INSTANCE_ID
    else process.env.CRABOT_INSTANCE_ID = previousInstanceId
    if (previousRuntimeId === undefined) delete process.env.CRABOT_MODULE_RUNTIME_ID
    else process.env.CRABOT_MODULE_RUNTIME_ID = previousRuntimeId
  }
})

test('RpcClient.updateModuleDefinition forwards module_id, updates and source to module manager', async () => {
  const client = new RpcClient()
  const calls: Array<{ port: number; method: string; params: unknown; source: string }> = []
  client.call = (async (port: number, method: string, params: unknown, source: string) => {
    calls.push({ port, method, params, source })
    return { module_definition: { module_id: 'slack-on-win', module_type: 'channel', ...(params as { updates: Record<string, unknown> }).updates } }
  }) as typeof client.call

  const result = await client.updateModuleDefinition(
    'slack-on-win',
    { cwd: '/tmp/slack-0.1.4', env: { CRABOT_CHANNEL_PLUGIN_PATH: '/tmp/slack-0.1.4/dist/main.js' } },
    'admin'
  )

  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'update_module_definition')
  assert.equal(calls[0].source, 'admin')
  assert.deepEqual(calls[0].params, {
    module_id: 'slack-on-win',
    updates: { cwd: '/tmp/slack-0.1.4', env: { CRABOT_CHANNEL_PLUGIN_PATH: '/tmp/slack-0.1.4/dist/main.js' } },
  })
  assert.equal(result.module_definition.cwd, '/tmp/slack-0.1.4')
})

test('isExecutionTaskWorkspaceBinding accepts w-request-<64 hex> only in default_task', () => {
  const requestWorker = `w-request-${'a'.repeat(64)}`
  assert.equal(isExecutionTaskWorkspaceBinding({
    layout: 'default_task', worker_id: requestWorker, device: '1', inode: '2',
  }), true)
  for (const invalid of [
    { layout: 'legacy_task', worker_id: requestWorker, device: '1', inode: '2' },
    { layout: 'default_task', worker_id: `w-request-${'A'.repeat(64)}`, device: '1', inode: '2' },
    { layout: 'default_task', worker_id: `w-request-${'a'.repeat(63)}`, device: '1', inode: '2' },
    { layout: 'default_task', worker_id: `w-request-${'a'.repeat(64)}.extra`, device: '1', inode: '2' },
    { layout: 'default_task', worker_id: '../escape', device: '1', inode: '2' },
  ]) {
    assert.equal(isExecutionTaskWorkspaceBinding(invalid), false)
  }
})
