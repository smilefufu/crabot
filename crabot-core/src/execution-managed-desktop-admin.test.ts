import { PassThrough } from 'node:stream'
import type { ManagedDesktopRequest, ManagedDesktopState } from 'crabot-shared'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionManagedDesktopAdmin } from './execution-managed-desktop-admin.js'

const session_id = 'a'.repeat(64)

function fixture() {
  let state: ManagedDesktopState = 'idle'
  const peer = { original: {}, assertCurrent: vi.fn() }
  const grant = { agent: {}, current: vi.fn() }
  const viewer = { output: new PassThrough(), credential: 'Abcd2345', send: vi.fn(async () => {}), close: vi.fn(async () => {}) }
  const broker = {
    get desktopState(): ManagedDesktopState { return state },
    prepareDesktop: vi.fn((_agent, _directory, current: () => void) => { current(); state = 'pending' }),
    stopDesktop: vi.fn(async () => { state = 'idle' }),
    connectDesktopViewer: vi.fn(async (current: () => void) => { current(); return viewer }),
  }
  const admin = new ExecutionManagedDesktopAdmin(broker, '/instance/data')
  const call = (input: ManagedDesktopRequest) => admin.call(input, peer, grant)
  return { admin, peer, grant, broker, viewer, call, ready: () => { state = 'ready' } }
}

describe('Core managed desktop for the original Admin session', () => {
  it('requires the original approval, Admin incarnation and viewer before screen bytes are returned', async () => {
    const f = fixture()
    await expect(f.call({ operation: 'open_view', session_id })).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(await f.call({ operation: 'prepare', session_id })).toEqual({ state: 'pending' })
    f.ready()
    await expect(f.call({ operation: 'open_view', session_id: 'b'.repeat(64) })).rejects.toHaveProperty('code', 'FORBIDDEN')
    await expect(f.admin.call({ operation: 'open_view', session_id }, { ...f.peer, original: {} }, f.grant))
      .rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.broker.connectDesktopViewer).not.toHaveBeenCalled()
    const original = await f.call({ operation: 'open_view', session_id })
    expect(original).toMatchObject({ credential: 'Abcd2345' })
    if (!('viewer_id' in original)) throw new Error('fixture did not return a viewer')

    f.viewer.output.write('pixels')
    const read = { operation: 'read_view', session_id, viewer_id: original.viewer_id } as const
    await expect(f.call({ ...read, session_id: 'b'.repeat(64) })).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(await f.call(read)).toEqual({ data_base64: Buffer.from('pixels').toString('base64'), eof: false })
    await f.call({ ...read, operation: 'write_view', data_base64: 'eA==' })
    expect(f.viewer.send).toHaveBeenCalledWith(Buffer.from('x'))
    await f.call({ ...read, operation: 'close_view' })
    await expect(f.call(read)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.broker.stopDesktop).not.toHaveBeenCalled()
    expect(f.viewer.close).toHaveBeenCalledOnce()
  })

  it('revokes an outstanding attachment when the original Admin exits', async () => {
    const f = fixture()
    await f.call({ operation: 'prepare', session_id })
    f.ready()
    let release!: () => void
    f.broker.connectDesktopViewer.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(f.viewer) }))
    const pending = f.call({ operation: 'open_view', session_id })
    const rejection = expect(pending).rejects.toHaveProperty('code', 'FORBIDDEN')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    f.admin.retireAdmin(f.peer.original)
    release()
    await rejection
    expect(f.viewer.close).toHaveBeenCalledOnce()
    expect(f.broker.stopDesktop).toHaveBeenCalledOnce()
  })
})
