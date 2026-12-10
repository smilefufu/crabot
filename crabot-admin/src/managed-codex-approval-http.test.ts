import { createHash, createHmac } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import AdminModule from './index.js'
import { newCredentialsFromPassword, readCredentials, writeCredentials } from './credentials.js'

const secret = 'codex-human-http-fixture', route = '/api/agent/managed-codex-approval'
const id = '11111111-1111-4111-8111-111111111111'
const observe = { operation: 'observe', worker_id: 'w-' + id, incarnation_id: id }
const approval = { decision_id: id, worker_id: observe.worker_id, incarnation_id: id, command: '<script>example</script>', expires_at: 2_000_000_000_000 }
let root: string, server: http.Server, url: string, app: any
const call = vi.fn()

function token(sub = 'admin', extra: object = {}) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const iat = Math.floor(Date.now() / 1000)
  const value = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ sub, e: 0, iat, exp: iat + 60, ...extra })
  return value + '.' + createHmac('sha256', secret).update(value).digest('base64url')
}
function headers(bearer = token(), origin = new URL(url).origin) {
  return { Authorization: 'Bearer ' + bearer, Origin: origin, 'Content-Type': 'application/json' }
}
const request = (body: unknown, requestHeaders = headers()) => fetch(url, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) })

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-approval-http-'))
  await writeCredentials(root, await newCredentialsFromPassword('fixture-only', { is_temp: false, changed_via: 'start' }))
  call.mockReset().mockResolvedValue({ approval })
  app = Object.assign(Object.create(AdminModule.prototype), { jwtSecret: secret,
    adminConfig: { data_dir: root, web_port: 0 }, config: { moduleId: 'admin-web' }, rpcClient: { callModuleManagerSensitive: call } })
  server = http.createServer((req, res) => { void app.handleWebRequest(req, res).catch(() => { res.writeHead(500); res.end() }) })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + route
})
afterEach(async () => {
  server?.closeAllConnections()
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  await fs.rm(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('accepts only a current human Admin and same-origin POST before calling the Core', async () => {
  expect((await fetch(url)).status).toBe(401)
  for (const bearer of [token('internal'), token('agent-cli'), token('admin', { agent_cli: { forged: true } }), token('admin', { exp: 1 })]) {
    const reply = await request(observe, headers(bearer))
    expect([401, 403]).toContain(reply.status)
  }
  expect((await request(observe, headers(token(), 'https://elsewhere.invalid'))).status).toBe(403)
  expect((await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token() }, body: '{}' })).status).toBe(403)
  expect(call).not.toHaveBeenCalled()
  const bearer = token(), result = await request(observe, headers(bearer))
  expect(result.status).toBe(200)
  expect(result.headers.get('Cache-Control')).toBe('no-store')
  expect(await result.json()).toEqual({ approval })
  expect(call).toHaveBeenCalledWith('admin_managed_codex_approval', observe, 'admin-web',
    { authorizationBearer: bearer, timeoutMs: 85_000 })
})

it('rejects extra authority, native action identifiers, methods, query parameters and oversized input', async () => {
  expect((await fetch(url, { headers: headers() })).status).toBe(405)
  expect((await fetch(url + '?decision=forged', { method: 'POST', headers: headers(), body: '{}' })).status).toBe(400)
  for (const body of [{ ...observe, verified: true }, { ...observe, command: 'caller command' },
    { operation: 'answer', approval_id: id, decision: 'accept' }, { operation: 'answer', decision_id: id, decision: 'always' }]) {
    expect((await request(body)).status).toBe(400)
  }
  await expect(request({ ...observe, extra: 'x'.repeat(1100) })).rejects.toThrow('fetch failed')
  expect(call).not.toHaveBeenCalled()
})

it('keeps a dispatched decision unknown on transport failure or revoked login and never resends', async () => {
  const answer = { operation: 'answer', decision_id: id, decision: 'accept' }
  call.mockRejectedValueOnce(Object.assign(new Error('private connection detail'), { code: 'RPC_TIMEOUT' }))
  const failed = await request(answer)
  expect(failed.status).toBe(409)
  expect(await failed.json()).toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  expect(call).toHaveBeenCalledOnce()
  call.mockRejectedValueOnce(Object.assign(new Error('unverified runtime reply'), { code: 'INTERNAL_ERROR' }))
  const unknown = await request(answer)
  expect(unknown.status).toBe(409)
  expect(await unknown.json()).toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  expect(call).toHaveBeenCalledTimes(2)
  call.mockImplementationOnce(async () => {
    const credentials = await readCredentials(root)
    await writeCredentials(root, { ...credentials!, token_epoch: 1 })
    return { accepted: true }
  })
  const revoked = await request(answer)
  expect(revoked.status).toBe(409)
  expect(await revoked.json()).toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  expect(call).toHaveBeenCalledTimes(3)
})

it('rejects a mismatched Core response instead of showing an approved action', async () => {
  for (const result of [{ approval: { ...approval, worker_id: 'w-33333333-3333-4333-8333-333333333333' } },
    { approval: { ...approval, command: 'bad\ncommand' } }, { accepted: true, replay: true }]) {
    call.mockResolvedValueOnce(result)
    const reply = await request(observe)
    expect(reply.status).toBe(409)
    expect(await reply.json()).toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  }
})

it('rechecks the real human login for the Core without issuing task or action authority', async () => {
  const bearer = token()
  await expect(app.handleVerifyManagedCodexHuman({}, { authorizationBearer: bearer })).resolves.toEqual({
    verified: true, human_session: createHash('sha256').update(bearer).digest('hex'),
  })
  for (const unauthorized of [undefined, token('internal'), token('agent-cli'), token('admin', { exp: 1 })]) {
    await expect(app.handleVerifyManagedCodexHuman({}, { authorizationBearer: unauthorized })).rejects.toHaveProperty('code', 'FORBIDDEN')
  }
  await expect(app.handleVerifyManagedCodexHuman({ verified: true }, { authorizationBearer: bearer }))
    .rejects.toHaveProperty('code', 'INVALID_PARAMS')
  expect(call).not.toHaveBeenCalled()
})
