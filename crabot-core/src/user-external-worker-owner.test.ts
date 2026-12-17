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
  const launches: string[] = [], enterLaunch = vi.fn()
  const resolveOpen = vi.fn(async (request: Open) => {
    await beforeAuthorize()
    const original = registered.get(request.incarnation_id)
    if (!original || JSON.stringify(original) !== JSON.stringify(request)) throw forbid()
    const verify = async () => { await beforeVerify();if (!registered.has(request.incarnation_id)) throw forbid() }
    const claim = (id: string) => { if (claimed.has(id)) throw forbid();claimed.add(id) }
    return { verify,
      permissionRead: async () => ({ method: 'resolve_request_permission_source' as const, params: { source: request.worker_id },
        deadlineAt: Date.now()+3000, permits: (value: unknown) => value === 'fixture-authorized' }),
      claimOpen: async () => { claim(request.incarnation_id);if (request.initial) claim(request.initial.kind === 'query' ? request.initial.query_id : request.initial.delivery_id) },
      claimInput: async (id: string, text: string) => { if (deliveries.get(id) !== text) throw forbid();claim(id) },
      launch: async (slot: { presence_id: string }, check: () => Promise<void>) => {
        enterLaunch()
        await check()
        expect(persisted()).toContainEqual(expect.objectContaining({ presence_id: slot.presence_id, phase: 'dispatching', incarnation_id: request.incarnation_id }))
        launches.push(slot.presence_id);await beforeLaunch()
        return { ...native, initial_input: request.initial ? native.initial_input : undefined }
      },
    }
  })
  const control = new UserExternalWorkerExecutionOwner(presence, resolveOpen)
  const reopen = () => new UserExternalWorkerExecutionOwner(new UserExternalWorkerPresenceOwner(directory, binding, host), resolveOpen)
  const reserve = (dispatched: boolean) => {
    const { worker_id, incarnation_id, impl } = fresh()
    const slot = presence.reserve({ worker_id, incarnation_id, impl })
    if (dispatched) presence.markDispatching(slot, () => {})
    return slot.presence_id
  }
  const owner = {}, current = vi.fn(), work = vi.fn()
  const verifySource = vi.fn(async () => {})
  const call = (request: PersonalExternalWorkerRequest, peer: object = owner) => control.call(peer, request, current, work, request.operation === 'open' ? randomUUID() : request.session_id, verifySource)
  const register = (request: Open) => { registered.set(request.incarnation_id, structuredClone(request));return request }
  return { presence, persisted, host, native, deliveries, registered, claimed, beforeAuthorize, beforeLaunch, beforeVerify,
    resolveOpen, launches, enterLaunch, control, owner, current, work, register, call, reopen, reserve, verifySource }
}

describe.skipIf(process.platform === 'win32')('qualified personal external execution owner with a real original presence record', () => {
  it('requires the original independent check and claim before any launch or first input', async () => {
    const f = await fixture(), request = f.register(fresh())
    await expect(f.control.call(f.owner,request,f.current,f.work,randomUUID())).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(f.persisted()).toEqual([])
    const reversed = vi.fn(async (action: string) => { if (action==='claim') throw forbid() })
    await expect(f.control.call(f.owner,request,f.current,f.work,randomUUID(),reversed)).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(reversed.mock.calls.map(([action])=>action)).toEqual(['check','claim'])
    expect(f.claimed.size).toBe(0)
    expect(f.launches).toEqual([])
    expect(f.persisted()).toEqual([])
  })
  it('cannot launch when the original input deadline elapses during its claim', async () => {
    const f = await fixture(), request = f.register(fresh()), now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const reverse = async (action: string) => { if (action === 'claim') clock.mockReturnValue(now+3000) }
      await expect(f.control.call(f.owner,request,f.current,f.work,randomUUID(),reverse)).rejects.toMatchObject({code:'FORBIDDEN'})
      expect(f.launches).toEqual([])
      expect(f.persisted()).toEqual([])
    } finally {clock.mockRestore()}
  })

  it('returns three successive slots when the original deadline expires during publication, without replaying the claims', async () => {
    const f = await fixture(), clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now()), rename = fs.renameSync
    const expired = Array.from({ length: 3 }, () => f.register({ ...fresh(),
      initial: { kind: 'delivery', delivery_id: randomUUID(), text: 'first question' } }))
    const marks: string[] = []
    const publish = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to)
      const row = JSON.parse(fs.readFileSync(to, 'utf8')).presences.at(-1)
      if (row?.phase === 'dispatching') {
        marks.push(row.incarnation_id)
        clock.mockReturnValue(Date.now() + 3000)
      }
    })
    try {
      for (const request of expired) await expect(f.call(request)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    } finally { publish.mockRestore();clock.mockRestore() }
    expect(marks).toEqual(expired.map(r => r.incarnation_id))
    expect(f.claimed.size).toBe(6)
    expect(f.enterLaunch).not.toHaveBeenCalled()
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
    expect(f.persisted()).toEqual([])
    await f.call(f.register(fresh()))
    await expect(f.call(expired[0])).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await Promise.all([f.call(f.register(fresh())), f.call(f.register(fresh()))])
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    expect(f.enterLaunch).toHaveBeenCalledTimes(3)
    expect(f.persisted().map(p => p.presence_id)).toEqual(f.launches)
  })

  it('retires only the denied attempt while a different incarnation of the same Worker is live', async () => {
    const f = await fixture(), live = f.register(fresh())
    await f.call(live)
    const original = f.persisted(), denied = f.register({ ...fresh(), worker_id: live.worker_id }), other = {}
    f.work.mockImplementation(() => {
      if (f.presence.list().some(p => p.incarnation_id === denied.incarnation_id && p.phase === 'dispatching')) throw forbid()
    })
    await expect(f.call(denied, other)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.persisted()).toEqual(original)
    await Promise.all([f.call(f.register(fresh())), f.call(f.register(fresh()))])
    f.control.revokeOwner(other)
    await new Promise<void>(done => setImmediate(done))
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
    expect(f.persisted().map(p => p.presence_id)).toEqual(f.launches)
    expect(f.launches).toHaveLength(3)
  })

  it.each(['writer', 'incarnation', 'unpublished', 'unconfirmed'] as const)('does not reuse a pre-launch slot on uncertain %s', async failure => {
    const f = await fixture(), request = f.register(fresh()), rename = fs.renameSync, replacement = randomUUID()
    const publish = vi.spyOn(fs, 'renameSync').mockImplementationOnce(rename).mockImplementationOnce((from, to) => {
      rename(from, to)
      if (failure === 'incarnation') {
        const record = JSON.parse(fs.readFileSync(to, 'utf8'))
        record.presences[0].incarnation_id = replacement
        fs.writeFileSync(to, JSON.stringify(record))
      }
    }).mockImplementationOnce((from, to) => {
      if (failure === 'unconfirmed') rename(from, to)
      throw Error('withdrawal not confirmed')
    })
    f.work.mockImplementation(() => {
      if (!f.presence.list().some(p => p.phase === 'dispatching')) return
      if (failure === 'writer') f.host.assertOwner.mockImplementation(() => { throw Error('lost original writer') })
      throw forbid()
    })
    try {
      await expect(f.call(request)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
      f.work.mockReset()
      await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'NOT_READY' })
      expect(publish).toHaveBeenCalledTimes(failure === 'writer' || failure === 'incarnation' ? 2 : 3)
    } finally { publish.mockRestore();f.host.assertOwner.mockReset() }
    expect(f.enterLaunch).not.toHaveBeenCalled()
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
    const retained = failure === 'incarnation' ? replacement : request.incarnation_id
    expect(f.persisted().map(p => p.incarnation_id)).toEqual(failure === 'unconfirmed' ? [] : [retained])
  })

  it('requires physical proof even when the platform rejects immediately on entry', async () => {
    const f = await fixture(), request = f.register(fresh())
    f.enterLaunch.mockImplementationOnce(() => { throw forbid() })
    await expect(f.call(request)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.enterLaunch).toHaveBeenCalledOnce()
    expect(f.launches).toEqual([])
    const [slot] = f.persisted()
    expect(slot).toMatchObject({ phase: 'dispatching', incarnation_id: request.incarnation_id })
    expect(f.host.confirmStopped.mock.calls.map(([p]) => p)).toEqual([slot])
    f.host.confirmStopped.mockResolvedValue(true)
    await f.call(f.register(fresh()))
    expect(f.persisted().map(p => p.presence_id)).toEqual(f.launches)
    expect(f.launches).toHaveLength(1)
  })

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

  it('rechecks only abandoned exits on the next authorized open and releases each proven slot', async () => {
    const f = await fixture(), next = {}
    const old = await Promise.all(Array.from({ length: 3 }, () => f.call(f.register(fresh()))))
    f.control.revokeOwner(f.owner)
    await vi.waitFor(() => expect(f.host.confirmStopped).toHaveBeenCalledTimes(3))
    const original = f.persisted()
    expect(original).toHaveLength(3)
    f.host.confirmStopped.mockClear().mockRejectedValueOnce(new Error('receipt missing'))
      .mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await expect(f.call(fresh(), next)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
    await f.call(f.register(fresh()), next)
    expect(f.host.confirmStopped.mock.calls.map(([p]) => p)).toEqual(original)
    expect(f.persisted()).toEqual([original[0], original[2], expect.objectContaining({ presence_id: f.launches[3] })])
    await expect(f.call(f.register(fresh()), next)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    f.host.confirmStopped.mockClear().mockResolvedValue(true)
    await f.call(f.register(fresh()), next)
    expect(f.host.confirmStopped.mock.calls.map(([p]) => p)).toEqual([original[0], original[2]])
    await f.call(f.register(fresh()), next)
    await expect(f.call(f.register(fresh()), next)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    for (const result of old) {
      if (!('session_id' in result)) throw new Error('expected a worker session')
      await expect(f.call({ operation: 'close', session_id: result.session_id }, next)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    }
    expect(f.native.close).toHaveBeenCalledTimes(3)
    expect(f.persisted().map(p => p.presence_id)).toEqual(f.launches.slice(3))
    expect(f.host.confirmStopped).toHaveBeenCalledTimes(2)
  })

  it('admits staggered opens sharing a revoked session check without counting the check twice', async () => {
    const f = await fixture(), next = {}, entered = deferred<void>(), finish = deferred<boolean>()
    await Promise.all(Array.from({ length: 3 }, () => f.call(f.register(fresh()))))
    f.control.revokeOwner(f.owner)
    await vi.waitFor(() => expect(f.host.confirmStopped).toHaveBeenCalledTimes(3))
    const old = f.persisted()
    f.host.confirmStopped.mockClear().mockImplementationOnce(() => { entered.resolve();return finish.promise }).mockResolvedValue(true)
    const open = () => f.call(f.register(fresh()), next)
    const first = open()
    await entered.promise
    const burst = Promise.allSettled([first, open(), open(), open()])
    expect(f.persisted()).toEqual(old)
    expect(f.launches).toHaveLength(3)
    finish.resolve(true)
    const results = await burst
    expect(results.map(r => r.status === 'fulfilled' ? 'opened' : r.reason.code)).toEqual(['opened', 'opened', 'opened', 'CAPACITY_WAIT'])
    expect(f.host.confirmStopped.mock.calls.map(([p]) => p)).toEqual(old)
    expect(f.native.close).toHaveBeenCalledTimes(3)
    expect(f.launches).toHaveLength(6)
    expect(f.persisted().map(p => p.presence_id)).toEqual(f.launches.slice(3))
  })

  it('lets a successor arriving during an aborted read check the remaining receipts under its own authority', async () => {
    const f = await fixture(), next = {}, entered = deferred<void>(), finish = deferred<boolean>()
    const old = [f.reserve(true), f.reserve(true), f.reserve(true)]
    f.host.confirmStopped.mockImplementationOnce(() => { entered.resolve();return finish.promise }).mockResolvedValue(true)
    const first = expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await entered.promise
    f.control.revokeOwner(f.owner)
    const request = f.register(fresh()), successor = f.call(request, next)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.host.confirmStopped).toHaveBeenCalledOnce()
    expect(f.host.confirmStopped.mock.calls[0][1].aborted).toBe(true)
    expect(f.persisted().map(p => p.presence_id)).toEqual(old)
    expect(f.launches).toEqual([])
    finish.resolve(true)
    await first
    await expect(successor).resolves.toMatchObject({ session_id: expect.any(String) })
    expect(f.host.confirmStopped.mock.calls.slice(1).map(([p, signal]) => !signal.aborted && p.presence_id)).toEqual(old)
    expect([...f.claimed]).toEqual([request.incarnation_id])
    expect(f.persisted().map(p => p.presence_id)).toEqual(f.launches)
    expect(f.launches).toHaveLength(1)
  })

  it('does not repeat a completed check if its first applicant is subsequently refused capacity', async () => {
    const f = await fixture(), entered = deferred<void>(), finish = deferred<void>(), verify = deferred<void>()
    const old = [f.reserve(true), f.reserve(true), f.reserve(true)]
    f.host.confirmStopped.mockImplementationOnce(async () => { entered.resolve();await finish.promise;return false })
    const first = expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    await entered.promise
    const second = expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    await new Promise<void>(resolve => setImmediate(resolve))
    f.beforeVerify.mockResolvedValueOnce(undefined).mockImplementationOnce(() => verify.promise)
    finish.resolve()
    await first
    verify.resolve()
    await second
    expect(f.host.confirmStopped.mock.calls.map(([p]) => p.presence_id)).toEqual(old)
    expect(f.persisted().map(p => p.presence_id)).toEqual(old)
    expect(f.claimed.size).toBe(0)
  })

  it('rechecks a failed open without waiting for capacity to fill or for the same Agent to disconnect', async () => {
    const f = await fixture()
    f.beforeLaunch.mockRejectedValueOnce(new Error('launch outcome lost'))
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    const [failed] = f.persisted()
    f.host.confirmStopped.mockClear().mockResolvedValue(true)
    await f.call(f.register(fresh()))
    expect(f.host.confirmStopped.mock.calls.map(([p]) => p)).toEqual([failed])
    expect(f.persisted().map(p => p.presence_id)).toEqual([f.launches[1]])
    expect(f.native.close).not.toHaveBeenCalled()
  })

  it('shares one exit check across a burst after reopening and never guesses a prepared record was abandoned', async () => {
    const f = await fixture(), finish = deferred<boolean>()
    const prepared = f.reserve(false), a = f.reserve(true), b = f.reserve(true)
    const control = f.reopen()
    f.host.confirmStopped.mockImplementationOnce(() => finish.promise).mockResolvedValue(true)
    const burst = Promise.allSettled(Array.from({ length: 8 }, () =>
      control.call(f.owner, f.register(fresh()), f.current, f.work, randomUUID(), f.verifySource)))
    await vi.waitFor(() => expect(f.host.confirmStopped).toHaveBeenCalledOnce())
    expect(f.resolveOpen.mock.calls.length).toBeLessThanOrEqual(3)
    expect(f.persisted()).toHaveLength(3)
    expect(f.launches).toEqual([])
    finish.resolve(true)
    const results = await burst
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(2)
    expect(results.filter(r => r.status === 'rejected').map(r => r.reason.code)).toEqual(Array(6).fill('CAPACITY_WAIT'))
    expect(f.host.confirmStopped.mock.calls.map(([p]) => p.presence_id)).toEqual([a, b])
    expect(f.persisted().map(p => p.presence_id)).toEqual([prepared, ...f.launches])
    expect(f.launches).toHaveLength(2)
    expect(f.native.close).not.toHaveBeenCalled()
  })

  it.each(['disconnect', 'authority', 'writer', 'publish'] as const)('blocks a new launch on %s during a late exit check', async failure => {
    const f = await fixture(), finish = deferred<boolean>()
    const old = f.reserve(true)
    f.host.confirmStopped.mockImplementationOnce(() => finish.promise)
    const outcome = f.call(f.register(fresh())).catch(error => error)
    await vi.waitFor(() => expect(f.host.confirmStopped).toHaveBeenCalledOnce())
    if (failure === 'disconnect') f.control.revokeOwner(f.owner)
    if (failure === 'authority') f.registered.clear()
    if (failure === 'writer') f.host.assertOwner.mockImplementation(() => { throw new Error('lost writer') })
    const publish = failure === 'publish' ? vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('no write') }) : undefined
    try {
      finish.resolve(true)
      expect(await outcome).toMatchObject({ code: ['disconnect', 'authority'].includes(failure) ? 'FORBIDDEN' : 'NOT_READY' })
      if (failure === 'publish') await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'NOT_READY' })
    } finally { publish?.mockRestore();f.host.assertOwner.mockReset() }
    expect(f.launches).toEqual([])
    expect(f.claimed.size).toBe(0)
    if (failure !== 'authority') expect(f.persisted().map(p => p.presence_id)).toEqual([old])
  })

  it('does not take over an unresolved close that the original caller can still finish', async () => {
    const f = await fixture()
    const result = await f.call(f.register(fresh()))
    if (!('session_id' in result)) throw new Error('expected a worker session')
    const close = { operation: 'close', session_id: result.session_id } as const
    await expect(f.call(close)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    f.host.confirmStopped.mockClear().mockResolvedValue(true)
    await Promise.all([f.call(f.register(fresh())), f.call(f.register(fresh()))])
    await expect(f.call(f.register(fresh()))).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    expect(f.host.confirmStopped).not.toHaveBeenCalled()
    await expect(f.call(close)).resolves.toEqual({ stopped: true })
    expect(f.native.close).toHaveBeenCalledOnce()
  })

  it('keeps a valid prepared open when a second request rechecks a late receipt before its dispatch', async () => {
    const f = await fixture(), hold = deferred<void>(), reached = deferred<void>(), receipt = deferred<boolean>()
    f.reserve(true)
    f.host.confirmStopped.mockResolvedValueOnce(false).mockImplementationOnce(() => receipt.promise)
    f.beforeVerify.mockImplementation(async () => {
      if (f.beforeVerify.mock.calls.length === 3) { reached.resolve();await hold.promise }
    })
    const first = f.call(f.register(fresh()))
    await reached.promise
    const both = Promise.allSettled([first, f.call(f.register(fresh()))])
    await vi.waitFor(() => expect(f.host.confirmStopped).toHaveBeenCalledTimes(2))
    hold.resolve()
    await new Promise<void>(done => setImmediate(done))
    expect(f.launches).toEqual([])
    receipt.resolve(true)
    expect((await both).map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(f.launches).toHaveLength(2)
    expect(f.persisted().map(p => p.presence_id)).toEqual(f.launches)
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
