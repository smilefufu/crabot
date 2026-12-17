import { createHmac } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ExecutionProtectionStatus } from 'crabot-shared'
import { newCredentialsFromPassword, writeCredentials } from './credentials.js'
import type { DesktopClaims } from './desktop-session.js'
import AdminModule from './index.js'

const secret = 'execution-protection-test'
const route = '/api/execution-protection/status'
const status: ExecutionProtectionStatus = {
  deployment_mode: 'system', state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'],
  core_version: '1.0.0', observed_at: '2026-12-03T03:00:00.000Z',
}
let root: string, server: http.Server, endpoint: string
let app: { handleWebRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> }
const call = vi.fn()
const callAgent = vi.fn()
const desktop = { session_id: 'test-session', instance_id: 'test-instance', generation: 'test-generation' }

function authorization(sub: string, session?: DesktopClaims) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const signed = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ sub, e: 0, iat: now, exp: now + 60, desktop: session })
  return { Authorization: 'Bearer ' + signed + '.' + createHmac('sha256', secret).update(signed).digest('base64url') }
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-execution-protection-http-'))
  await writeCredentials(root, await newCredentialsFromPassword('fixture-only', { is_temp: false, changed_via: 'start' }))
  call.mockReset().mockResolvedValue(status)
  callAgent.mockReset().mockResolvedValue({ config_revision: 7, paused_server_names: ['git', 'disabled', 'unregistered'] })
  app = Object.assign(Object.create(AdminModule.prototype), {
    adminConfig: { data_dir: root, web_port: 0 }, config: { moduleId: 'admin-web' },
    jwtSecret: secret, rpcClient: { callModuleManagerSensitive: call, callSensitive: callAgent },
    ensureAgentPort: async () => 20001,
    configMutationCoordinator: { current: async () => ({ revision: 7 }) },
    mcpServerManager: { list: () => [
      { id: 'git-id', name: 'git', enabled: true },
      { id: 'disabled-id', name: 'disabled', enabled: false },
      { id: 'healthy-id', name: 'healthy', enabled: true },
    ] },
    desktopSessions: { validate: (claims: DesktopClaims) => claims.session_id === desktop.session_id && claims.generation === desktop.generation },
  })
  server = http.createServer((req, res) => {
    void app.handleWebRequest(req, res).catch(() => { res.writeHead(500); res.end() })
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port + route
})

afterEach(async () => {
  vi.unstubAllEnvs()
  server?.closeAllConnections()
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  if (root) await fs.rm(root, { recursive: true, force: true })
})

it('keeps the closed cutover reply for all callers before cutover activates', async () => {
  Object.assign(app, { managementOnly: true, cutoverActivated: false })
  const target = endpoint.replace(route, '/api/chat/messages')
  for (const headers of [{}, authorization('internal'), authorization('agent-cli'), authorization('admin')]) {
    const response = await fetch(target, { method: 'POST', headers })
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: 'Core Agent cutover is incomplete' })
  }
  expect(call).not.toHaveBeenCalled()
  expect(callAgent).not.toHaveBeenCalled()
})

it('requires a human Admin session and sends no credentials or caller parameters to the fixed RPC', async () => {
  expect((await fetch(endpoint)).status).toBe(401)
  for (const sub of ['internal', 'agent-cli']) {
    expect((await fetch(endpoint, { headers: authorization(sub) })).status).toBe(403)
  }
  expect(call).not.toHaveBeenCalled()
  const reply = await fetch(endpoint, { headers: authorization('admin') })
  expect(reply.status).toBe(200)
  expect(reply.headers.get('Cache-Control')).toBe('no-store')
  expect(await reply.json()).toEqual(status)
  expect(call).toHaveBeenCalledOnce()
  expect(call).toHaveBeenCalledWith('get_execution_protection_status', {}, 'admin-web', { timeoutMs: 4000 })
})

it('rejects mutations, selectors and any diagnostics that include private material', async () => {
  const headers = authorization('admin')
  expect((await fetch(endpoint, { method: 'POST', headers })).status).toBe(405)
  expect((await fetch(endpoint + '?uid=62002', { headers })).status).toBe(400)
  expect(call).not.toHaveBeenCalled()
  call.mockResolvedValue({ ...status, private_path: '/fixture/private' })
  const mismatch = await fetch(endpoint, { headers })
  expect(mismatch.status).toBe(503)
  expect(await mismatch.text()).not.toContain('/fixture/private')
})

it('accepts a current desktop session and rejects a replaced desktop generation', async () => {
  const stale = { ...desktop, generation: 'stale-generation' }
  expect((await fetch(endpoint, { headers: authorization('admin', stale) })).status).toBe(401)
  expect(call).not.toHaveBeenCalled()
  const current = await fetch(endpoint, { headers: authorization('admin', desktop) })
  expect(current.status).toBe(200)
  expect(await current.json()).toEqual(status)
})

it('projects only the current human Admin’s paused MCP rows and uses a bounded read', async () => {
  const target = endpoint.replace(route, '/api/mcp-servers/runtime/call-status')
  expect((await fetch(target)).status).toBe(401)
  for (const sub of ['internal', 'agent-cli']) {
    expect((await fetch(target, { headers: authorization(sub) })).status).toBe(403)
  }
  const headers = authorization('admin')
  expect((await fetch(target + '?server=git', { headers })).status).toBe(400)
  expect((await fetch(target, { method: 'POST', headers })).status).toBe(405)
  expect(callAgent).not.toHaveBeenCalled()
  const result = await fetch(target, { headers })
  expect(result.headers.get('Cache-Control')).toBe('no-store')
  expect(await result.json()).toEqual({ paused_server_ids: ['git-id'] })
  expect(callAgent).toHaveBeenCalledTimes(1)
  expect(callAgent).toHaveBeenCalledWith(20001, 'get_mcp_call_admission_status', {}, 'admin-web', { timeoutMs: 4000 })
  callAgent.mockResolvedValueOnce({ config_revision: 6, paused_server_names: ['git'] })
  expect((await fetch(target, { headers })).status).toBe(503)
  callAgent.mockResolvedValueOnce({ config_revision: 7, paused_server_names: ['git'], local_path: '/private/fixture' })
  const unavailable = await fetch(target, { headers })
  expect(unavailable.status).toBe(503)
  expect(await unavailable.text()).not.toContain('/private/fixture')
})
