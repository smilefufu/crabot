import { createHash, randomUUID } from 'node:crypto'
import { RpcCallError, RpcError } from 'crabot-shared'
import type { PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import { describe, expect, it, vi } from 'vitest'
import { callPersonalExternalWorker, isPersonalExternalWorkerOpenAtCapacity, personalSpawnCapacity } from '../../src/workers/personal-external-client.js'

const open: PersonalExternalWorkerRequest = {
  operation: 'open', worker_id: 'fixture-worker', incarnation_id: randomUUID(), impl: 'codex', source: { kind: 'spawn' },
}
const sessionId = randomUUID()
const input: PersonalExternalWorkerRequest = { operation: 'input', session_id: sessionId, delivery_id: randomUUID(), text: 'synthetic' }
const observed = { state: 'idle', terminal: { kind: 'headless_text', text: 'fixture' } }
const committed = { control_state: 'running', disposition: 'accepted' }
const deadline = () => Date.now() + 3000

describe('personal external Worker direct client', () => {
  it('sends each approved action once with the original private transport, credential and time left', async () => {
    const requests: PersonalExternalWorkerRequest[] = [open, input, { operation: 'observe', session_id: sessionId },
      { operation: 'interrupt', session_id: sessionId }, { operation: 'close', session_id: sessionId }]
    const replies = [{ session_id: sessionId, session_ref: 'fixture-original' }, { input: committed }, observed, { acknowledged: true }, { stopped: true }]
    const wire = vi.fn()
    for (const [index, request] of requests.entries()) {
      wire.mockResolvedValueOnce(replies[index])
      await expect(callPersonalExternalWorker({ callModuleManagerSensitive: wire }, 'original-test-bearer', request, deadline())).resolves.toEqual(replies[index])
      const [method, params, source, options] = wire.mock.calls[index]
      expect([method, params, source]).toEqual(['agent_user_external_worker', request, 'crabot-agent'])
      expect(options.authorizationBearer).toBe('original-test-bearer')
      expect(options.timeoutMs).toBeGreaterThan(0)
      expect(options.timeoutMs).toBeLessThanOrEqual(3000)
    }
    expect(wire).toHaveBeenCalledTimes(5)
  })

  it('recognizes an authenticated full open, keeping other operations and ordinary errors separate', async () => {
    const remote = new RpcCallError('CAPACITY_WAIT', 'synthetic full')
    const wire = vi.fn().mockRejectedValue(remote)
    const call = (request: PersonalExternalWorkerRequest) => callPersonalExternalWorker({ callModuleManagerSensitive: wire }, 'fixture', request, deadline())
    const getError = (p: ReturnType<typeof call>) => p.then(() => { throw Error('expected refusal') }, e => e)
    const original = await getError(call(open))
    expect(isPersonalExternalWorkerOpenAtCapacity(original)).toBe(true)
    expect(isPersonalExternalWorkerOpenAtCapacity(remote)).toBe(false)
    expect(isPersonalExternalWorkerOpenAtCapacity(await getError(call(input)))).toBe(false)
    wire.mockRejectedValueOnce(Object.assign(new Error('synthetic external error'), { code: 'CAPACITY_WAIT' }))
    const unproven = await getError(call(open))
    expect(unproven).toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(isPersonalExternalWorkerOpenAtCapacity(unproven)).toBe(false)
    expect(wire).toHaveBeenCalledTimes(3)
  })

  it('binds only the original first open to its execution and exact UTF-8 delivery without retaining the text', async () => {
    const source = { worker_id: open.worker_id, incarnation_id: open.incarnation_id, impl: open.impl }
    const initial = { kind: 'delivery' as const, delivery_id: randomUUID(), text: '首问\n不同字节' }
    const remote = new RpcCallError('CAPACITY_WAIT', 'fixture')
    const wire = vi.fn().mockRejectedValue(remote)
    const refused = (command: PersonalExternalWorkerRequest) => callPersonalExternalWorker({ callModuleManagerSensitive: wire }, 'fixture', command, deadline()).catch((e: unknown) => e)
    const error = await refused({ ...open, initial })
    expect(personalSpawnCapacity(error, source)).toEqual({ incarnation_id: source.incarnation_id, impl: source.impl,
      initial: { delivery_id: initial.delivery_id, sha256: createHash('sha256').update(initial.text).digest('hex') } })
    expect(JSON.stringify(error)).not.toContain('首问')
    expect(personalSpawnCapacity(error, { ...source, incarnation_id: randomUUID() })).toBeUndefined()
    expect(personalSpawnCapacity(error, { ...source, worker_id: 'other-worker' })).toBeUndefined()
    expect(personalSpawnCapacity(error, { ...source, impl: 'claude-code' })).toBeUndefined()
    expect(personalSpawnCapacity(remote, source)).toBeUndefined()
    const parent = randomUUID(), query = randomUUID()
    for (const request of [
      { ...open, source: { kind: 'resume' as const, parent_incarnation_id: parent }, initial },
      { ...open, source: { kind: 'fork' as const, parent_incarnation_id: parent, query_id: query }, initial: { kind: 'query' as const, query_id: query, text: initial.text } },
      input,
    ]) expect(personalSpawnCapacity(await refused(request), source)).toBeUndefined()
    expect(personalSpawnCapacity(await refused(open), source)).toEqual({ incarnation_id: source.incarnation_id, impl: source.impl })
  })

  it('keeps both a late input receipt and a late capacity reply from authorizing another attempt', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
    try {
      const wire = vi.fn().mockImplementationOnce(async () => {
        clock.mockReturnValue(110)
        return { input: committed }
      }).mockImplementationOnce(async () => {
        clock.mockReturnValue(120)
        throw new RpcCallError('CAPACITY_WAIT', 'fixture')
      })
      const call = (request: PersonalExternalWorkerRequest, end: number) =>
        callPersonalExternalWorker({ callModuleManagerSensitive: wire }, 'fixture', request, end)
      await expect(call(input, 110)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
      await expect(call(open, 120)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
      expect(wire).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('validates the original request and deadline before any transport, including missing original credentials', async () => {
    const wire = vi.fn()
    const call = (bearer: string | undefined, request: PersonalExternalWorkerRequest, end: number) =>
      callPersonalExternalWorker({ callModuleManagerSensitive: wire }, bearer, request, end)
    await expect(call(undefined, open, deadline())).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(call('fixture', input, Date.now()-1)).rejects.toMatchObject({ code: 'NOT_READY' })
    await expect(call('fixture', { ...input, session_id: 'wrong' }, deadline())).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    expect(wire).not.toHaveBeenCalled()
  })

  it('treats a lost or invalid outcome as unknown and never retries a business action or reopens on an observation', async () => {
    const wire = vi.fn().mockRejectedValueOnce(new RpcCallError('SERVICE_UNAVAILABLE','connection lost'))
      .mockResolvedValueOnce({ session_id: sessionId, session_ref: 'no-original-first-input-result' })
      .mockResolvedValueOnce({ acknowledged: true }).mockResolvedValueOnce({ stopped: false })
      .mockRejectedValueOnce(new RpcError('FORBIDDEN','original private transport required'))
    const call = (request: PersonalExternalWorkerRequest) => callPersonalExternalWorker({ callModuleManagerSensitive: wire }, 'fixture', request, deadline())
    await expect(call(input)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await expect(call({ ...open, initial: { kind: 'delivery', delivery_id: randomUUID(), text: 'fixture' } })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await expect(call({ operation: 'observe', session_id: sessionId })).rejects.toMatchObject({ code: 'NOT_READY' })
    await expect(call({ operation: 'close', session_id: sessionId })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await expect(call(open)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(wire.mock.calls.map(([,r]) => r.operation)).toEqual(['input','open','observe','close','open'])
  })
})
