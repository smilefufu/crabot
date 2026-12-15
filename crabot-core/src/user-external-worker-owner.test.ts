import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import { UserExternalWorkerExecutionOwner } from './user-external-worker-owner.js'
import { UserExternalWorkerPresenceOwner, initializeUserExternalWorkerPresence, type UserExternalWorkerPresence } from './user-external-worker-presence.js'

type Open = Extract<PersonalExternalWorkerRequest, { operation: 'open' }>
const fresh = (source: Open['source'] = { kind: 'spawn' }): Open => ({
  operation: 'open', worker_id: randomUUID(), incarnation_id: randomUUID(), impl: 'codex', source,
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const directories: string[] = []
afterEach(() => { for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
const forbid = () => Object.assign(new Error('原业务不匹配'), { code: 'FORBIDDEN' })

async function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-personal-worker-owner-')))
  directories.push(directory);fs.chmodSync(directory, 0o700)
  const binding = { installation_id: randomUUID(), owner: 'test-personal-owner' }
  const host = { assertOwner: vi.fn(), assertInitialInventoryEmpty: vi.fn(async () => {}), confirmStopped: vi.fn(async (_original: Readonly<UserExternalWorkerPresence>, _signal: AbortSignal) => false) }
  const presence = await initializeUserExternalWorkerPresence(directory, binding, host)
  const persisted = () => new UserExternalWorkerPresenceOwner(directory, binding, host).list()
  const registered = new Map<string, Open>(), deliveries = new Map<string, string>(), claimed = new Set<string>()
  const native = {
    session_ref: 'provider-real-reference', initial_input: { control_state: 'waiting_action', disposition: 'pending_in_ui' } as const,
    inputIfOrdinary: vi.fn(async (_text: string, verify: () => Promise<void>) => {
      await verify();return { control_state: 'waiting_action', disposition: 'not_pasted' } as const
    }),
    observe: vi.fn(async () => ({ state: 'exited', terminal: { kind: 'headless_text', text: 'existing output' } } as const)),
    interrupt: vi.fn(async () => {}), close: vi.fn(async () => {}),
  }
  const beforeAuthorize = vi.fn(async () => {}), beforeLaunch = vi.fn(async () => {}), beforeVerify = vi.fn(async () => {})
  const launches: string[] = []
  const resolveOpen = vi.fn(async (request: Open) => {
    await beforeAuthorize()
    const original = registered.get(request.incarnation_id)
    if (!original || JSON.stringify(original) !== JSON.stringify(request)) throw forbid()
    const verify = async () => { await beforeVerify();if (!registered.has(request.incarnation_id)) throw forbid() }
    const claim = (id: string) => { if (claimed.has(id)) throw forbid();claimed.add(id) }
    return { verify,
      claimOpen: async () => { claim(request.incarnation_id);if (request.initial) claim(request.initial.kind === 'query' ? request.initial.query_id : request.initial.delivery_id) },
      claimInput: async (id: string, text: string) => { if (deliveries.get(id) !== text) throw forbid();claim(id) },
      launch: async (slot: { presence_id: string }, check: () => Promise<void>) => {
        await check()
        expect(persisted()).toContainEqual(expect.objectContaining({ presence_id: slot.presence_id, phase: 'dispatching', incarnation_id: request.incarnation_id }))
        launches.push(slot.presence_id);await beforeLaunch()
        return { ...native, initial_input: request.initial ? native.initial_input : undefined }
      },
    }
  })
  const control = new UserExternalWorkerExecutionOwner(presence, resolveOpen)
  const owner = {}, current = vi.fn(), work = vi.fn()
  const call = (request: PersonalExternalWorkerRequest, peer: object = owner) => control.call(peer, request, current, work, request.operation === 'open' ? randomUUID() : request.session_id)
  const register = (request: Open) => { registered.set(request.incarnation_id, structuredClone(request));return request }
  return { presence, persisted, host, native, deliveries, registered, claimed, beforeAuthorize, beforeLaunch, beforeVerify,
    resolveOpen, launches, control, owner, current, work, register, call }
}

describe.skipIf(process.platform === 'win32')('qualified personal external execution owner with a real original presence record', () => {
  it.each(['before-reserve', 'before-dispatch'] as const)('refuses ineligible native protection %s without consuming a slot', async stage => {
    const f = await fixture()
    const missing = Object.assign(new Error('native sandbox unavailable'), { code: 'NOT_READY' })
    if (stage === 'before-reserve') f.beforeAuthorize.mockRejectedValueOnce(missing)
    else f.beforeVerify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(missing)
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.launches).toEqual([])
    expect(f.persisted()).toEqual([])
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
    await Promise.all(Array.from({ length: 3 }, () => f.call(f.register(fresh()))))
    expect(f.persisted()).toHaveLength(3)
  })

  it('retains a started tool that refused its own sandbox until the original facility settles the complete boundary', async () => {
    const f = await fixture()
    f.beforeLaunch.mockRejectedValueOnce(Object.assign(new Error('native sandbox startup failed'), { code: 'NOT_READY' }))
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    const [failed] = f.persisted()
    expect(failed).toMatchObject({ phase: 'dispatching', presence_id: f.launches[0] })
    const nextAgent = {}
    await f.call(f.register(fresh()), nextAgent)
    await f.call(f.register(fresh()), nextAgent)
    await expect(f.call(f.register(fresh()), nextAgent)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    f.host.confirmStopped.mockImplementation(async original => original.presence_id === failed.presence_id)
    f.control.revokeOwner(f.owner)
    await vi.waitFor(() => expect(f.persisted()).toHaveLength(2))
    expect(f.persisted().map(p => p.presence_id)).not.toContain(failed.presence_id)
    await f.call(f.register(fresh()), nextAgent)
    expect(f.persisted()).toHaveLength(3)
    expect(f.launches).toHaveLength(4)
  })

  it('admits three of eight real opens across tool, spawn, resume and fork while authorization is in flight', async () => {
    const f = await fixture(), wait = deferred<void>(), parent = randomUUID(), query = randomUUID()
    f.beforeAuthorize.mockImplementation(() => wait.promise)
    const requests = [fresh(), fresh({ kind: 'resume', parent_incarnation_id: parent }), fresh({ kind: 'fork', parent_incarnation_id: parent, query_id: query }),
      ...Array.from({ length: 5 }, () => fresh())]
    requests[1].impl = 'claude-code'
    requests[2].initial = { kind: 'query', query_id: query, text: '原侧问全文' }
    const results = Promise.allSettled(requests.map(request => f.call(f.register(request))))
    expect(f.resolveOpen).toHaveBeenCalledTimes(3);expect(f.launches).toEqual([])
    wait.resolve();const settled = await results
    expect(settled.filter(r => r.status === 'fulfilled')).toHaveLength(3)
    expect(settled.slice(3).map(r => r.status === 'rejected' && r.reason.code)).toEqual(Array(5).fill('CAPACITY_WAIT'))
    expect(f.persisted().map(p => p.phase)).toEqual(Array(3).fill('dispatching'))
    const opened = (settled[2] as PromiseFulfilledResult<any>).value
    expect(opened).toEqual({ session_id: expect.any(String), session_ref: f.native.session_ref, initial_input: f.native.initial_input })
    await expect(f.call({ operation: 'observe', session_id: opened.session_id })).resolves.toMatchObject({ state: 'exited' })
    await expect(f.call({ operation: 'interrupt', session_id: opened.session_id })).resolves.toEqual({ acknowledged: true })
    expect(f.persisted()).toHaveLength(3)
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    expect(f.native.close).not.toHaveBeenCalled()
  })

  it('rejects changed original input or parent before launching, and a consumed launch after verified exit', async () => {
    const f = await fixture(), parent = randomUUID(), query = randomUUID()
    const req = fresh({ kind: 'fork', parent_incarnation_id: parent, query_id: query })
    req.initial = { kind: 'query', query_id: query, text: 'canonical full question' };f.register(req)
    await expect(f.call({ ...req, initial: { ...req.initial, text: 'different full question' } })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.call({ ...req, source: { kind: 'fork', parent_incarnation_id: randomUUID(), query_id: query } })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.persisted()).toEqual([]);expect(f.launches).toEqual([])
    const result = await f.call(req) as { session_id: string }
    f.host.confirmStopped.mockResolvedValue(true)
    await f.call({ operation: 'close', session_id: result.session_id })
    await expect(f.call(req)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.launches).toHaveLength(1);expect(f.persisted()).toEqual([])
  })

  it('binds a native handle to its original Agent, keeps unresolved exits and never consumes a second delivery', async () => {
    const f = await fixture(), req = f.register(fresh()), { session_id } = await f.call(req) as { session_id: string }
    const id = randomUUID(), input = { operation: 'input', session_id, delivery_id: id, text: 'ordinary' } as const
    f.deliveries.set(id, input.text)
    for (const operation of ['observe', 'interrupt', 'close'] as const) {
      await expect(f.call({ operation, session_id }, {})).rejects.toMatchObject({ code: 'FORBIDDEN' })
    }
    await expect(f.call({ ...input, text: 'mismatch' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(f.call(input)).resolves.toEqual({ input: { disposition: 'not_pasted', control_state: 'waiting_action' } })
    await expect(f.call(input)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.native.inputIfOrdinary).toHaveBeenCalledTimes(1)
    f.work.mockImplementation(() => { throw forbid() })
    await expect(f.call({ operation: 'close', session_id })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.persisted()).toHaveLength(1);expect(f.native.close).toHaveBeenCalledTimes(1)
    f.host.confirmStopped.mockResolvedValue(true)
    await expect(f.call({ operation: 'close', session_id })).resolves.toEqual({ stopped: true })
    expect(f.persisted()).toEqual([]);expect(f.native.close).toHaveBeenCalledTimes(1)
    await expect(f.call({ operation: 'close', session_id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.host.confirmStopped.mock.calls.map(([p]) => p.presence_id)).toEqual([f.launches[0], f.launches[0]])
  })

  it('holds the original slot on Agent revocation during dispatch and disposes a late native handle once', async () => {
    const f = await fixture(), wait = deferred<void>(), entered = deferred<void>()
    f.beforeLaunch.mockImplementationOnce(async () => { entered.resolve();await wait.promise })
    const opening = f.call(f.register(fresh()))
    const rejected = expect(opening).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await entered.promise
    f.control.revokeOwner(f.owner)
    expect(f.persisted()).toHaveLength(1);expect(f.host.confirmStopped).not.toHaveBeenCalled()
    const nextAgent = {}
    await f.call(f.register(fresh()), nextAgent);await f.call(f.register(fresh()), nextAgent)
    await expect(f.call(f.register(fresh()), nextAgent)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    wait.resolve();await rejected
    await vi.waitFor(() => expect(f.native.close).toHaveBeenCalledTimes(1))
    expect(f.persisted()).toHaveLength(3)
    f.host.confirmStopped.mockImplementation(async original => original.presence_id === f.launches[0])
    f.control.revokeOwner(f.owner)
    await vi.waitFor(() => expect(f.persisted()).toHaveLength(2))
    await f.call(f.register(fresh()), nextAgent)
    expect(f.persisted().map(p => p.presence_id)).not.toContain(f.launches[0])
    expect(f.native.close).toHaveBeenCalledTimes(1)
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it.each([false, true])('settles each revoked in-flight session through the original writer (first exit unknown=%s)', async unresolved => {
    const f = await fixture(), finishReads = deferred<void>(), finishFirstCheck = deferred<void>()
    const sessionIds: string[] = []
    for (let i = 0; i < 3; i++) {
      const opened = await f.call(f.register(fresh()))
      if (!('session_id' in opened)) throw new Error('expected a worker session')
      sessionIds.push(opened.session_id)
    }
    const originals = f.persisted()
    f.native.observe.mockImplementation(async () => {
      await finishReads.promise
      return { state: 'exited', terminal: { kind: 'headless_text', text: 'original output' } }
    })
    f.host.confirmStopped.mockImplementation(async original => {
      if (original.presence_id !== originals[0].presence_id) return true
      await finishFirstCheck.promise
      return !unresolved
    })
    const reads = Promise.allSettled(sessionIds.map(session_id => f.call({ operation: 'observe', session_id })))
    await vi.waitFor(() => expect(f.native.observe).toHaveBeenCalledTimes(3))
    f.control.revokeOwner(f.owner)
    finishReads.resolve()
    expect((await reads).every(result => result.status === 'rejected')).toBe(true)
    await vi.waitFor(() => expect(f.native.close).toHaveBeenCalledTimes(3))
    expect(f.persisted()).toEqual(originals)
    await vi.waitFor(() => expect(f.host.confirmStopped).toHaveBeenCalledTimes(1))
    finishFirstCheck.resolve()
    await vi.waitFor(() => expect(f.persisted()).toEqual(unresolved ? [originals[0]] : []))
    expect(f.host.confirmStopped.mock.calls.map(([p]) => p.presence_id).sort()).toEqual(
      originals.map(p => p.presence_id).sort())
    expect(f.native.close).toHaveBeenCalledTimes(3)
  })

  it('an explicit close while another original exit check is active still reports unknown and does not repeat the native close', async () => {
    const f = await fixture(), finish = deferred<void>()
    const first = await f.call(f.register(fresh())), second = await f.call(f.register(fresh()))
    if (!('session_id' in first) || !('session_id' in second)) throw new Error('expected two sessions')
    f.host.confirmStopped.mockImplementationOnce(async () => { await finish.promise;return true }).mockResolvedValue(true)
    const firstClose = f.call({ operation: 'close', session_id: first.session_id })
    await vi.waitFor(() => expect(f.host.confirmStopped).toHaveBeenCalledOnce())
    await expect(f.call({ operation: 'close', session_id: second.session_id })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.persisted()).toHaveLength(2)
    finish.resolve()
    await expect(firstClose).resolves.toEqual({ stopped: true })
    await expect(f.call({ operation: 'close', session_id: second.session_id })).resolves.toEqual({ stopped: true })
    expect(f.native.close).toHaveBeenCalledTimes(2)
    expect(f.persisted()).toEqual([])
  })

  it.each([
    { stage: 'verify', keep: 'none' },
    { stage: 'mark', keep: 'original' },
    { stage: 'launch', keep: 'none' },
    { stage: 'launch', keep: 'pending' },
  ] as const)('settles a failed open during another exit check ($stage, retain $keep)', async ({ stage, keep }) => {
    const f = await fixture()
    const opening = deferred<void>(), proceed = deferred<void>(), checking = deferred<void>(), finish = deferred<void>()
    const first = await f.call(f.register(fresh()))
    if (!('session_id' in first)) throw new Error('expected a worker session')
    const pause = async () => {
      opening.resolve();await proceed.promise
      if (stage !== 'mark') throw forbid()
    }
    const launched = stage === 'launch'
    if (launched) f.beforeLaunch.mockImplementationOnce(pause)
    else f.beforeVerify.mockResolvedValueOnce(undefined).mockImplementationOnce(pause)
    const failed = expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await opening.promise
    const [original, pending] = f.persisted()
    expect(pending.phase).toBe(launched ? 'dispatching' : 'prepared')
    const retained = { none: [], original: [original], pending: [pending] }[keep]
    f.host.confirmStopped.mockImplementationOnce(async () => { checking.resolve();await finish.promise;return keep !== 'original' })
      .mockImplementation(async p => keep !== 'pending' && p.presence_id === pending.presence_id)
    const closing = f.call({ operation: 'close', session_id: first.session_id })
    await checking.promise
    proceed.resolve()
    await failed
    expect(f.persisted()).toEqual([original, pending])
    expect(f.host.confirmStopped).toHaveBeenCalledOnce()
    finish.resolve()
    if (keep === 'original') await expect(closing).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    else await expect(closing).resolves.toEqual({ stopped: true })
    const expected = launched ? [original.presence_id, pending.presence_id] : [original.presence_id]
    await vi.waitFor(() => expect(f.host.confirmStopped.mock.calls.map(([p]) => p.presence_id)).toEqual(expected))
    await vi.waitFor(() => expect(f.persisted()).toEqual(retained))
    expect(f.launches).toEqual(expected)
    expect(f.native.close).toHaveBeenCalledOnce()
    await Promise.all(Array.from({ length: 3 - retained.length }, () => f.call(f.register(fresh()))))
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
  })

  it('never cancels an uncertain dispatch mark as a busy writer refusal', async () => {
    const f = await fixture(), rename = fs.renameSync
    const cancel = vi.spyOn(f.presence, 'cancelPrepared')
    const publish = vi.spyOn(fs, 'renameSync').mockImplementationOnce(rename).mockImplementationOnce((from, to) => {
      rename(from, to);throw Error('mark published before confirmation')
    })
    try {
      await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    } finally { publish.mockRestore() }
    expect(f.persisted().map(p => p.phase)).toEqual(['dispatching'])
    expect(cancel).not.toHaveBeenCalled()
    expect(f.launches).toEqual([])
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'NOT_READY' })
  })

  it('can cancel two concurrent undispatched preparations without holding the writer between synchronous removals', async () => {
    const f = await fixture(), failBoth = deferred<void>()
    let checks = 0
    f.beforeVerify.mockImplementation(async () => {
      if (++checks <= 2) return
      await failBoth.promise
      throw forbid()
    })
    const opens = Promise.allSettled([f.call(f.register(fresh())), f.call(f.register(fresh()))])
    await vi.waitFor(() => expect(f.persisted().map(p => p.phase)).toEqual(['prepared', 'prepared']))
    failBoth.resolve()
    const results = await opens
    expect(results.map(r => r.status === 'rejected' && r.reason.code)).toEqual(['FORBIDDEN', 'FORBIDDEN'])
    expect(f.persisted()).toEqual([])
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
    expect(f.native.close).not.toHaveBeenCalled()
  })

  it('keeps the dispatched presence when a real first-input result is missing', async () => {
    const f = await fixture(), request = fresh()
    request.initial = { kind: 'delivery', delivery_id: randomUUID(), text: 'first real action' }
    Object.defineProperty(f.native, 'initial_input', { value: undefined })
    await expect(f.call(f.register(request))).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.persisted()).toHaveLength(1);expect(f.native.close).toHaveBeenCalledTimes(1)
    await expect(f.call(request)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.launches).toHaveLength(1)
  })

  it('a close during native input leaves the original receipt consumed until the late operation can be settled', async () => {
    const f = await fixture(), { session_id } = await f.call(f.register(fresh())) as { session_id: string }
    const entered = deferred<void>(), wait = deferred<void>(), id = randomUUID()
    f.deliveries.set(id, 'one turn')
    f.native.inputIfOrdinary.mockImplementationOnce(async (_text, verify) => {
      await verify();entered.resolve();await wait.promise
      return { disposition: 'not_pasted', control_state: 'waiting_action' }
    })
    const input = f.call({ operation: 'input', session_id, delivery_id: id, text: 'one turn' })
    const rejected = expect(input).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await entered.promise
    await expect(f.call({ operation: 'close', session_id })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.persisted()).toHaveLength(1);expect(f.host.confirmStopped).not.toHaveBeenCalled()
    wait.resolve();await rejected
    await vi.waitFor(() => expect(f.host.confirmStopped).toHaveBeenCalledOnce())
    expect(f.persisted()).toHaveLength(1);expect(f.native.close).toHaveBeenCalledOnce()
    await expect(f.call({ operation: 'close', session_id })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    f.host.confirmStopped.mockResolvedValue(true)
    await expect(f.call({ operation: 'close', session_id })).resolves.toEqual({ stopped: true })
    expect(f.persisted()).toEqual([]);expect(f.native.inputIfOrdinary).toHaveBeenCalledOnce()
  })

  it('does not consume the source if the Agent is revoked between asynchronous verification and durable reservation', async () => {
    const f = await fixture(), reserve = vi.spyOn(f.presence, 'reserve')
    let checks = 0
    f.current.mockImplementation(() => {
      if (++checks === 3) queueMicrotask(() => f.control.revokeOwner(f.owner))
    })
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(reserve).not.toHaveBeenCalled()
    expect(f.claimed.size).toBe(0);expect(f.launches).toEqual([])
  })

  it('revokes pending preflight without reserving or invoking the native facility', async () => {
    const f = await fixture(), wait = deferred<void>();f.beforeAuthorize.mockImplementation(() => wait.promise)
    const opening = f.call(f.register(fresh()))
    const rejected = expect(opening).rejects.toMatchObject({ code: 'FORBIDDEN' })
    f.control.revokeOwner(f.owner);wait.resolve();await rejected
    expect(f.persisted()).toEqual([]);expect(f.launches).toEqual([])
  })
})
