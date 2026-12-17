import { AsyncLocalStorage } from 'node:async_hooks'
import { ChildProcess } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError, type WorkerProcessIdentity } from 'crabot-shared'
import { AsyncMutex } from '../async-mutex.js'
import type { TmuxDriver, TmuxProcessCarrier } from '../tmux/driver.js'
import type { LedgerStore } from './ledger-store.js'
import type { IncarnationHandle } from '../types.js'
import type { LedgerWorker, ManagerKey } from './ledger-types.js'

type Presence = NonNullable<LedgerWorker['external_presences']>[number]
type Carrier = NonNullable<Presence['carrier']>
type Entry = { manager: ManagerKey; worker: string; record: Presence }
type Attempt = Pick<Presence, 'incarnation_id' | 'impl'> & { worker_id: string }
type Check = () => Promise<void>
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '无法核实原外部 Worker 的身份或退出，已保留其名额。')
const capacityWait = () => new RuntimeRpcError('CAPACITY_WAIT', '本实例三个外部 Worker 名额均已占用，本次尚未启动。')
const identity = () => require('../../../../scripts/lib/process-identity.cjs')

interface Launch {
  bindConnection(check?: () => void): void
  verifyRecipient(terminal: TmuxDriver, original: TmuxProcessCarrier): Promise<WorkerProcessIdentity>
  dispatch(): Promise<void>
  bindProcess(child: ChildProcess): Promise<void>
  bindTmux(terminal: TmuxDriver, original: TmuxProcessCarrier): Promise<void>
}

// A scoped, single-use callback, never serialized into a Worker request or child environment.
const launch = new AsyncLocalStorage<{ opening?: Launch }>()
export const currentWorkerLaunch = () => launch.getStore()?.opening

function validIdentity(value: WorkerProcessIdentity): boolean {
  return !!value && Object.keys(value).sort().join(',') === 'executable,owner,parent,pid,started'
    && Number.isSafeInteger(value.pid) && value.pid > 0 && Number.isSafeInteger(value.parent) && value.parent >= 0
    && [value.started, value.executable, value.owner].every(text => typeof text === 'string' && !!text && !text.includes('\0'))
}

function validPresence(worker: string, record: Presence): boolean {
  if (!record || typeof record.incarnation_id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(record.incarnation_id)
    || !['codex', 'claude-code'].includes(record.impl) || !['prepared', 'dispatching'].includes(record.phase)) return false
  const target = record.carrier
  if (!target) return Object.keys(record).sort().join(',') === 'impl,incarnation_id,phase'
  if (record.phase !== 'dispatching' || Object.keys(record).sort().join(',') !== 'carrier,impl,incarnation_id,phase') return false
  if (target.kind === 'process') return Object.keys(target).sort().join(',') === 'kind,process' && validIdentity(target.process)
  const prefix = 'crabot-w-' + worker + '-'
  return target.kind === 'tmux' && Object.keys(target).sort().join(',') === 'kind,pane,pane_id,server,session_id,session_name'
    && typeof target.session_name === 'string' && target.session_name.startsWith(prefix) && /^[1-9][0-9]*$/.test(target.session_name.slice(prefix.length))
    && /^\$[0-9]+$/.test(target.session_id) && /^%[0-9]+$/.test(target.pane_id)
    && validIdentity(target.server) && validIdentity(target.pane) && target.pane.parent === target.server.pid && target.server.owner === target.pane.owner
}

function originalProcess(pid: number, parent?: number): WorkerProcessIdentity {
  const api = identity(), value = api.inspectProcess(pid)
  if (!validIdentity(value) || value.pid !== pid || value.owner !== api.inspectProcess(process.pid).owner
    || (parent !== undefined && value.parent !== parent)) throw unknown()
  return value
}

async function confirmedExit(target: Carrier, terminal?: TmuxDriver): Promise<boolean> {
  // Neither a missing session nor an error establishes exit. A same-name replacement is never acted upon.
  const api = identity(), root = target.kind === 'process' ? target.process : target.pane
  if (root.owner !== api.inspectProcess(process.pid).owner || !api.isProcessExited(root.pid)) return false
  if (target.kind === 'process') return true
  if (!terminal) return false
  const current = await terminal.readOptionalProcessCarrier(target.session_name)
  if (!current) return true
  return current.dead && current.session_id === target.session_id && current.pane_id === target.pane_id
    && current.pane_pid === root.pid && current.server_pid === target.server.pid
    && api.sameProcess(target.server, api.inspectProcess(current.server_pid))
}

/** One owner per installed personal Agent. The capacity lock never spans a vendor launch or task. */
export class PersonalWorkerPresences {
  private readonly mutex = new AsyncMutex()
  private readonly entries = new Map<string, Entry>()
  private loaded = false
  private unverified = 0

  constructor(private readonly ledger: LedgerStore, private readonly verify: Check, private readonly terminal?: TmuxDriver) {}

  // Read pre-existing terminal records before publishing a placeholder for a new first delivery.
  async restore(): Promise<void> {
    if (!this.loaded) await this.mutex.run(() => this.load())
  }

  /** Match the exact registered incarnation, then verify its live kernel identity or its proved exit. */
  async verifiesOriginal(handle: IncarnationHandle): Promise<boolean> {
    const id = handle.incarnation_id
    if (!id) return false
    await this.restore()
    const entry = this.entries.get(id)
    const target = entry?.record.carrier
    if (!entry || !target || entry.worker !== handle.worker_id || entry.record.impl !== handle.impl) return false
    const saved = await this.ledger.findWorker(handle.worker_id)
    const receipt = saved?.worker.external_presences?.find(item => item.incarnation_id === id)
    if (saved?.managerKey !== entry.manager || !isDeepStrictEqual(receipt, entry.record)) return false
    await this.verify()
    let confirmed: boolean
    if (target.kind === 'tmux') {
      if (target.session_name !== `crabot-w-${handle.worker_id}-${handle.seq}`) return false
      confirmed = !!await this.verifiedTerminal(target.session_name) || await confirmedExit(target, this.terminal)
    } else {
      const api = identity()
      confirmed = api.isProcessExited(target.process.pid)
        ? await confirmedExit(target)
        : api.sameProcess(target.process, originalProcess(target.process.pid, target.process.parent))
    }
    return confirmed && this.entries.get(id) === entry && entry.record.carrier === target
  }

  // Do not charge a same-name replacement to the old Worker, or mistake a failed probe for exit.
  async verifiedTerminal(name: string): Promise<TmuxProcessCarrier | null> {
    if (!this.terminal) throw unknown()
    await this.restore()
    const matches = [...this.entries.values()].filter(({ record: { carrier } }) =>
      carrier?.kind === 'tmux' && carrier.session_name === name)
    const current = await this.terminal.readOptionalProcessCarrier(name)
    if (matches.length === 0 && !current) return null
    const entry = matches[0], target = entry?.record.carrier
    if (matches.length !== 1 || target?.kind !== 'tmux') throw unknown()
    const api = identity()
    if (target.pane.owner !== api.inspectProcess(process.pid).owner) throw unknown()
    if (!current) {
      if (api.isProcessExited(target.pane.pid)) return null
      throw unknown()
    }
    if (current.server_pid !== target.server.pid || current.pane_pid !== target.pane.pid
      || current.session_id !== target.session_id || current.pane_id !== target.pane_id) throw unknown()
    await this.verify()
    if (this.entries.get(entry.record.incarnation_id) !== entry || entry.record.carrier !== target
      || !api.sameProcess(target.server, originalProcess(current.server_pid))) throw unknown()
    // execve replaces the bootstrap in the same pane process. Its kernel birth and parent cannot change.
    if (current.dead) {
      if (!api.isProcessExited(current.pane_pid)) throw unknown()
    } else if (originalProcess(current.pane_pid, current.server_pid).started !== target.pane.started) throw unknown()
    return current
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    const loaded = new Map<string, Entry>()
    let unverified = 0
    for (const { managerKey, worker } of await this.ledger.listAllWorkers()) {
      const records = worker.external_presences
      if (records !== undefined && (!Array.isArray(records) || !records.length || worker.capacity_wait)) {
        throw new Error('Invalid Worker presence list')
      }
      for (const incarnation of worker.incarnations) {
        if ((incarnation.impl === 'codex' || incarnation.impl === 'claude-code') && incarnation.state !== 'exited'
          && !records?.some(record => record?.incarnation_id === incarnation.incarnation_id && record?.impl === incarnation.impl)) {
          unverified++
        }
      }
      for (const record of records ?? []) {
        if (loaded.size >= 3 || !validPresence(worker.worker_id, record) || loaded.has(record.incarnation_id)) {
          throw new Error('Invalid Worker presence')
        }
        loaded.set(record.incarnation_id, { manager: managerKey, worker: worker.worker_id, record })
      }
    }
    for (const [id, entry] of loaded) this.entries.set(id, entry)
    this.unverified = unverified
    this.loaded = true
  }

  private async replace(entry: Entry, next?: Presence): Promise<void> {
    const { manager, worker, record } = entry
    if (this.entries.get(record.incarnation_id) !== entry) throw unknown()
    await this.verify()
    await this.ledger.replaceExternalPresence(manager, worker, record, next)
    if (next) entry.record = next
    else this.entries.delete(record.incarnation_id)
  }

  private async reclaim(entry: Entry): Promise<void> {
    const target = entry.record.carrier
    if (target && await confirmedExit(target, this.terminal).catch(() => false)) await this.replace(entry)
  }

  async observeExit(worker: string, id: string): Promise<void> {
    await this.mutex.run(async () => {
      await this.load()
      const entry = this.entries.get(id)
      if (entry && entry.worker === worker) await this.reclaim(entry)
    })
  }

  private get full(): boolean {
    return this.entries.size + this.unverified >= 3
  }

  // A capacity hint must not collect exits, start work or make a reservation.
  async isFull(): Promise<boolean> {
    return this.mutex.run(async () => {
      await this.load()
      await this.verify()
      return this.full
    })
  }

  async verifyNoPresence(workerId: string): Promise<void> {
    await this.mutex.run(async () => {
      await this.load()
      await this.verify()
      for (const entry of this.entries.values()) if (entry.worker === workerId) throw unknown()
    })
  }

  private async recheckExits(): Promise<void> {
    for (const original of this.entries.values()) await this.reclaim(original)
  }

  // A direct launch lacks a durable request to keep waiting. Refuse a full instance
  // before creating the Worker. This check grants no slot; run still serializes admission.
  async checkDirectSpawn(): Promise<void> {
    await this.mutex.run(async () => {
      await this.verify()
      await this.load()
      if (!this.full) return
      await this.recheckExits()
      await this.verify()
      if (this.full) throw capacityWait()
    })
  }

  async run<T>(attempt: Attempt, authorize: Check, action: () => Promise<T>,
    options: { onFull?: () => Error; cancelled?: (result: T) => boolean } = {}): Promise<T> {
    const { worker_id: worker, incarnation_id, impl } = attempt
    const entry = await this.mutex.run(async (): Promise<Entry> => {
      await this.verify()
      await this.load()
      if (this.entries.has(incarnation_id)) throw unknown()
      if (this.full) await this.recheckExits()
      await authorize()
      await this.verify()
      if (this.full) throw options.onFull?.() ?? capacityWait()
      const original = await this.ledger.findWorkerFromIndex(worker)
      const record: Presence = { incarnation_id, impl, phase: 'prepared' }
      if (!original || !validPresence(worker, record)) throw unknown()
      const reserved = { manager: original.managerKey, worker, record }
      // Keep even a failed publication charged until its durable outcome can be checked.
      this.entries.set(incarnation_id, reserved)
      await this.ledger.replaceExternalPresence(reserved.manager, worker, undefined, record)
      return reserved
    })
    let active = true, dispatching = false, attempted = false
    const bind = async (carrier: Carrier): Promise<void> => this.mutex.run(async () => {
      const next = { ...entry.record, carrier }
      if (!active || !attempted || entry.record.carrier || !validPresence(worker, next)) throw unknown()
      await this.replace(entry, next)
    })
    let verifyConnection: (() => void) | undefined, delivered = false
    const lease: Launch = {
      bindConnection: check => {
        if (!active || dispatching || (verifyConnection && verifyConnection !== check)) throw unknown()
        check?.()
        verifyConnection = check
      },
      dispatch: async () => {
        if (!active || dispatching) throw unknown()
        dispatching = true
        await this.mutex.run(() => this.replace(entry, { ...entry.record, phase: 'dispatching' }))
        await authorize()
        await this.verify()
        if (!active) throw unknown()
        verifyConnection?.()
        attempted = true
      },
      verifyRecipient: async (terminal, original) => {
        const target = entry.record.carrier
        if (delivered || !active || !attempted || !verifyConnection || target?.kind !== 'tmux') throw unknown()
        delivered = true
        await authorize()
        const saved = await this.ledger.findWorkerFromIndex(worker)
        const presence = saved?.worker.external_presences?.find(item => item.incarnation_id === incarnation_id)
        if (!saved || saved.managerKey !== entry.manager || saved.worker.task.status === 'closed'
          || !isDeepStrictEqual(presence, entry.record)
          || !isDeepStrictEqual(original, await terminal.readProcessCarrier(target.session_name))) throw unknown()
        await this.verify()
        const api = identity()
        if (!active || this.entries.get(incarnation_id) !== entry || !api.sameProcess(target.server, originalProcess(target.server.pid))
          || !api.sameProcess(target.pane, originalProcess(target.pane.pid, target.server.pid))) throw unknown()
        verifyConnection()
        return target.pane
      },
      bindProcess: async child => {
        if (!(child instanceof ChildProcess) || !child.pid || child.exitCode !== null || child.signalCode !== null) throw unknown()
        await bind({ kind: 'process', process: originalProcess(child.pid, process.pid) })
      },
      bindTmux: async (terminal, original) => {
        if (original.dead) throw unknown()
        const { session_name, session_id, pane_id, server_pid, pane_pid } = original
        const server = originalProcess(server_pid), first = originalProcess(pane_pid, server_pid)
        if (!isDeepStrictEqual(original, await terminal.readProcessCarrier(session_name))
          || !identity().sameProcess(server, originalProcess(server_pid))) throw unknown()
        // The wrapper execs the CLI in place. Its kernel birth, owner and parent must stay identical.
        const pane = originalProcess(pane_pid, server_pid)
        if (first.started !== pane.started || first.owner !== pane.owner) throw unknown()
        await bind({ kind: 'tmux', session_name, session_id, pane_id, server, pane })
      },
    }
    const scope: { opening?: Launch } = { opening: lease }
    try {
      const result = await launch.run(scope, action)
      if (!entry.record.carrier && (attempted || !options.cancelled?.(result))) throw unknown()
      return result
    } finally {
      delete scope.opening
      active = false
      if (!attempted && (!dispatching || entry.record.phase === 'dispatching')) {
        await this.mutex.run(() => this.replace(entry))
      }
    }
  }
}
