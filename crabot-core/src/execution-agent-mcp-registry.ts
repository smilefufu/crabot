import { randomUUID } from 'node:crypto'
import type { ExecutionAgentMcpDomain, ExecutionAgentMcpHandle } from './execution-agent-mcp-types.js'

interface Record {
  id: string
  key: string
  owner: object
  domain: ExecutionAgentMcpDomain
  current: () => void
  revoked: boolean
  closed: boolean
  closing?: Promise<void>
}
const unavailable = () => new Error('Original Agent MCP domain is unavailable or cleanup remains unconfirmed')

/** Local exclusive domains only. Owner capabilities are MM's original child state, not request fields. */
export class ExecutionAgentMcpRegistry {
  private readonly records = new Map<string, Record>()
  private readonly revoked = new WeakSet<object>()
  private readonly tasks = new Set<Promise<void>>()

  constructor(private readonly maximum: number) {
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 256) throw new Error('Finite Agent MCP domain capacity required')
  }

  get size(): number { return this.records.size }

  register(owner: object, key: string, domain: ExecutionAgentMcpDomain, current: () => void): ExecutionAgentMcpHandle {
    if (!owner || typeof owner !== 'object' || Array.isArray(owner) || typeof key !== 'string' || !key.length || key.length > 256
      || key.trim() !== key || /[\u0000-\u001f\u007f]/u.test(key)
      || !domain || !['revokeInput', 'assertCurrent', 'stop', 'observeStopped'].every(name => typeof domain[name as keyof ExecutionAgentMcpDomain] === 'function')
      || typeof current !== 'function') throw unavailable()
    this.verifyCurrent(current)
    if (this.revoked.has(owner) || this.records.size >= this.maximum
      || [...this.records.values()].some(row => row.key === key && (row.owner !== owner || row.revoked))) throw unavailable()
    const id = randomUUID()
    if (this.records.has(id)) throw unavailable()
    const record: Record = { id, owner, key, domain, current, revoked: false, closed: false }
    this.records.set(id, record)
    return { handle_id: id, assertCurrent: async () => {
      try { this.current(record);await record.domain.assertCurrent();this.current(record) } catch { throw unavailable() }
    }, close: () => this.stop(record) }
  }

  /** Synchronous permission withdrawal; it neither claims Agent exit nor stops its shared service. */
  revokeOwner(owner: object): void {
    this.revoked.add(owner)
    for (const record of this.records.values()) if (record.owner === owner) this.revoke(record)
  }

  /** MM calls only after its original Agent process tree is confirmed gone. Never wait on this for Agent restart. */
  retireOwner(owner: object): void {
    this.revokeOwner(owner)
    for (const record of this.records.values()) if (record.owner === owner) void this.stop(record).catch(() => {})
  }

  /** A later same-service preparation may observe the old attempt, never replay its stop. */
  async reconcile(key: string, currentOwner?: object): Promise<void> {
    const original = [...this.records.values()].filter(record => record.key === key && (record.owner !== currentOwner || record.revoked))
    await Promise.all(original.map(record => this.observe(record)))
  }

  /** Drain already bounded stop attempts, retaining unknown records. This is not an exit receipt. */
  async drain(): Promise<void> { await Promise.allSettled([...this.tasks]) }

  private current(record: Record): void {
    if (record.revoked || record.closed || this.revoked.has(record.owner) || this.records.get(record.id) !== record) throw unavailable()
    this.verifyCurrent(record.current)
    if (record.revoked || record.closed || this.revoked.has(record.owner) || this.records.get(record.id) !== record) throw unavailable()
  }

  private verifyCurrent(current: () => void): void {
    try {
      const result: unknown = current()
      if (result !== undefined) {
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') void Promise.resolve(result).catch(() => {})
        throw unavailable()
      }
    } catch { throw unavailable() }
  }

  private revoke(record: Record): void {
    if (record.revoked) return
    record.revoked = true
    try { record.domain.revokeInput() } catch { /* Input capability is withdrawn even when its original transport fails. */ }
  }

  private stop(record: Record): Promise<void> {
    if (record.closed) return Promise.resolve()
    if (record.closing) return record.closing
    this.revoke(record)
    const task = Promise.resolve().then(async () => {
      // Exactly one original stop attempt. A resolved command still needs a real observation.
      try { await record.domain.stop() } catch { /* Unknown dispatch is retained; continue read-only observation. */ }
      if (!await this.observe(record)) throw unavailable()
    })
    record.closing = task;this.tasks.add(task)
    void task.finally(() => this.tasks.delete(task)).catch(() => {})
    return task
  }

  private async observe(record: Record): Promise<boolean> {
    if (record.closed) return true
    let stopped = false
    try { stopped = await record.domain.observeStopped() === true } catch { /* Unknown is not stopped. */ }
    if (stopped && this.records.get(record.id) === record) {
      this.revoke(record);record.closed = true;this.records.delete(record.id)
    }
    return record.closed
  }
}
