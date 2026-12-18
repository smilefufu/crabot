import { describe, expect, it, vi } from 'vitest'
import { ExecutionAgentMcpRegistry } from './execution-agent-mcp-registry.js'
import type { ExecutionAgentMcpDomain } from './execution-agent-mcp-types.js'

const domain = () => ({ revokeInput: vi.fn(), assertCurrent: vi.fn(async () => {}), stop: vi.fn(async () => {}), observeStopped: vi.fn(async () => false) })

describe('Core ownership of Agent-exclusive local MCP domains', () => {
  it('withdraws input synchronously, waits for confirmed Agent exit before automatic stop, and keeps unknown old services isolated', async () => {
    const registry = new ExecutionAgentMcpRegistry(4), owner = {}, next = {}, a = domain(), b = domain()
    const old = registry.register(owner, 'default/browser', a, () => {})
    registry.register(owner, 'default/scraper', b, () => {})
    await old.assertCurrent();expect(a.assertCurrent).toHaveBeenCalledOnce()
    registry.revokeOwner(owner)
    expect(a.revokeInput).toHaveBeenCalledOnce();expect(b.revokeInput).toHaveBeenCalledOnce()
    expect(a.stop).not.toHaveBeenCalled();expect(b.stop).not.toHaveBeenCalled()
    await expect(old.assertCurrent()).rejects.toThrow('Original Agent MCP')
    registry.retireOwner(owner);await registry.drain()
    expect(a.stop).toHaveBeenCalledOnce();expect(b.stop).toHaveBeenCalledOnce();expect(registry.size).toBe(2)
    expect(() => registry.register(next, 'default/browser', domain(), () => {})).toThrow()
    const independent = registry.register(next, 'default/files', domain(), () => {})
    await expect(independent.assertCurrent()).resolves.toBeUndefined()
    expect(() => registry.register(owner, 'late', domain(), () => {})).toThrow()
    registry.retireOwner(owner);await registry.drain();expect(a.stop).toHaveBeenCalledOnce()
  })

  it('requires read-only actual stop proof after a sent stop; late observations never stop a replacement', async () => {
    const registry = new ExecutionAgentMcpRegistry(2), owner = {}, original = domain()
    original.stop.mockRejectedValueOnce(new Error('private api token'))
    const handle = registry.register(owner, 'service', original, () => {})
    await expect(handle.close()).rejects.toThrow('cleanup remains unconfirmed')
    await expect(handle.close()).rejects.not.toThrow('private api token')
    expect(() => registry.register(owner, 'service', domain(), () => {})).toThrow('cleanup remains unconfirmed')
    await registry.reconcile('service');expect(original.stop).toHaveBeenCalledOnce();expect(registry.size).toBe(1)
    original.observeStopped.mockResolvedValue(true);await registry.reconcile('service')
    expect(registry.size).toBe(0)
    const replacement = domain();registry.register(owner, 'service', replacement, () => {})
    await handle.close();expect(original.stop).toHaveBeenCalledOnce();expect(replacement.stop).not.toHaveBeenCalled()
    await expect(handle.assertCurrent()).rejects.toThrow()
  })

  it('preserves same-Agent candidate coexistence and bounds both active and unknown registrations', async () => {
    const registry = new ExecutionAgentMcpRegistry(2), owner = {}, first = domain(), second = domain()
    registry.register(owner, 'service', first, () => {})
    const candidate = registry.register(owner, 'service', second, () => {})
    expect(() => registry.register(owner, 'service', domain(), () => {})).toThrow()
    second.observeStopped.mockResolvedValue(true);await candidate.close()
    expect(registry.size).toBe(1)
    const next = registry.register(owner, 'service', domain(), () => {})
    await next.assertCurrent();expect(first.revokeInput).not.toHaveBeenCalled();expect(first.stop).not.toHaveBeenCalled()
  })

  it.each([1, 'true', {}, null])('does not interpret a truthy or missing proof %j as stopped', async proof => {
    const registry = new ExecutionAgentMcpRegistry(1), original = domain()
    original.observeStopped.mockResolvedValue(proof as never)
    const handle = registry.register({}, 'service', original, () => {})
    await expect(handle.close()).rejects.toThrow();expect(registry.size).toBe(1)
  })

  it('rejects stale permission after an asynchronous proof without stopping an unconfirmed Agent', async () => {
    const registry = new ExecutionAgentMcpRegistry(1), owner = {}, original = domain();let finish!: () => void
    original.assertCurrent.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const handle = registry.register(owner, 'service', original, () => {}), proof = handle.assertCurrent()
    registry.revokeOwner(owner);finish()
    await expect(proof).rejects.toThrow();expect(original.stop).not.toHaveBeenCalled()
  })

  it('rechecks capacity and owner after a synchronous callback, and rejects async verification', () => {
    const registry = new ExecutionAgentMcpRegistry(1), owner = {}
    expect(() => registry.register(owner, 'outer', domain(), () => { registry.register({}, 'inner', domain(), () => {}) })).toThrow()
    expect(registry.size).toBe(1)
    const empty = new ExecutionAgentMcpRegistry(1)
    expect(() => empty.register(owner, 'service', domain(), (() => Promise.reject(new Error('private proof'))) as any)).toThrow()
    expect(empty.size).toBe(0)
    expect(() => empty.register(owner, 'service', domain(), () => { empty.revokeOwner(owner) })).toThrow()
  })

  it('retains unknown stop records while background cleanup does not hold the next Agent lifecycle', async () => {
    const registry = new ExecutionAgentMcpRegistry(2), original = domain();let finish!: () => void
    original.stop.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const owner = {};registry.register(owner, 'service', original, () => {})
    registry.retireOwner(owner);await Promise.resolve()
    expect(original.stop).toHaveBeenCalledOnce()
    const independent = registry.register({}, 'independent', domain(), () => {})
    await independent.assertCurrent();expect(registry.size).toBe(2)
    finish();await registry.drain();expect(registry.size).toBe(2)
  })

  it('rejects malformed capacity, key or domain without invoking external stop', () => {
    for (const size of [0, Infinity, 257]) expect(() => new ExecutionAgentMcpRegistry(size)).toThrow()
    const registry = new ExecutionAgentMcpRegistry(1), original = domain()
    expect(() => registry.register({}, 'bad\nkey', original, () => {})).toThrow()
    expect(() => registry.register({}, 'service', {} as ExecutionAgentMcpDomain, () => {})).toThrow()
    expect(original.stop).not.toHaveBeenCalled();expect(registry.size).toBe(0)
  })
})
