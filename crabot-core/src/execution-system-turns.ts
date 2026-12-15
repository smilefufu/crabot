import { isSystemExecutionTurnParams, type SystemExecutionTurnParams, type SystemExecutionTurnResult } from 'crabot-shared/dist/system-execution-turn.js'
import { ExecutionControlError } from './execution-control-error.js'
import type { LinuxExecutionWorkPool } from './execution-linux-work-pool.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'

const maxAccounts = 200
const grantMs = 5000
// Outlast the largest permitted client backoff without pinning an abandoned queue head.
const waitingMs = 35_000
interface Ticket {
  runtime: string
  id: string
  expires: number
}
interface Entry extends Ticket {
  grant: 'shared' | 'owned' | null
  eligible: boolean
}

/** Process-local ordering only. The caller authenticates the original Core on every request and reply. */
export class SystemExecutionTurns {
  private readonly queue = new Map<string, Entry>()
  private readonly previous = new Map<string, Ticket>()

  constructor(private readonly pool: Pick<LinuxExecutionWorkPool, 'turnCapacity'>,
    private readonly now: () => number = () => performance.now()) {}

  turn(owner: ExecutionResourceOwner, params: SystemExecutionTurnParams): SystemExecutionTurnResult {
    if (!isSystemExecutionTurnParams(params)) throw new ExecutionControlError('INVALID_REQUEST')
    const { instance_id: instance, runtime_id: runtime } = owner
    if (![instance, runtime].every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))) throw new ExecutionControlError('UNAUTHORIZED')
    const start = this.now(), id = params.turn_id
    this.expire(start)
    for (const entries of [this.queue, this.previous]) {
      for (const [account, ticket] of entries) {
        if (ticket.id === id && (account !== instance || ticket.runtime !== runtime)) {
          throw new ExecutionControlError(account === instance ? 'STALE_INSTANCE' : 'UNAUTHORIZED')
        }
      }
    }
    let entry = this.queue.get(instance)
    if (params.action === 'finish') {
      if (entry?.id === id) this.retire(instance, entry, start)
      return { state: 'finished', turn_id: id }
    }
    if (this.previous.get(instance)?.id === id) throw new ExecutionControlError('STALE_INSTANCE')
    if (entry?.runtime === runtime && entry.id !== id) throw new ExecutionControlError('CAPACITY_WAIT')
    const capacity = this.pool.turnCapacity(owner), now = this.now()
    this.expire(now)
    entry = this.queue.get(instance)
    if (this.previous.get(instance)?.id === id) throw new ExecutionControlError('STALE_INSTANCE')
    if (entry && entry.runtime !== runtime) {
      this.retire(instance, entry, now)
      entry = undefined
    }
    if (!entry) {
      if (this.queue.size >= maxAccounts) throw new ExecutionControlError('CAPACITY_WAIT')
      entry = { runtime, id, eligible: false, grant: null, expires: now + waitingMs }
      this.queue.set(instance, entry)
    }
    entry.eligible = capacity.canStart && !capacity.reusable
    // Grants already returned keep their debit until finish or expiry, even if capacity then falls.
    let ahead = 0, issued = 0, issuedAhead = 0, reached = false
    for (const other of this.queue.values()) {
      if (other === entry) reached = true
      if (other.grant === 'shared') {
        issued++
        if (!reached) issuedAhead++
      } else if (!reached && !other.grant && other.eligible) ahead++
    }
    if (!entry.grant) {
      entry.expires = now + waitingMs
      if (Math.floor(start + grantMs - now) > 0) {
        if (capacity.reusable) entry.grant = 'owned'
        else if (entry.eligible && issued + ahead < capacity.available) entry.grant = 'shared'
        if (entry.grant) entry.expires = start + grantMs
      }
    }
    const remaining = Math.floor(entry.expires - now)
    if (remaining > 0 && entry.grant && (capacity.reusable
      || entry.grant === 'shared' && capacity.canStart && issuedAhead < capacity.available)) {
      return { state: 'ready', turn_id: id, valid_for_ms: remaining }
    }
    // Slow the tail without making the next owner wait for an entire backoff cycle.
    // Two polls including client jitter fit inside the 35 s expiry even at the tail.
    const aheadOfCapacity = Math.max(0, ahead + issued - capacity.available + 1)
    // A short handoff can temporarily consume the last slot. Back off fully once it ends if the work is still charged.
    const delay = (capacity.available || issued ? 250 : 1500) + aheadOfCapacity * 250
    return { state: 'waiting', turn_id: id, retry_after_ms: entry.eligible ? Math.min(15_000, delay) : 15_000 }
  }

  private expire(now: number): void {
    for (const [instance, ticket] of this.previous) if (ticket.expires <= now) this.previous.delete(instance)
    for (const [instance, entry] of this.queue) if (entry.expires <= now) this.retire(instance, entry, now)
  }

  private retire(instance: string, entry: Entry, now: number): void {
    this.queue.delete(instance)
    this.previous.delete(instance)
    if (this.previous.size >= maxAccounts) this.previous.delete(this.previous.keys().next().value!)
    this.previous.set(instance, { runtime: entry.runtime, id: entry.id, expires: now + waitingMs })
  }
}
