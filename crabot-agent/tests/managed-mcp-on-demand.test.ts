import { PassThrough } from 'node:stream'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { describe, expect, it, vi } from 'vitest'
import { ManagedMcpOnDemand } from '../src/agent/managed-mcp-on-demand.js'
import { ManagedMcpCallError } from '../src/agent/managed-mcp-calls.js'
import { ManagedMcpTransport } from '../src/agent/managed-mcp-transport.js'

function managedConnection(close = vi.fn(async (): Promise<void> => {})) {
  const transport = new ManagedMcpTransport({
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    assertCurrent: async () => {}, close,
  }, { max_message_bytes: 100, max_pending_write_bytes: 100, call_concurrency: 2 })
  const client = { transport, onclose: undefined as (() => void) | undefined }
  transport.onclose = () => client.onclose?.()
  return { client: client as unknown as Client, transport, close }
}

const catalogue = [{ name: 'git_log', inputSchema: { type: 'object' } }]
const signal = () => new AbortController().signal

describe('on-demand managed MCP lifecycle', () => {
  it('starts fresh only after the original idle Git transport has confirmed cleanup', async () => {
    vi.useFakeTimers()
    let confirmStop!: () => void
    const first = managedConnection(vi.fn(() => new Promise<void>(resolve => { confirmStop = resolve })))
    const second = managedConnection()
    const open = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const service = new ManagedMcpOnDemand('git', catalogue, open)
    try {
      await service.use(signal(), async connection => expect(connection).toBe(first))
      await vi.advanceTimersByTimeAsync(29_999)
      expect(first.close).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(first.close).toHaveBeenCalledOnce()
      expect(service.status.status).toBe('disconnected')
      const waiting = service.use(signal(), async connection => connection)
      await vi.advanceTimersByTimeAsync(0)
      expect(open).toHaveBeenCalledOnce()
      confirmStop()
      await expect(waiting).resolves.toBe(second)
      expect(open).toHaveBeenCalledTimes(2)
    } finally {
      confirmStop?.()
      await service.close()
      vi.useRealTimers()
    }
  })

  it('preserves unknown cleanup and refuses replacement even after SDK connection closure', async () => {
    vi.useFakeTimers()
    const first = managedConnection(vi.fn(async () => { throw new Error('Original stop unconfirmed') }))
    const open = vi.fn(async (_signal: AbortSignal, _toolsChanged: () => void, requireIdle?: true) => {
      if (requireIdle) throw new ManagedMcpCallError('capacity_wait')
      return first
    })
    const service = new ManagedMcpOnDemand('git', catalogue, open)
    try {
      await service.use(signal(), async () => {})
      await vi.advanceTimersByTimeAsync(30_000)
      expect(first.close).toHaveBeenCalledOnce()
      expect(service.status).toMatchObject({ status: 'error', last_error: expect.stringContaining('MCP_CLEANUP_OUTCOME_UNKNOWN') })
      expect(service.client).toBeUndefined()
      await expect(service.use(signal(), async () => {})).rejects.toMatchObject({ code: 'cleanup_unknown' })
      await expect(service.restart(signal())).rejects.toMatchObject({ code: 'capacity_wait' })
      await expect(service.use(signal(), async () => {})).rejects.toMatchObject({ code: 'cleanup_unknown' })
      expect(open).toHaveBeenCalledTimes(2)
      expect(open.mock.calls[1][2]).toBe(true)
    } finally {
      await service.close().catch(() => {})
      vi.useRealTimers()
    }
  })

  it('keeps ordinary calls blocked after failed retirement while permitting an explicit original-stop check', async () => {
    const first = managedConnection(vi.fn(async () => { throw new Error('Root disconnected during cleanup') }))
    const second = managedConnection()
    let confirmed = false
    const open = vi.fn(async (_signal: AbortSignal, _changed: () => void, requireIdle?: true) => {
      if (open.mock.calls.length === 1) return first
      expect(requireIdle).toBe(true)
      if (!confirmed) throw new ManagedMcpCallError('capacity_wait')
      return second
    })
    const service = new ManagedMcpOnDemand('git', catalogue, open)
    try {
      await service.use(signal(), async () => {})
      await expect(service.close()).rejects.toMatchObject({ code: 'cleanup_unknown' })
      await expect(service.use(signal(), async () => {})).rejects.toMatchObject({ code: 'cleanup_unknown' })
      await expect(service.restart(signal())).rejects.toMatchObject({ code: 'capacity_wait' })
      await expect(service.use(signal(), async () => {})).rejects.toMatchObject({ code: 'cleanup_unknown' })
      confirmed = true
      await service.restart(signal())
      await expect(service.use(signal(), async connection => connection)).resolves.toBe(second)
      expect(first.close).toHaveBeenCalledOnce()
    } finally { await service.close().catch(() => {}) }
  })

  it('cancels one waiter without stopping the shared first connection', async () => {
    let finish!: (connection: ReturnType<typeof managedConnection>) => void
    const opened = managedConnection()
    const open = vi.fn(() => new Promise<ReturnType<typeof managedConnection>>(resolve => { finish = resolve }))
    const service = new ManagedMcpOnDemand('lsp', catalogue, open)
    const first = new AbortController()
    const unwanted = vi.fn(async () => {})
    try {
      const cancelled = service.use(first.signal, unwanted)
      const other = service.use(signal(), async connection => connection)
      first.abort()
      await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' })
      expect(open.mock.calls).toHaveLength(1)
      finish(opened)
      await expect(other).resolves.toBe(opened)
      expect(unwanted).not.toHaveBeenCalled()
      expect(opened.close).not.toHaveBeenCalled()
    } finally {
      finish?.(opened)
      await service.close()
    }
    expect(opened.close).toHaveBeenCalledOnce()
  })

  it.each(['lsp', 'scrapling'])('keeps state for used %s when idle', async name => {
    vi.useFakeTimers()
    const connection = managedConnection()
    const service = new ManagedMcpOnDemand(name, catalogue, async () => connection)
    try {
      await service.use(signal(), async () => {})
      await vi.advanceTimersByTimeAsync(90_000)
      expect(service.status.status).toBe('connected')
      expect(connection.close).not.toHaveBeenCalled()
    } finally {
      await service.close()
      vi.useRealTimers()
    }
  })
})
