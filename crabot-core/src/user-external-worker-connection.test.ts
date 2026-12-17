import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { RuntimeRpcPeer, workerConnectionPrefix, type RuntimeRpcCall } from 'crabot-shared/dist/runtime-rpc.js'
import { PersonalExternalWorkerSourceChecks } from './user-external-worker-private-check.js'

const params = { impl: 'codex' as const, expected_policy_revision: 7 }
const provider = { mode: 'admin_provider' as const, revision: 7, provider_id: 'fixture', model_id: 'fixture-model' }
const reply = (token: string) => ({ policy_revision: 7, connection_revision: 'a'.repeat(64),
  connection: { endpoint: 'https://fixture.invalid/v1', apikey: token, format: 'openai-responses', model_id: provider.model_id, provider_id: provider.provider_id } })

function fixture(checks = new PersonalExternalWorkerSourceChecks(), child = {}, bearer = randomUUID()) {
  const request = { operation: 'open' as const, worker_id: randomUUID(), impl: params.impl,
    incarnation_id: randomUUID(), source: { kind: 'spawn' as const } }
  const presence = { impl: params.impl, worker_id: request.worker_id, incarnation_id: request.incarnation_id,
    presence_id: randomUUID(), phase: 'prepared' as const }
  const abort = new AbortController()
  const permission = { method: 'resolve_request_permission_source' as const, params: { kind: 'group' },
    permits: (result: unknown) => result === true, deadlineAt: Date.now() + 3000, provider }
  const call = (method: string, params: unknown) => ({ target: 12, source: 'crabot-agent', method, params, metadata: { authorizationBearer: bearer } })
  const auth = call(permission.method, permission.params), connection = call('resolve_worker_connection', params)
  const resolve = vi.fn(async () => reply(randomUUID()))
  let active = true
  const run = (read: (id: string) => Promise<void>) => checks.verify(request, 'claim', permission, {
    child, bearer, adminPort: 12,
    current() { if (!active) throw Error('new generation') },
    readAdmin: async call => call.method === permission.method ? true : resolve(),
    askAgent: async ({ challenge_id }) => { await read(challenge_id);return { verified: true, challenge_id } },
  }, abort.signal, presence)
  const allow = (id: string) => checks.read(id, child, auth)!
  const fetch = (id: string, call: RuntimeRpcCall = connection, caller = child) => checks.read(workerConnectionPrefix + id, caller, call)!
  return { run, allow, fetch, abort, resolve, child, connection, checks, bearer, presence, replace: () => { active = false } }
}

describe('a connection belongs only to the original open claim', () => {
  it('matches concurrent identical resolutions in reverse order over the real runtime envelope', async () => {
    const checks = new PersonalExternalWorkerSourceChecks(), a = fixture(checks), b = fixture(checks, a.child, a.bearer)
    const first = Promise.withResolvers<ReturnType<typeof reply>>(), second = Promise.withResolvers<ReturnType<typeof reply>>()
    a.resolve.mockImplementation(() => first.promise)
    b.resolve.mockImplementation(() => second.promise)
    const left = new EventEmitter(), right = new EventEmitter()
    const sender = (other: EventEmitter) => ({ send(message: object) { queueMicrotask(() => other.emit('message', structuredClone(message))) } })
    const agent = new RuntimeRpcPeer(Object.assign(left, sender(right))), core = new RuntimeRpcPeer(Object.assign(right, sender(left)))
    core.handle((call, envelope) => checks.read(envelope, a.child, call))
    const open = (f: typeof a) => f.run(async id => {
      await agent.callUserExternalWorkerPermission(12, 'resolve_request_permission_source', { kind: 'group' }, f.bearer, id, 1000)
      await agent.callUserExternalWorkerConnection(12, params, f.bearer, id, 1000)
    })
    const one = open(a), two = open(b)
    const both = Promise.allSettled([one, two])
    try {
      await vi.waitFor(() => { expect(a.resolve).toHaveBeenCalledOnce();expect(b.resolve).toHaveBeenCalledOnce() })
      second.resolve(reply('second-marker'))
      expect(await two).toMatchObject({ presence_id: b.presence.presence_id, connection: { apikey: 'second-marker' } })
      first.resolve(reply('first-marker'))
      expect(await one).toMatchObject({ presence_id: a.presence.presence_id, connection: { apikey: 'first-marker' } })
    } finally {
      agent.close()
      core.close()
      await both
    }
  })

  it.each(['absent', 'wrong-tool', 'wrong-policy', 'wrong-peer', 'wrong-bearer', 'malformed', 'stale', 'provider', 'embedded', 'runtime-bearer', 'replaced', 'cancelled', 'duplicate', 'suppressed', 'premature'] as const)(
    'rejects a %s resolver and does not route a late envelope', async fault => {
      const f = fixture()
      let sent = ''
      await expect(f.run(async id => {
        sent = id
        if (fault === 'premature') await expect(f.fetch(id)).rejects.toMatchObject({ code: 'FORBIDDEN' })
        await f.allow(id)
        if (fault === 'absent') return
        const attempt = structuredClone(f.connection)
        if (fault === 'wrong-tool') attempt.params = { ...params, impl: 'claude-code' }
        if (fault === 'wrong-policy') attempt.params = { ...params, expected_policy_revision: 8 }
        if (fault === 'wrong-bearer') attempt.metadata.authorizationBearer = randomUUID()
        if (fault === 'malformed') f.resolve.mockResolvedValue({ ...reply('unused'), connection_revision: '' })
        if (fault === 'stale') f.resolve.mockResolvedValue({ ...reply('unused'), policy_revision: 8 })
        if (fault === 'provider') f.resolve.mockResolvedValue({ ...reply('unused'), connection: { ...reply('unused').connection, provider_id: 'other' } })
        if (fault === 'runtime-bearer') f.resolve.mockResolvedValue(reply(f.bearer))
        if (fault === 'embedded') f.resolve.mockResolvedValue(reply('fixture.invalid'))
        if (fault === 'replaced') f.resolve.mockImplementation(async () => { f.replace();return reply('unused') })
        if (fault === 'cancelled') f.resolve.mockImplementation(async () => { f.abort.abort();return reply('unused') })
        await f.fetch(id, attempt, fault === 'wrong-peer' ? {} : f.child)
        if (fault === 'duplicate') await f.fetch(id)
        if (fault === 'suppressed') await expect(f.fetch(id)).rejects.toMatchObject({ code: 'FORBIDDEN' })
      })).rejects.toMatchObject({ code: 'FORBIDDEN' })
      await expect(f.fetch(sent)).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(f.resolve.mock.calls.length).toBeLessThanOrEqual(1)
    })
})
