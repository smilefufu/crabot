import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import { createWindowsBuiltinExecution, type WindowsBuiltinWorkReference, type WindowsBuiltinStopProof } from './windows-builtin-execution.js'

const root = 'C:\\Selected\\Core'
const amount = { memory_bytes: 1024 ** 3, pids: 128 }
const lsp = () => ({
  operation: 'open' as const, preparation_id: randomUUID(), server_name: 'lsp', command: 'node',
  args: [root + '\\crabot-mcp-tools\\dist\\lsp\\main.js'], env: {}
})
const empty = () => {}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
function work() {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  const state = {
    state: 'running', active_processes: 2, exit_code: null as number | null,
    process: { pid: 423, parent: 419, owner: 'synthetic-owner', executable: 'C:\\Selected\\wxc-exec.exe', started: '9101' }
  }
  return {
    state, pipes: { stdin, stdout, stderr, assertCurrent: vi.fn(async () => {}) }, observe: vi.fn(() => ({ ...state })),
    start: vi.fn(async function(this: ReturnType<typeof work>) { return this.pipes }), cancel: vi.fn(), close: vi.fn()
  }
}
function fixture() {
  const original = work()
  const bind = vi.fn(async (_ref: WindowsBuiltinWorkReference, _signal: AbortSignal, _verifyCurrent: () => void) => { })
  const settleOriginal = vi.fn(async (_ref: WindowsBuiltinWorkReference, _proof: WindowsBuiltinStopProof) => true)
  const reconcileOriginal = vi.fn(async () => false)
  const owner = {
    prepareStdio: vi.fn(async (_ref: WindowsBuiltinWorkReference, _signal: AbortSignal) => original),
    failedPreparation: vi.fn((_ref: WindowsBuiltinWorkReference, _error: unknown):
      { state: 'unknown'; work: ReturnType<typeof work> } | undefined => undefined)
  }
  const hooks = { bind, settleOriginal, reconcileOriginal }
  const api = createWindowsBuiltinExecution(root, amount, owner, hooks)
  return { original, hooks, owner, api }
}
function ended(w: ReturnType<typeof work>, code = 0) { w.state.state = 'stopped'; w.state.active_processes = 0; w.state.exit_code = code }
const shellSource = 'printf test'
const shellRequest = () => ({
  operation: 'prepare' as const, attempt_id: randomUUID(), stdin_bytes: Buffer.byteLength(shellSource),
  source_sha256: createHash('sha256').update(shellSource).digest('hex'),
  task_workspace: { layout: 'default_task' as const, worker_id: 'w-' + randomUUID(), device: '3', inode: '9' }
})

describe('Windows original builtin execution', () => {
  it('requires both outcomes and the fixed installation catalogue before admitting work', () => {
    const f = fixture()
    for (const k of ['bind', 'settleOriginal', 'reconcileOriginal'] as const) {
      const incomplete = { ...f.hooks, [k]: undefined }; expect(() => createWindowsBuiltinExecution(root, amount, f.owner, incomplete as never)).toThrow()
    }
    expect(f.owner.prepareStdio).not.toHaveBeenCalled()
  })
  it('accepts only the original bundled LSP path, command and environment', () => {
    const { api, hooks } = fixture()
    for (const req of [
      { ...lsp(), server_name: 'git', args: [root + '\\crabot-mcp-tools\\dist\\git\\main.js'] },
      { ...lsp(), command: 'C:\\Windows\\node.exe' }, { ...lsp(), env: { PATH: 'x' } }, { ...lsp(), server_name: 'scrapling' },
      { ...lsp(), args: ['C:\\Other\\crabot-mcp-tools\\dist\\lsp\\main.js'] }, { ...lsp(), args: [...lsp().args, 'extra'] }])
      expect(() => api.beginMcp(req, new AbortController().signal, undefined, empty)).toThrow()
    expect(() => api.beginMcp(lsp(), new AbortController().signal, {} as never, empty)).toThrow()
    expect(hooks.bind).not.toHaveBeenCalled()
  })
  it('requires the original Agent verifier and supplies the same fresh check for the final native grant', async () => {
    const f = fixture(), signal = new AbortController().signal
    expect(() => f.api.beginMcp(lsp(), signal)).toThrow()
    expect(f.hooks.bind).not.toHaveBeenCalled()
    let current = true, dispatched = false
    const verify = () => { if (!current) throw Error('original Agent changed') }
    f.original.start.mockImplementation(async () => {
      current = false
      f.hooks.bind.mock.calls[0][2]()
      dispatched = true
      return f.original.pipes
    })
    const attempt = f.api.beginMcp(lsp(), signal, undefined, verify)
    await expect(attempt.channel).rejects.toThrow('original Agent changed')
    expect(dispatched).toBe(false)
  })
  it('registers unique frozen Core object identities then opens the original owner; retained service calls use real capacity', async () => {
    const f = fixture(), other = work()
    f.owner.prepareStdio.mockResolvedValueOnce(f.original).mockResolvedValueOnce(other)
    const a = f.api.beginMcp(lsp(), new AbortController().signal, undefined, empty), b = f.api.beginMcp(lsp(), new AbortController().signal, undefined, empty)
    expect(await a.channel).toBe(f.original.pipes); expect(await b.channel).toBe(other.pipes)
    expect(a.call_concurrency).toBe(2)
    const first = f.hooks.bind.mock.calls[0][0], second = f.hooks.bind.mock.calls[1][0]
    expect(first.kind).toBe('lsp')
    expect(first).not.toBe(second); expect(Object.isFrozen(first)).toBe(true)
    expect(f.owner.prepareStdio.mock.calls[0][0]).toBe(first); expect(f.owner.prepareStdio.mock.calls[1][0]).toBe(second)
    const low = createWindowsBuiltinExecution(root, { memory_bytes: 512 * 1024 ** 2, pids: 32 }, f.owner, f.hooks)
    const third = low.beginMcp(lsp(), new AbortController().signal, undefined, empty); expect(third.call_concurrency).toBe(1); await third.channel
    a.revokeInput(); expect(f.original.pipes.stdin.destroyed).toBe(true); expect(f.original.cancel).not.toHaveBeenCalled()
    expect(other.pipes.stdin.destroyed).toBe(false)
  })
  it('unconfirmed descendants and failed settlement retain the old work, concurrent successful reads only settle once', async () => {
    const f = fixture(), p = f.api.beginMcp(lsp(), new AbortController().signal, undefined, empty); await p.channel
    const ref = f.owner.prepareStdio.mock.calls[0][0]
    f.original.state.exit_code = 0
    expect(await p.observeStopped()).toBe(false); expect(f.hooks.settleOriginal).not.toHaveBeenCalled()
    ended(f.original); f.hooks.settleOriginal.mockResolvedValueOnce(false)
    expect(await p.observeStopped()).toBe(false); expect(f.original.close).toHaveBeenCalledTimes(1)
    expect(await Promise.all([p.observeStopped(), p.observeStopped()])).toEqual([true, true])
    expect(f.hooks.settleOriginal).toHaveBeenCalledTimes(2); expect(f.hooks.settleOriginal.mock.calls[0][0]).toBe(ref)
    expect(f.hooks.settleOriginal.mock.calls[1][1]).toMatchObject({ state: 'stopped', active_processes: 0, exit_code: 0, process: { pid: 423 } })
    expect(f.original.close).toHaveBeenCalledTimes(1)
  })
  it('retains a stopped job when it only has an exited launcher or no verified MXC exit', async () => {
    const f = fixture(), p = f.api.beginMcp(lsp(), new AbortController().signal, undefined, empty)
    await p.channel
    ended(f.original)
    for (const [process, exit_code] of [[null, 0], [{ ...f.original.state.process, executable: 'C:\\Core\\bin\\crabot.exe' }, 0],
    [f.original.state.process, null]] as const) {
      f.original.observe.mockReturnValueOnce({ ...f.original.state, process, exit_code } as ReturnType<typeof f.original.observe>)
      expect(await p.observeStopped()).toBe(false)
    }
    expect(f.hooks.settleOriginal).not.toHaveBeenCalled(); expect(f.original.close).not.toHaveBeenCalled()
    expect(await p.observeStopped()).toBe(true); expect(f.original.close).toHaveBeenCalledTimes(1)
  })
  it('holds the charge through physical close and retries settlement with the same original proof', async () => {
    const f = fixture(), instance = { instance_id: 'test', runtime_id: 'current-core' }
    const ledger = new ExecutionResourceLedger(amount, new Map([[instance.instance_id, amount]]))
    f.hooks.bind.mockImplementation(async ref => {
      const held = ledger.reserve(instance, ref.execution_id, amount)
      if (held.status !== 'reserved') throw Error('original budget unavailable')
      ledger.commit(held.commitment)
    })
    const p = f.api.beginMcp(lsp(), new AbortController().signal, undefined, empty)
    await p.channel
    const ref = f.hooks.bind.mock.calls[0][0], events: string[] = []
    ended(f.original, 17)
    let nativeClosed = false
    f.original.observe.mockImplementation(() => {
      if (nativeClosed) throw Error('original Job handle already closed')
      return { ...f.original.state }
    })
    f.original.close.mockImplementationOnce(() => { events.push('close failed'); throw Error('original pins still held') })
      .mockImplementation(() => { events.push('closed'); nativeClosed = true })
    f.hooks.settleOriginal.mockImplementationOnce(async () => { events.push('settlement unconfirmed'); return false })
      .mockImplementation(async ref => {
        const held = ledger.snapshot().commitments[0]
        events.push('settled')
        return held?.execution_id === ref.execution_id && ledger.release(held, 'stopped')
      })

    expect(await p.observeStopped()).toBe(false)
    expect(events).toEqual(['close failed'])
    expect(ledger.reserve(instance, 'sibling', amount).status).toBe('capacity_wait')
    expect(await p.observeStopped()).toBe(false)
    expect(events).toEqual(['close failed', 'closed', 'settlement unconfirmed'])
    expect(ledger.reserve(instance, 'sibling', amount).status).toBe('capacity_wait')
    const [firstRef, proof] = f.hooks.settleOriginal.mock.calls[0]
    expect(firstRef).toBe(ref)
    expect(proof).toMatchObject({ state: 'stopped', active_processes: 0, exit_code: 17, process: { pid: 423 } })
    expect(Object.isFrozen(proof)).toBe(true)
    await p.stop()
    expect(await p.observeStopped()).toBe(true)
    const [nextRef, nextProof] = f.hooks.settleOriginal.mock.calls[1]
    expect(nextRef).toBe(ref); expect(nextProof).toBe(proof)
    expect(events).toEqual(['close failed', 'closed', 'settlement unconfirmed', 'settled'])
    expect(f.original.cancel).not.toHaveBeenCalled()
    expect(ledger.used()).toEqual({ memory_bytes: 0, pids: 0 })
    expect(ledger.reserve(instance, 'sibling', amount).status).toBe('reserved')
  })
  it('a cancellation during identity binding creates no process and still needs the original accounting response', async () => {
    const f = fixture(), gate = deferred<void>(), bound = deferred<void>()
    f.hooks.bind.mockImplementation(async () => { bound.resolve(); await gate.promise })
    const p = f.api.beginMcp(lsp(), new AbortController().signal, undefined, empty); await bound.promise
    p.revokeInput(); gate.resolve()
    await expect(p.channel).rejects.toThrow(); expect(f.owner.prepareStdio).not.toHaveBeenCalled()
    f.hooks.settleOriginal.mockResolvedValueOnce(false)
    expect(await p.observeStopped()).toBe(false); expect(await p.observeStopped()).toBe(true)
    expect(f.hooks.settleOriginal.mock.calls[0][1]).toEqual({ state: 'not_created' })
  })
  it('does not treat unknown native creation without an original handle as confirmed absence', async () => {
    const f = fixture(); f.owner.prepareStdio.mockRejectedValue(Object.assign(Error('contact lost'), { code: 'OUTCOME_UNKNOWN' }))
    const p = f.api.beginMcp(lsp(), new AbortController().signal, undefined, empty); await expect(p.channel).rejects.toThrow()
    expect(await p.observeStopped()).toBe(false); expect(f.hooks.settleOriginal).not.toHaveBeenCalled()
  })
  it('uses the fixed owner’s pre-creation proof only for the original reference and still needs confirmed settlement', async () => {
    const { createWindowsMxcExecutionOwner } = createRequire(import.meta.url)('../../scripts/lib/windows-execution-owner.cjs')
    const f = fixture(), failure = Object.assign(new Error('original installation unavailable'), { work: f.original })
    const native = { isWindowsExecutionStandardUser: () => true, createWindowsExecutionScope: () => ({}),
      reserveWindowsExecutionWork: vi.fn(), closeWindowsExecutionScope: vi.fn() }
    const owner = createWindowsMxcExecutionOwner({ ...amount, cpu_rate: 1250 }, async () => { throw failure }, { native })
    const api = createWindowsBuiltinExecution(root, amount, owner, f.hooks)
    const attempt = api.beginMcp(lsp(), new AbortController().signal, undefined, empty)
    await expect(attempt.channel).rejects.toBe(failure)
    const ref = f.hooks.bind.mock.calls[0][0]
    f.hooks.settleOriginal.mockResolvedValueOnce(false)
    expect(await attempt.observeStopped()).toBe(false)
    expect(f.hooks.settleOriginal.mock.calls[0]).toEqual([ref, { state: 'not_created' }])
    expect(f.hooks.settleOriginal.mock.calls[0][0]).toBe(ref)
    expect(await attempt.observeStopped()).toBe(true)
    expect(owner.failedPreparation({ ...ref }, failure)).toBeUndefined()
    expect(owner.failedPreparation(ref, new Error(failure.message))).toBeUndefined()
    expect(native.reserveWindowsExecutionWork).not.toHaveBeenCalled()
    expect(f.original.observe).not.toHaveBeenCalled()
    owner.close()
  })
  it('keeps an unconfirmed reservation when an unrecognised error claims capacity or an exited work', async () => {
    const f = fixture()
    ended(f.original)
    for (const fields of [{ code: 'CAPACITY_WAIT' }, { work: f.original }]) {
      const fault = Object.assign(new Error('unverified native response'), fields)
      f.owner.prepareStdio.mockRejectedValueOnce(fault)
      const p = f.api.beginMcp(lsp(), new AbortController().signal, undefined, empty)
      await expect(p.channel).rejects.toBe(fault)
      expect(await p.observeStopped()).toBe(false)
    }
    expect(f.hooks.settleOriginal).not.toHaveBeenCalled()
    expect(f.original.close).not.toHaveBeenCalled()
  })
  it('cancels only the original returned with an uncertain launch, retains a live descendant', async () => {
    const f = fixture(), failure = Object.assign(Error('uncertain'), { code: 'OUTCOME_UNKNOWN', work: f.original })
    f.owner.prepareStdio.mockRejectedValue(failure)
    f.owner.failedPreparation.mockImplementation((ref, error) => ref === f.hooks.bind.mock.calls[0][0] && error === failure
      ? { state: 'unknown', work: f.original } : undefined)
    const p = f.api.beginMcp(lsp(), new AbortController().signal, undefined, empty); await expect(p.channel).rejects.toThrow()
    expect(await p.observeStopped()).toBe(false)
    f.original.cancel.mockImplementation(() => ended(f.original, 1))
    await p.stop(); await p.stop(); expect(f.original.cancel).toHaveBeenCalledTimes(1)
    expect(await p.observeStopped()).toBe(true); expect(f.hooks.settleOriginal).toHaveBeenCalledTimes(1)
  })
  it('carries the frozen task binding, writes the approved Bash source exactly once and closes only its original input', async () => {
    const f = fixture(), req = shellRequest(), execution = 'builtin-shell-' + req.attempt_id
    const ch = await f.api.shell.open(req, execution, empty, empty, new AbortController().signal)
    const ref = f.hooks.bind.mock.calls[0][0]
    expect(ref.kind).toBe('bash'); if (ref.kind !== 'bash') throw Error()
    expect(ref.task_workspace).toEqual(req.task_workspace); expect(ref.task_workspace).not.toBe(req.task_workspace)
    expect(Object.isFrozen(ref.task_workspace)).toBe(true); expect(ref.source_sha256).toBe(req.source_sha256)
    const captured: Buffer[] = []; f.original.pipes.stdin.on('data', b => captured.push(b))
    const finish = once(f.original.pipes.stdin, 'finish')
    await new Promise<void>((resolve, reject) => ch.stdin.write(Buffer.from(shellSource), e => e ? reject(e) : resolve())); await finish
    expect(Buffer.concat(captured).toString()).toBe(shellSource)
    await expect(new Promise<void>((resolve, reject) => ch.stdin.write(Buffer.from(shellSource), e => e ? reject(e) : resolve()))).rejects.toThrow()
    f.original.pipes.stdout.end('OK'); f.original.pipes.stderr.end(); ended(f.original, 17)
    const output: Buffer[] = []; for await (const b of ch.stdout) output.push(b); expect(Buffer.concat(output).toString()).toBe('OK')
    expect(ch.exitCode).toBe(17); await ch.close()
    expect(f.hooks.settleOriginal).toHaveBeenCalledTimes(1)
  })
  it('rejects changed Bash bytes and does not use the host shell or a replacement identity', async () => {
    const f = fixture(), req = shellRequest()
    await expect(f.api.shell.open(req, 'builtin-shell-' + randomUUID(), empty, empty, new AbortController().signal)).rejects.toThrow()
    const ch = await f.api.shell.open(req, 'builtin-shell-' + req.attempt_id, empty, empty, new AbortController().signal)
    await expect(new Promise<void>((resolve, reject) => ch.stdin.write(Buffer.from('printf nope'), e => e ? reject(e) : resolve()))).rejects.toThrow()
    expect(f.original.pipes.stdin.readableLength).toBe(0)
    const domain = { domain_id: ch.domainId!, execution_id: 'builtin-shell-' + randomUUID() }
    expect(await f.api.shell.confirmStopped(domain, empty)).toBe(false); expect(f.hooks.reconcileOriginal).not.toHaveBeenCalled()
    expect(await f.api.shell.confirmStopped({ ...domain, domain_id: randomUUID() }, empty)).toBe(false); expect(f.hooks.reconcileOriginal).toHaveBeenCalledTimes(1)
  })
})
