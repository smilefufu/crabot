import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { RuntimeRpcError } from 'crabot-shared'
import type { ManagedCodexObservation } from 'crabot-shared/dist/managed-codex-session.js'
import type { IncarnationHandle, SpawnSpec } from '../../src/workers/types.js'

const { open, host, terminal } = vi.hoisted(() => ({ open: vi.fn(), host: vi.fn(), terminal: vi.fn() }))
vi.mock('../../src/workers/codex/managed-worker-session.js', () => ({ openManagedCodexWorkerSession: open }))
vi.mock('../../src/engine/execution-protection.js', () => ({ assertHostExecutionAllowed: host }))
vi.mock('../../src/workers/tmux/driver.js', () => ({ TmuxDriver: class { newSession = terminal; isAlive = terminal } }))

import { CodexWorkerAdapter } from '../../src/workers/codex/adapter.js'
import * as metaStore from '../../src/workers/meta-store.js'

describe('Codex adapter original managed App Server session', () => {
  let root: string, adapter: CodexWorkerAdapter, spec: SpawnSpec
  let observation: ManagedCodexObservation
  let session: { thread_id: string; worker_runtime: { device: string; inode: string }; submit: ReturnType<typeof vi.fn>;
    observe: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; interrupt: ReturnType<typeof vi.fn>; decline: ReturnType<typeof vi.fn> }
  let verify: ReturnType<typeof vi.fn>, changed: ReturnType<typeof vi.fn>, accepted: ReturnType<typeof vi.fn>
  const instances: CodexWorkerAdapter[] = []
  const turn = randomUUID()

  beforeEach(async () => {
    vi.clearAllMocks()
    root = await fs.mkdtemp(join(tmpdir(), 'crabot-managed-codex-adapter-'))
    const runtime = join(root, 'runtime'), workspace = join(root, 'workspace')
    await fs.mkdir(runtime, { mode: 0o700 }); await fs.mkdir(workspace, { mode: 0o700 })
    const info = await fs.stat(runtime, { bigint: true })
    spec = { worker_id: 'w-' + randomUUID(), incarnation_id: randomUUID(), prompt: 'original task',
      workspace: { root: workspace, runtime_root: runtime, workspace_id: 'default' } }
    observation = { turn: { id: turn, status: 'running' }, approval: null, output: '' }
    session = { thread_id: randomUUID(), worker_runtime: { device: String(info.dev), inode: String(info.ino) },
      submit: vi.fn(async () => turn), observe: vi.fn(async () => structuredClone(observation)),
      close: vi.fn(async () => {}), interrupt: vi.fn(async () => {}), decline: vi.fn(async () => {}) }
    verify = vi.fn(async () => {}); changed = vi.fn(); accepted = vi.fn(async () => {})
    open.mockImplementation(async (_rpc, _spec, check) => { await check(); return session })
    host.mockImplementation(() => { throw new Error('host execution must not be used') })
    terminal.mockImplementation(() => { throw new Error('TUI must not be used') })
    adapter = new CodexWorkerAdapter({ dataDir: join(root, 'adapter'), onStateChange: changed,
      managedSession: () => ({ rpc: vi.fn(), verify }) })
    instances.push(adapter)
  })

  afterEach(async () => {
    for (const item of instances.splice(0)) await item.dispose().catch(() => {})
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  const meta = async (root: string, handle: IncarnationHandle) => JSON.parse(await fs.readFile(join(root, 'adapter', handle.worker_id, `meta-${handle.seq}.json`), 'utf8'))

  it('returns the real original thread and first accepted input without an early state callback', async () => {
    const h = await adapter.spawn(spec)
    expect(h).toMatchObject({ worker_id: spec.worker_id, incarnation_id: spec.incarnation_id, impl: 'codex',
      session_ref: session.thread_id, initial_input: { disposition: 'accepted', control_state: 'running' } })
    expect(session.submit).toHaveBeenCalledTimes(1); expect(session.submit).toHaveBeenCalledWith(spec.prompt)
    expect(verify).toHaveBeenCalledWith({ worker_id: spec.worker_id, incarnation_id: spec.incarnation_id })
    expect(changed).not.toHaveBeenCalled()
    expect(host).not.toHaveBeenCalled(); expect(terminal).not.toHaveBeenCalled()
    expect(await meta(root, h)).toMatchObject({ state: 'running', session_id: session.thread_id,
      managed_runtime_device: session.worker_runtime.device, managed_runtime_inode: session.worker_runtime.inode })
  })

  it('reports a native completion boundary once as idle, without claiming task success or exit', async () => {
    const h = await adapter.spawn(spec)
    observation = { turn: { id: turn, status: 'completed' }, approval: null, output: 'original output' }
    expect(await adapter.state(h)).toBe('idle')
    expect(await adapter.state(h)).toBe('idle')
    expect(changed).toHaveBeenCalledTimes(1); expect(changed).toHaveBeenCalledWith(h, 'idle', { completionSource: 'codex_turn_complete' })
    expect(session.close).not.toHaveBeenCalled()
    expect(await adapter.readTerminal(h)).toMatchObject({ kind: 'headless_text', text: 'original output' })
    expect((await meta(root, h)).state).toBe('idle')
  })

  it('does not turn interrupted or failed turns into completion evidence', async () => {
    const h = await adapter.spawn(spec)
    observation.turn = { id: turn, status: 'interrupted' }
    expect(await adapter.state(h)).toBe('idle')
    expect(changed).toHaveBeenCalledTimes(1); expect(changed).toHaveBeenCalledWith(h, 'idle', undefined)
    expect(session.close).not.toHaveBeenCalled()
  })

  it('retains a human-required approval without offering a Manager approval path', async () => {
    const h = await adapter.spawn(spec)
    observation.approval = { id: randomUUID(), command: 'original command' }
    expect(await adapter.state(h)).toBe('idle')
    expect(changed).toHaveBeenLastCalledWith(h, 'idle', { waitReason: 'human_approval_required' })
    await expect(adapter.sendInput(h, 'must not replace approval')).rejects.toMatchObject({ disposition: 'not_pasted' })
    await expect(adapter.respondToUi(h, { kind: 'keys', keys: ['Enter'] })).rejects.toThrow()
    expect(session.submit).toHaveBeenCalledTimes(1)
    expect(session.decline).not.toHaveBeenCalled()
  })

  it('accepts a new input only after the old native turn ends and settles onAccepted once', async () => {
    const h = await adapter.spawn(spec)
    observation.turn = { id: turn, status: 'completed' }
    const next = randomUUID(); session.submit.mockResolvedValueOnce(next)
    await adapter.sendInput(h, 'second turn', { onAccepted: accepted })
    expect(session.submit).toHaveBeenLastCalledWith('second turn')
    expect(accepted).toHaveBeenCalledTimes(1)
    observation.turn = { id: next, status: 'running' }
    expect(await adapter.state(h)).toBe('running')
  })

  it('refuses steering and aborted input before dispatch', async () => {
    const h = await adapter.spawn(spec)
    await expect(adapter.sendInput(h, 'busy')).rejects.toMatchObject({ disposition: 'not_pasted' })
    const abort = new AbortController(); abort.abort()
    observation.turn = { id: turn, status: 'completed' }
    await expect(adapter.sendInput(h, 'aborted', { delivery_id: randomUUID(), signal: abort.signal, onAccepted: accepted })).rejects.toThrow()
    expect(session.submit).toHaveBeenCalledTimes(1); expect(accepted).not.toHaveBeenCalled()
  })

  it('rejects a mismatched original handle without touching the session', async () => {
    const h = await adapter.spawn(spec); session.observe.mockClear()
    await expect(adapter.sendInput({ ...h, session_ref: randomUUID() }, 'forged')).rejects.toThrow()
    await expect(adapter.state({ ...h, incarnation_id: randomUUID() })).rejects.toThrow()
    await expect(adapter.state({ ...h, impl: 'builtin' })).rejects.toThrow()
    await expect(adapter.state({ ...h, query_id: randomUUID() })).rejects.toThrow()
    expect(session.observe).not.toHaveBeenCalled(); expect(session.close).not.toHaveBeenCalled()
  })

  it('closes only the original session when an observation changes the accepted turn', async () => {
    const h = await adapter.spawn(spec)
    observation.turn = { id: randomUUID(), status: 'completed' }
    await expect(adapter.state(h)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(session.close).toHaveBeenCalledTimes(1)
    expect(changed.mock.calls.some(([, , report]) => report?.completionSource)).toBe(false)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('does not retry or report accepted after the opening input outcome is unknown', async () => {
    session.submit.mockRejectedValueOnce(new RuntimeRpcError('OUTCOME_UNKNOWN', 'unknown'))
    await expect(adapter.spawn(spec)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(session.submit).toHaveBeenCalledTimes(1); expect(open).toHaveBeenCalledTimes(1)
    expect(session.close).toHaveBeenCalledTimes(1); expect(changed).not.toHaveBeenCalled()
  })

  it('does not publish stopped until the original Core close receipt is verified', async () => {
    const h = await adapter.spawn(spec)
    let finish!: () => void
    session.close.mockImplementation(() => new Promise<void>(resolve => { finish = resolve }))
    const stopping = adapter.stop(h)
    await vi.waitFor(() => expect(session.close).toHaveBeenCalledTimes(1))
    expect(changed).not.toHaveBeenCalled(); expect((await meta(root, h)).state).toBe('running')
    finish(); await stopping
    expect(changed).toHaveBeenLastCalledWith(h, 'exited', expect.objectContaining({ endReason: 'killed' }))
    expect((await meta(root, h)).state).toBe('exited')
    await adapter.stop(h); expect(session.close).toHaveBeenCalledTimes(1)
  })

  it('retains the original active record if Core cannot prove the close', async () => {
    const h = await adapter.spawn(spec)
    session.close.mockRejectedValue(new RuntimeRpcError('OUTCOME_UNKNOWN', 'not proved'))
    await expect(adapter.stop(h)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect((await meta(root, h)).state).toBe('running'); expect(changed).not.toHaveBeenCalled()
  })

  it('closes an opening session if disposal started, without submitting or emitting state', async () => {
    let ready!: () => void
    open.mockImplementation(async () => { await new Promise<void>(resolve => { ready = resolve }); return session })
    const starting = adapter.spawn(spec)
    const failed = expect(starting).rejects.toThrow()
    await vi.waitFor(() => expect(ready).toBeTypeOf('function'))
    const disposing = adapter.dispose(); ready(); await failed; await disposing
    expect(session.submit).not.toHaveBeenCalled(); expect(session.close).toHaveBeenCalledTimes(1)
    expect(changed).not.toHaveBeenCalled()
  })

  it('keeps product detection unavailable while formal capability qualification is incomplete', async () => {
    expect(await adapter.detect()).toMatchObject({ installed: false, activated: false })
    expect(open).not.toHaveBeenCalled(); expect(host).not.toHaveBeenCalled()
  })

  it('captures the original launch before waiting for the session to open', async () => {
    const original = structuredClone(spec)
    let ready!: () => void
    open.mockImplementation(async (_rpc, launch, check) => {
      await new Promise<void>(resolve => { ready = resolve }); await check()
      expect(launch).toMatchObject(original)
      return session
    })
    const starting = adapter.spawn(spec)
    await vi.waitFor(() => expect(ready).toBeTypeOf('function'))
    Object.assign(spec, { prompt: 'replacement', worker_id: 'w-' + randomUUID() })
    Object.assign(spec.workspace, { root: '/replacement', runtime_root: '/replacement' })
    ready(); const h = await starting
    expect(h.worker_id).toBe(original.worker_id); expect(session.submit).toHaveBeenLastCalledWith(original.prompt)
    expect((await meta(root, h)).workspace_root).toBe(original.workspace.root)
  })

  it('rechecks input cancellation after the original observation, before the submit', async () => {
    const h = await adapter.spawn(spec), abort = new AbortController()
    observation.turn = { id: turn, status: 'completed' }
    session.observe.mockImplementationOnce(async () => { abort.abort(); return structuredClone(observation) })
    await expect(adapter.sendInput(h, 'cancelled while observing', { delivery_id: randomUUID(), signal: abort.signal,
      onAccepted: accepted })).rejects.toMatchObject({ certainty: 'not_delivered' })
    expect(session.submit).toHaveBeenCalledTimes(1); expect(accepted).not.toHaveBeenCalled()
  })

  it('does not treat Core human-operation contention as an unknown turn or close the original domain', async () => {
    const h = await adapter.spawn(spec)
    session.observe.mockRejectedValueOnce(new RuntimeRpcError('CAPACITY_WAIT', 'human decision in progress'))
    await expect(adapter.state(h)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    expect(session.close).not.toHaveBeenCalled(); expect(changed).not.toHaveBeenCalled()
    expect(await adapter.state(h)).toBe('running')
  })

  it('keeps a later unknown input single-shot and waits for original retirement', async () => {
    const h = await adapter.spawn(spec)
    observation.turn = { id: turn, status: 'completed' }
    await adapter.state(h); changed.mockClear()
    session.submit.mockRejectedValueOnce(new RuntimeRpcError('OUTCOME_UNKNOWN', 'unknown input'))
    await expect(adapter.sendInput(h, 'one shot', { onAccepted: accepted })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(session.submit).toHaveBeenCalledTimes(2); expect(open).toHaveBeenCalledTimes(1)
    expect(session.close).toHaveBeenCalledTimes(1); expect(accepted).not.toHaveBeenCalled()
    expect(changed).toHaveBeenLastCalledWith(h, 'exited', { endReason: 'crashed' })
  })

  it('does not publish a late observation after disposal has finished', async () => {
    const h = await adapter.spawn(spec)
    let finish!: (value: ManagedCodexObservation) => void
    session.observe.mockImplementationOnce(() => new Promise<ManagedCodexObservation>(resolve => { finish = resolve }))
    const reading = adapter.state(h), failed = expect(reading).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    await adapter.dispose()
    finish({ turn: { id: turn, status: 'completed' }, approval: null, output: 'late output' })
    await failed
    expect(changed).not.toHaveBeenCalled()
    await expect(adapter.state(h)).rejects.toThrow()
  })

  it('does not reopen an already stopped incarnation or repeat its opening input', async () => {
    const h = await adapter.spawn(spec); await adapter.stop(h)
    await expect(adapter.spawn(spec)).rejects.toThrow()
    expect(open).toHaveBeenCalledTimes(1); expect(session.submit).toHaveBeenCalledTimes(1)
  })

  it('uses a new sequence for a new incarnation only after the original close proof', async () => {
    const original = await adapter.spawn(spec); await adapter.stop(original)
    const nextSession = { ...session, thread_id: randomUUID(), submit: vi.fn(async () => randomUUID()), close: vi.fn(async () => {}) }
    open.mockResolvedValueOnce(nextSession)
    const next = await adapter.spawn({ ...spec, incarnation_id: randomUUID(), prompt: 'new original task' })
    expect(next.seq).toBe(original.seq + 1); expect(next.session_ref).toBe(nextSession.thread_id)
    expect((await meta(root, original)).state).toBe('exited')
    expect((await meta(root, next)).state).toBe('running')
    expect(await adapter.state(original)).toBe('exited')
  })

  it('reports unknown if the accepted opening input cannot be recorded', async () => {
    vi.spyOn(metaStore, 'writeMetaAtomic').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
    await expect(adapter.spawn(spec)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(session.submit).toHaveBeenCalledTimes(1); expect(session.close).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(1); expect(changed).not.toHaveBeenCalled()
  })

  it('does not publish exit if the original close is proved but the local stopped record cannot be saved', async () => {
    const h = await adapter.spawn(spec)
    vi.spyOn(metaStore, 'writeMetaAtomic').mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
    await expect(adapter.stop(h)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(session.close).toHaveBeenCalledTimes(1)
    expect((await meta(root, h)).state).toBe('running'); expect(changed).not.toHaveBeenCalled()
  })

  it('keeps the selected managed route for this Agent run without re-reading deployment mode', async () => {
    const managed = { rpc: vi.fn(), verify }
    let selection: typeof managed | undefined = managed
    const select = vi.fn(() => selection)
    const current = new CodexWorkerAdapter({ dataDir: join(root, 'selected'), managedSession: select })
    instances.push(current)
    expect(current.capabilities()).toMatchObject({ revive: false, structuredTrace: false })
    expect(select).not.toHaveBeenCalled()
    await current.detect()
    selection = undefined
    await current.detect()
    expect(select).toHaveBeenCalledTimes(1); expect(host).not.toHaveBeenCalled()
  })

  it('restores ordinary CLI capabilities after selection confirms no managed route', async () => {
    const select = vi.fn(() => undefined)
    const current = new CodexWorkerAdapter({ dataDir: join(root, 'ordinary'), managedSession: select })
    instances.push(current)
    expect(current.capabilities()).toMatchObject({ revive: false, structuredTrace: false })
    expect(select).not.toHaveBeenCalled()
    await current.detect(); await current.detect()
    expect(current.capabilities()).toMatchObject({ revive: true, structuredTrace: true })
    expect(select).toHaveBeenCalledTimes(1); expect(open).not.toHaveBeenCalled()
  })
})
