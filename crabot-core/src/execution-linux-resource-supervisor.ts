import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import type { ExecutionDomainRecord, ExecutionResourceFloorEvidence } from './execution-domain-types.js'
import { referencesDomainWork } from './execution-domain-registry.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import type { LinuxExecutionControlSlot, LinuxExecutionControlReclaimRequest, LinuxExecutionControlReclaimResult, LinuxExecutionControlReclaimRecord } from './execution-control-reclaim-types.js'
import { assertIdleExecutionControlRecord, copyExecutionControlSlot } from './execution-control-reclaim.js'
import type { LinuxExecutionResourceHelperPolicy, LinuxExecutionResourceOperationRecord, LinuxExecutionResourceOperationRequest,
  LinuxExecutionResourceOperationResult, LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import type { ExecutionPlatformState, ExecutionPlatformStateChange } from './execution-platform-state.js'
import { SqliteExecutionRecordJournal } from './sqlite-execution-record-journal.js'
import { copyResourceFloor } from './execution-resource-floor.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import type { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'
import type { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionControlPoolLease, ExecutionWorkPoolLease } from './execution-resource-types.js'
import type { LinuxExecutionResourcePoolSlot, LinuxExecutionControlPoolSlot, LinuxExecutionControlPoolRequest, LinuxExecutionControlPoolResult, LinuxExecutionControlPoolRecord } from './execution-control-pool-types.js'
import { copyLinuxExecutionControlPoolSlot, copyControlPoolLease, assertCurrentControlPoolLease } from './execution-resource-pool-slot.js'
import { assertExecutionWorkPoolOperation, copyWorkPoolOperationLease } from './execution-work-pool-operation.js'

const environment = { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }
const positive = (value: number) => Number.isSafeInteger(value) && value > 0
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const serviceResults = ['success', 'resources', 'protocol', 'timeout', 'exit-code', 'signal', 'core-dump', 'watchdog', 'start-limit-hit', 'oom-kill']
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const controlRetirementMs = 90000
const helperRetirementWaitMs = 2500
const helperRetirementPollMs = 100

function exists(file: string): boolean {
  try { fs.lstatSync(file);return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;throw error }
}
function directory(file: string): void {
  if (!path.isAbsolute(file) || file === '/' || path.normalize(file) !== file || fs.realpathSync(file) !== file) return unknown()
  for (let current = file;; current = path.dirname(current)) {
    const info = fs.lstatSync(current)
    if (!info.isDirectory() || info.uid !== 0 || info.mode & 0o022) return unknown()
    if (current === path.dirname(current)) break
  }
}
function read(file: string, maximum = 8192): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (!fs.fstatSync(fd).isFile()) return unknown()
    const bytes = Buffer.alloc(maximum + 1);let length = 0, count = 0
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count
    if (length > maximum) return unknown()
    return bytes.subarray(0, length).toString('utf8').trim()
  } finally { fs.closeSync(fd) }
}
function numeric(file: string): number {
  const value = read(file, 128)
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) return unknown()
  return Number(value)
}
function flat(file: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const line of read(file).split('\n')) {
    const [key, value, extra] = line.split(' ')
    if (!key || value === undefined || extra !== undefined || values.has(key)) return unknown()
    values.set(key, value)
  }
  return values
}
function fingerprint(info: fs.BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
}
function executable(file: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/.test(digest) || !/^\/[A-Za-z0-9_./-]+$/.test(file) || fs.realpathSync(file) !== file) return unknown()
  directory(path.dirname(file))
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW), hash = createHash('sha256')
  try {
    const info = fs.fstatSync(fd, { bigint: true })
    if (!info.isFile() || info.uid !== 0n || info.mode & 0o022n || info.nlink !== 1n || info.size <= 0n || info.size > 256n * 1024n * 1024n) return unknown()
    const bytes = Buffer.alloc(65536);let count = 0, length = 0
    while ((count = fs.readSync(fd, bytes, 0, bytes.length, null)) > 0) {
      length += count
      if (length > 256 * 1024 * 1024) return unknown()
      hash.update(bytes.subarray(0, count))
    }
    if (BigInt(length) !== info.size || hash.digest('hex') !== digest) return unknown()
    return fingerprint(info)
  } finally { fs.closeSync(fd) }
}
async function command(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { env: environment, timeout: 5000, maxBuffer: 16384, encoding: 'utf8' },
    (error, stdout) => { if (error) reject(new ExecutionControlError('OUTCOME_UNKNOWN'));else resolve(stdout.trim()) }))
}

type HelperRequest = LinuxExecutionResourceOperationRequest | LinuxExecutionControlReclaimRequest | LinuxExecutionControlPoolRequest
type HelperRecord = LinuxExecutionResourceOperationRecord | LinuxExecutionControlReclaimRecord | LinuxExecutionControlPoolRecord
type HelperResult = LinuxExecutionResourceOperationResult | LinuxExecutionControlReclaimResult | LinuxExecutionControlPoolResult
interface ControlPool {
  slots: ReadonlyArray<LinuxExecutionControlPoolSlot>
  ledger: Pick<ExecutionResourceLedger, 'snapshot' | 'getPoolBaseline' | 'persistenceBlocked'>
}
const isPoolRequest = (request: HelperRequest): request is LinuxExecutionControlPoolRequest => request.kind === 'activate_control' || request.kind === 'park_control'
const baselineOf = (request: HelperRequest) => isPoolRequest(request) ? request.slot.baseline.baseline_id : request.slot.baseline_id
const transportPrefix = (request: HelperRequest) => isPoolRequest(request) ? 'pool-core' : request.kind === 'reclaim_control' ? 'core' : 'slot'
interface Dispatch<T extends HelperRecord = HelperRecord> {
  journal: Pick<PrivateExecutionJournal<T>, 'write'>
  value: T
}

/** Fixed native helper lifecycle only. Its caller holds the unique platform OS lock. */
export class LinuxExecutionResourceSupervisor {
  private readonly dispatches = new Map<string, Dispatch>()
  private readonly busy = new Set<string>()
  private readonly preparingHelpers = new Set<string>()
  private readonly installed = new Map<string, string>()
  private readonly republishedReceipts = new Map<string, string>()
  private readonly controls = new Map<string, LinuxExecutionControlSlot>()
  private readonly poolControls = new Map<string, LinuxExecutionControlPoolSlot>()
  private readonly poolWorks = new Map<string, LinuxExecutionResourcePoolSlot>()
  private readonly policy: LinuxExecutionResourceHelperPolicy
  private blocked = false

  constructor(private readonly state: string, private readonly slots: LinuxExecutionSlots, policy: LinuxExecutionResourceHelperPolicy,
    controls: ReadonlyArray<LinuxExecutionControlSlot> = [], private readonly store?: ExecutionPlatformState,
    private readonly objects?: LinuxExecutionObjectCapacity, private readonly pool?: ControlPool) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0) throw new ExecutionControlError('NOT_READY')
    this.policy = structuredClone(policy)
    directory(state)
    const { parent, budget, max_in_flight, slots_max_bytes } = this.policy
    if (Object.keys(this.policy).sort().join(',') !== 'budget,max_in_flight,node_path,node_sha256,parent,program_path,program_sha256,slots_max_bytes'
      || Object.keys(budget).sort().join(',') !== 'memory_bytes,nano_cpus,pids,timeout_ms'
      || Object.keys(parent).sort().join(',') !== 'cgroup_path,memory_bytes,nano_cpus,parent,pids'
      || ![parent.memory_bytes, parent.nano_cpus, parent.pids, budget.memory_bytes, budget.nano_cpus, budget.pids,
      budget.timeout_ms, max_in_flight, slots_max_bytes].every(positive) || max_in_flight > 256 || budget.timeout_ms > 30000
      || slots_max_bytes > 64 * 1024 * 1024 || budget.nano_cpus % 10000000 !== 0
      || !/^[A-Za-z0-9_-]{1,220}\.slice$/.test(parent.parent) || path.basename(parent.cgroup_path) !== parent.parent
      || !['memory_bytes', 'nano_cpus', 'pids'].every(key => {
        const name = key as 'memory_bytes' | 'nano_cpus' | 'pids', total = budget[name] * max_in_flight
        return Number.isSafeInteger(total) && total <= parent[name]
      })) throw new ExecutionControlError('NOT_READY')
    this.installed.set(policy.node_path, executable(policy.node_path, policy.node_sha256))
    this.installed.set(policy.program_path, executable(policy.program_path, policy.program_sha256))
    this.installation()
    this.limits(parent.cgroup_path, parent.memory_bytes, parent.pids, parent.nano_cpus)
    for (const slot of slots.poolSlots?.() ?? []) {
      if (!store || !pool || !isDeepStrictEqual(pool.ledger.getPoolBaseline(slot.baseline.baseline_id), slot.baseline)) throw new ExecutionControlError('NOT_READY')
      this.poolWorks.set(slot.baseline.baseline_id, slot)
    }
    const workRecords = this.poolWorks.size ? store!.list('work_slot') : slots.snapshot().slots
    if (this.poolWorks.size && store!.list('work_dispatch').some(row => !workRecords.some(slot => slot.baseline_id === row.request?.slot?.baseline_id))) {
      throw new ExecutionControlError('NOT_READY')
    }
    for (const slot of workRecords) {
      if (!controlUuid(slot.baseline_id)) throw new ExecutionControlError('NOT_READY')
      const file = this.filename(slot.baseline_id)
      if (store ? store.read('work_dispatch', slot.baseline_id) !== null : exists(path.join(state, file))) {
        const journal = store ? new SqliteExecutionRecordJournal(store, 'work_dispatch', slot.baseline_id)
          : new PrivateExecutionJournal<LinuxExecutionResourceOperationRecord>(state, file, 32768)
        this.validateRecord(journal.initial, slot)
        this.dispatches.set(slot.baseline_id, { journal, value: journal.initial })
      }
    }
    if (!Array.isArray(controls) || controls.length > 200) throw new ExecutionControlError('NOT_READY')
    const work = slots.snapshot().slots, ids = new Set([...work.map(slot => slot.baseline_id), ...this.poolWorks.keys()]), uids = new Set<number>(), instances = new Set<string>()
    const roots = [this.policy.parent.cgroup_path, ...work.filter(slot => !this.poolWorks.has(slot.baseline_id)).map(slot => slot.parent.cgroup_path),
      ...[...this.poolWorks.values()].map(slot => slot.parent.cgroup_path)]
    for (let i = 0; i < roots.length; i++) if (roots.slice(0, i).some(root => root === roots[i]
      || root.startsWith(roots[i] + '/') || roots[i].startsWith(root + '/'))) throw new ExecutionControlError('NOT_READY')
    for (const value of controls) {
      const slot = copyExecutionControlSlot(value), root = slot.parent.cgroup_path
      if (ids.has(slot.baseline_id) || uids.has(slot.uid) || instances.has(slot.instance_id)
        || roots.some(other => root === other || root.startsWith(other + '/') || other.startsWith(root + '/'))) throw new ExecutionControlError('NOT_READY')
      ids.add(slot.baseline_id);uids.add(slot.uid);instances.add(slot.instance_id);roots.push(root);this.controls.set(slot.baseline_id, slot)
      const file = this.filename(slot.baseline_id, true)
      if (store ? store.read('control_dispatch', slot.baseline_id) !== null : exists(path.join(state, file))) {
        const journal = store ? new SqliteExecutionRecordJournal(store, 'control_dispatch', slot.baseline_id)
          : new PrivateExecutionJournal<LinuxExecutionControlReclaimRecord>(state, file, 32768)
        this.validateControlRecord(journal.initial, slot);this.dispatches.set(slot.baseline_id, { journal, value: journal.initial })
      }
    }
    if (pool) {
      if (!store || controls.length || !Array.isArray(pool.slots) || pool.slots.length > 200 || pool.ledger.persistenceBlocked !== false) throw new ExecutionControlError('NOT_READY')
      for (const value of pool.slots) {
        const slot = copyLinuxExecutionControlPoolSlot(value), id = slot.baseline.baseline_id, root = slot.parent.cgroup_path
        if (ids.has(id) || roots.some(other => root === other || root.startsWith(other + '/') || other.startsWith(root + '/'))
          || !isDeepStrictEqual(pool.ledger.getPoolBaseline(id), slot.baseline) || !isDeepStrictEqual(store.read('pool_slot', id), slot)) throw new ExecutionControlError('NOT_READY')
        ids.add(id);roots.push(root);this.poolControls.set(id, slot)
        const raw = store.read('pool_control_dispatch', id)
        if (raw) {
          this.validatePoolRecord(raw, slot)
          this.dispatches.set(id, { journal: new SqliteExecutionRecordJournal(store, 'pool_control_dispatch', id), value: raw })
        }
      }
    }
  }

  get persistenceBlocked(): boolean { return this.blocked || this.slots.persistenceBlocked || this.store?.persistenceBlocked === true || this.pool?.ledger.persistenceBlocked === true }

  /** Read-only original producer qualification. Never reconciles, dispatches or retires a replacement helper. */
  async assertRetired(record:ExecutionDomainRecord):Promise<void> {
    this.writable()
    if(record.state!=='stopped')return unknown()
    for(const [baseline,entry] of this.dispatches) {
      if(entry.value.request.kind!=='activate'&&entry.value.request.kind!=='reclaim')continue
      const original=this.workDispatch(entry)?.value,lease=original?.request.slot.lease
      if(!original||!lease||!referencesDomainWork(record,lease))continue
      if(lease.domain_id!==record.domain_id||lease.commitment_id!==record.commitment_id||lease.execution_id!==record.execution_id
        ||!isDeepStrictEqual(lease.owner,record.owner)||original.phase!=='retired'||this.busy.has(baseline)||this.preparingHelpers.has(baseline))return unknown()
      const facts=await this.unit(original.request.helper.unit)
      this.writable()
      if(entry.value!==original||this.busy.has(baseline)||this.preparingHelpers.has(baseline)||!this.collected(original.request)
        ||facts.get('LoadState')!=='not-found'||facts.get('Job')!==''||facts.get('ControlGroup')!==''||facts.get('InvocationID')!=='')return unknown()
    }
  }

  /** A fixed online provisioner supplies already charged B and commits the original slot before publication. */
  stageControl(value: LinuxExecutionControlSlot, work: ReadonlyArray<LinuxExecutionResourceSlot>): () => void {
    this.writable()
    if (!this.store || this.pool) throw new ExecutionControlError('NOT_READY')
    const slot = copyExecutionControlSlot(value), existing = this.controls.get(slot.baseline_id)
    if (existing && !isDeepStrictEqual(existing, slot)) throw new ExecutionControlError('NOT_READY')
    const roots = [this.policy.parent.cgroup_path, ...this.slots.snapshot().slots.map(item => item.parent.cgroup_path),
      ...work.map(item => item.parent.cgroup_path)]
    for (const item of this.controls.values()) if (item.baseline_id !== slot.baseline_id) {
      if (item.uid === slot.uid || item.instance_id === slot.instance_id) throw new ExecutionControlError('NOT_READY')
      roots.push(item.parent.cgroup_path)
    }
    const root = slot.parent.cgroup_path
    const controlRoots = [this.policy.parent.cgroup_path, root, ...[...this.controls.values()].map(item => item.parent.cgroup_path)]
    const overlaps = (left: string, right: string) => left === right || left.startsWith(right + '/') || right.startsWith(left + '/')
    if (!existing && this.controls.size >= 200 || work.some(item => item.baseline_id === slot.baseline_id)
      || this.slots.snapshot().slots.some(item => item.baseline_id === slot.baseline_id)
      || work.some(item => controlRoots.some(other => overlaps(item.parent.cgroup_path, other)))
      || roots.some(other => overlaps(root, other))) throw new ExecutionControlError('NOT_READY')
    return () => {
      this.writable()
      if (!isDeepStrictEqual(this.store!.read('control_slot', slot.baseline_id), slot)) throw new ExecutionControlError('NOT_READY')
      const current = this.controls.get(slot.baseline_id)
      if (current && !isDeepStrictEqual(current, slot) || !current && this.store!.read('control_dispatch', slot.baseline_id) !== null) {
        throw new ExecutionControlError('OUTCOME_UNKNOWN')
      }
      if (!current) this.controls.set(slot.baseline_id, slot)
    }
  }

  async run(record: ExecutionDomainRecord, kind: 'activate' | 'reclaim'): Promise<LinuxExecutionResourceOperationResult> {
    this.writable()
    const slot = this.slots.lookup(record)
    if (!slot?.lease || slot.lease.state !== (kind === 'activate' ? 'assigned' : 'reclaiming')) return unknown()
    const previous = this.workDispatch(this.dispatches.get(slot.baseline_id))
    if ((previous && previous.value.phase !== 'retired') || this.busy.has(slot.baseline_id)) return unknown()
    this.assertHelperCapacity()
    this.busy.add(slot.baseline_id)
    this.preparingHelpers.add(slot.baseline_id)
    try {
      await this.republishRetiredReceipts()
      this.installation()
      this.objectInventory()
      await this.objects?.verify('helper')
      if(kind==='activate')await this.objects?.verify('work',slot)
      this.writable()
      if(!isDeepStrictEqual(this.slots.lookup(record),slot))return unknown()
      this.limits(this.policy.parent.cgroup_path, this.policy.parent.memory_bytes, this.policy.parent.pids, this.policy.parent.nano_cpus)
      const operation_id = randomUUID(), unit = 'crabot-resource-' + operation_id.replace(/-/g, '') + '.service'
      const request: LinuxExecutionResourceOperationRequest = { version: 1, operation_id, kind, slot,
        helper: { ...this.policy.budget, unit, cgroup_path: this.policy.parent.cgroup_path + '/' + unit }, slots_max_bytes: this.policy.slots_max_bytes }
      if (this.poolWorks.has(slot.baseline_id)) {
        request.pool_lease = this.captureWorkPoolLease(record, previous)
        if (kind === 'activate' && this.pool!.ledger.snapshot().commitments.find(row => row.commitment_id === record.commitment_id)?.state !== 'committed') return unknown()
      }
      this.current(record, request)
      const value: LinuxExecutionResourceOperationRecord = { version: 1, request, phase: 'prepared', helper_invocation_id: null, helper_exit: null, observed_result: null }
      const dispatch = this.saveInitial(slot.baseline_id, value)
      this.preparingHelpers.delete(slot.baseline_id)
      this.transport('slot-operation-' + slot.baseline_id + '.json', request)
      this.transport('slot-result-' + slot.baseline_id + '.json', { version: 1, operation_id, baseline_id: slot.baseline_id,
        lease_id: slot.lease.lease_id, helper_invocation_id: null, state: 'pending', memory_current_bytes: null, resource_floor: null })
      await this.launch(dispatch,record)
      const deadline = performance.now() + request.helper.timeout_ms + 7000
      for (;;) {
        this.current(record, request)
        const facts = await this.unit(unit)
        if (this.finished(facts, request)) return await this.confirmAndRetire(record, dispatch, facts)
        if (performance.now() >= deadline) return unknown()
        await pause(50)
      }
    } finally { this.preparingHelpers.delete(slot.baseline_id);this.busy.delete(slot.baseline_id) }
  }

  /** Reconciles only the original attempt; it never invokes the helper again. */
  async reconcile(record: ExecutionDomainRecord): Promise<LinuxExecutionResourceOperationResult | null> {
    this.writable()
    const slot = this.slots.lookup(record)
    if (!slot?.lease) return unknown()
    const dispatch = this.workDispatch(this.dispatches.get(slot.baseline_id))
    if (!dispatch) return null
    const { request, phase } = dispatch.value
    if (this.busy.has(slot.baseline_id)) return unknown()
    if (request.slot.lease!.lease_id !== slot.lease.lease_id) {
      if (phase === 'retired') return null
      return unknown()
    }
    if (phase === 'retired') {
      const original = dispatch.value
      await this.republishReceipt(dispatch)
      if (dispatch.value !== original) return unknown()
      return structuredClone(original.observed_result)
    }
    if (phase === 'prepared') {
      this.save(dispatch, { ...dispatch.value, phase: 'retired' })
      return null
    }
    this.busy.add(slot.baseline_id)
    try {
      if (phase === 'confirmed') {
        await this.retire(dispatch)
        return structuredClone(dispatch.value.observed_result)
      }
      this.current(record, request)
      const facts = await this.unit(request.helper.unit)
      if (!this.finished(facts, request)) return unknown()
      return await this.confirmAndRetire(record, dispatch, facts)
    } finally { this.busy.delete(slot.baseline_id) }
  }

  async verifyActive(record: ExecutionDomainRecord): Promise<void> {
    const slot = this.slots.lookup(record), dispatch = slot && this.workDispatch(this.dispatches.get(slot.baseline_id))
    if (!slot?.lease || !dispatch || this.busy.has(slot.baseline_id) || dispatch.value.phase !== 'retired'
      || dispatch.value.request.kind !== 'activate' || dispatch.value.observed_result?.state !== 'active'
      || !this.collected(dispatch.value.request)) return unknown()
    this.current(record, dispatch.value.request)
    await this.target(dispatch.value.request, slot.parent.memory_bytes + slot.lease.resources.memory_bytes,
      slot.parent.pids + slot.lease.resources.pids, true, false)
  }

  async verifyUnstarted(record: ExecutionDomainRecord): Promise<void> {
    const slot = this.slots.lookup(record), dispatch = slot && this.workDispatch(this.dispatches.get(slot.baseline_id))
    if (!slot?.lease || !['assigned', 'reclaiming'].includes(slot.lease.state) || slot.lease.resource_floor
      || this.busy.has(slot.baseline_id) || dispatch && (dispatch.value.phase !== 'retired'
        || dispatch.value.request.slot.lease!.lease_id === slot.lease.lease_id
          && (dispatch.value.helper_invocation_id !== null || dispatch.value.helper_exit !== null
            || dispatch.value.observed_result !== null)
        || !this.collected(dispatch.value.request))) return unknown()
    const memory = await this.target({ slot, operation_id: '' }, slot.parent.memory_bytes, slot.parent.pids, false)
    if (memory > slot.parent.memory_bytes) return unknown()
  }

  async verifyFloor(record: ExecutionDomainRecord): Promise<{ floor: ExecutionResourceFloorEvidence; reusable: boolean }> {
    const result = await this.verifyStopped(record)
    if (!result.floor) return unknown()
    return { ...result, floor: result.floor }
  }

  async verifyStopped(record: ExecutionDomainRecord): Promise<{ floor: ExecutionResourceFloorEvidence | null; reusable: boolean }> {
    const slot = this.slots.lookup(record), dispatch = slot && this.workDispatch(this.dispatches.get(slot.baseline_id))
    if (!slot?.lease || !dispatch || this.busy.has(slot.baseline_id) || dispatch.value.phase !== 'retired'
      || !this.collected(dispatch.value.request)) return unknown()
    const { request, observed_result: observed, helper_invocation_id, helper_exit } = dispatch.value
    const expected = request.slot.lease!
    const current = { ...slot, lease: { ...slot.lease, state: expected.state, resource_floor: expected.resource_floor } }
    if (!isDeepStrictEqual(current, request.slot)) return unknown()
    this.workPoolCurrent({ ...request, slot })
    const unissuedReclaim = observed === null && helper_invocation_id === null && helper_exit === null
      && request.kind === 'reclaim' && record.stop_requested
    if (unissuedReclaim && ['stopping', 'unknown', 'stopped'].includes(record.state)
      && expected.state === 'reclaiming' && slot.lease.state === 'reclaiming'
      && expected.resource_floor === null && slot.lease.resource_floor === null) {
      const expandedMemory = slot.parent.memory_bytes + slot.lease.resources.memory_bytes
      const expandedPids = slot.parent.pids + slot.lease.resources.pids
      const memory = await this.target(request, expandedMemory, expandedPids, 'previous')
      this.writable()
      if (memory > expandedMemory || this.busy.has(slot.baseline_id) || !isDeepStrictEqual(this.slots.lookup(record), slot)) return unknown()
      return { floor: null, reusable: false }
    }
    // A later unissued reclaim retains the previously attested base.
    const unissuedAfterSeal = unissuedReclaim && record.state === 'stopped'
      && ['reclaiming', 'sealed'].includes(slot.lease.state) && slot.lease.resource_floor !== null
      && isDeepStrictEqual(slot.lease.resource_floor, expected.resource_floor)
    if (!observed && !unissuedAfterSeal) return unknown()
    const state = observed?.state ?? 'sealed'
    if (!['active', 'reclaiming', 'sealed'].includes(state)) return unknown()
    const sealed = state === 'sealed'
    const marker = unissuedAfterSeal ? 'previous' : state !== 'reclaiming'
    let memory = await this.target(request, slot.parent.memory_bytes + (sealed ? 0 : slot.lease.resources.memory_bytes),
      slot.parent.pids + (sealed ? 0 : slot.lease.resources.pids), marker)
    if (sealed && memory > slot.parent.memory_bytes) return unknown()
    const dying = flat('/sys/fs/cgroup' + slot.parent.cgroup_path + '/cgroup.stat').get('nr_dying_descendants')
    if (!/^(0|[1-9][0-9]*)$/.test(dying ?? '') || !Number.isSafeInteger(Number(dying))) return unknown()
    let reusable=sealed&&dying==='0'
    if(sealed&&this.objects) {
      try { await this.objects.verify('work',slot);reusable=true }
      catch { reusable=false }
      this.writable();this.store?.assertAvailable()
      if(!isDeepStrictEqual(this.slots.lookup(record),slot))return unknown()
      memory=await this.target(request,slot.parent.memory_bytes,slot.parent.pids,marker)
      if(memory>slot.parent.memory_bytes)return unknown()
    }
    this.workPoolCurrent({ ...request, slot })
    return { floor: sealed ? { baseline_id: slot.baseline_id, lease_id: slot.lease.lease_id, identity: { ...slot.identity },
      limit: { memory_bytes: slot.parent.memory_bytes, pids: slot.parent.pids }, memory_current_bytes: memory } : null, reusable }
  }

  /** Control parents retain B; only their idle caches are reclaimed. No fake domain/lease. */
  async prepareControl(baseline_id: string): Promise<void> {
    this.writable()
    const slot = this.controls.get(baseline_id)
    if (!slot || this.busy.has(baseline_id)) return unknown()
    await this.reconcileControl(baseline_id)
    if (this.busy.has(baseline_id)) return unknown()
    this.busy.add(baseline_id)
    try {
      await this.republishRetiredReceipts()
      this.installation()
      const initial=await this.controlTarget(slot)
      if(initial.ready)return
      if(initial.capacity_wait)throw new ExecutionControlError('CAPACITY_WAIT')
      this.assertHelperCapacity()
      this.limits(this.policy.parent.cgroup_path, this.policy.parent.memory_bytes, this.policy.parent.pids, this.policy.parent.nano_cpus)
      const operation_id = randomUUID(), unit = 'crabot-resource-' + operation_id.replace(/-/g, '') + '.service'
      const request: LinuxExecutionControlReclaimRequest = { version: 1, operation_id, kind: 'reclaim_control', slot: structuredClone(slot),
        helper: { ...this.policy.budget, unit, cgroup_path: this.policy.parent.cgroup_path + '/' + unit } }
      this.controlCurrent(slot)
      const value: LinuxExecutionControlReclaimRecord = { version: 1, request, phase: 'prepared', helper_invocation_id: null, helper_exit: null, observed_result: null }
      const dispatch = this.saveInitial(baseline_id, value)
      this.transport('core-operation-' + baseline_id + '.json', request)
      this.transport('core-result-' + baseline_id + '.json', { version: 1, operation_id, baseline_id, helper_invocation_id: null, state: 'pending', memory_current_bytes: null })
      await this.launch(dispatch)
      const deadline = performance.now() + request.helper.timeout_ms + 7000
      for (;;) {
        this.controlCurrent(slot)
        const facts = await this.unit(unit)
        if (this.finished(facts, request)) { await this.confirmControlAndRetire(dispatch, facts);break }
        if (performance.now() >= deadline) return unknown()
        await pause(50)
      }
      const retiredDeadline = performance.now() + controlRetirementMs
      for (;;) {
        const current=await this.controlTarget(slot)
        if(current.ready)break
        if(current.capacity_wait)throw new ExecutionControlError('CAPACITY_WAIT')
        if (performance.now() >= retiredDeadline) throw new ExecutionControlError('NOT_READY')
        await pause(250)
      }
    } finally { this.busy.delete(baseline_id) }
  }

  /** Reads/retires only the original control helper. Never restarts it. */
  async reconcileControl(baseline_id: string): Promise<LinuxExecutionControlReclaimResult | null> {
    this.writable()
    const slot = this.controls.get(baseline_id), dispatch = this.controlDispatch(baseline_id)
    if (!slot || this.busy.has(baseline_id)) return unknown()
    this.controlCurrent(slot)
    if (!dispatch) return null
    if (dispatch.value.phase === 'retired') {
      if (!this.collected(dispatch.value.request)) return unknown()
      const original = dispatch.value
      await this.republishReceipt(dispatch)
      if (dispatch.value !== original) return unknown()
      return structuredClone(original.observed_result)
    }
    if (dispatch.value.phase === 'prepared') {
      if (!this.collected(dispatch.value.request)) return unknown()
      this.save(dispatch, { ...dispatch.value, phase: 'retired' });return null
    }
    this.busy.add(baseline_id)
    try {
      if (dispatch.value.phase === 'confirmed') {
        await this.retire(dispatch);return structuredClone(dispatch.value.observed_result)
      }
      const facts = await this.unit(dispatch.value.request.helper.unit)
      if (!this.finished(facts, dispatch.value.request)) return unknown()
      return await this.confirmControlAndRetire(dispatch, facts)
    } finally { this.busy.delete(baseline_id) }
  }

  private async confirmControlAndRetire(dispatch: Dispatch<LinuxExecutionControlReclaimRecord>, facts: Map<string, string>): Promise<LinuxExecutionControlReclaimResult> {
    const request = dispatch.value.request, slot = request.slot
    this.controlCurrent(slot)
    const result = new PrivateExecutionJournal<LinuxExecutionControlReclaimResult>(this.state, 'core-result-' + slot.baseline_id + '.json', 8192).initial
    this.controlResult(result, request)
    const invocation = facts.get('InvocationID')!
    if (result.state === 'pending' || result.helper_invocation_id !== invocation) return unknown()
    const success = facts.get('ExecMainCode') === '1' && facts.get('ExecMainStatus') === '0' && facts.get('Result') === 'success'
    if (!success && result.state !== 'unknown') return unknown()
    const target = await this.controlTarget(slot)
    const observed: LinuxExecutionControlReclaimResult = { ...result, state: target.ready ? 'ready' : 'reclaiming', memory_current_bytes: target.memory }
    this.controlCurrent(slot)
    this.save(dispatch, { ...dispatch.value, phase: 'confirmed', helper_invocation_id: invocation,
      helper_exit: { code: Number(facts.get('ExecMainCode')), status: Number(facts.get('ExecMainStatus')), result: facts.get('Result')! }, observed_result: observed })
    await this.retire(dispatch);return structuredClone(observed)
  }

  /** Same global helper quota as work. Only the original owner can activate or park a pool parent. */
  async runControlPool(reference: ExecutionControlPoolLease, kind: LinuxExecutionControlPoolRequest['kind'], assertCurrent: () => void = () => {}): Promise<LinuxExecutionControlPoolResult> {
    this.writable();assertCurrent()
    const lease = copyControlPoolLease(reference), slot = this.poolControls.get(lease.baseline_id)
    if (!slot || !['activate_control', 'park_control'].includes(kind) || this.busy.has(lease.baseline_id)) return unknown()
    let current = this.poolCurrent(slot, lease)
    if (kind === 'activate_control' && current.state !== 'committed') throw new ExecutionControlError('NOT_READY')
    if (kind === 'park_control' && current.state !== 'unknown') throw new ExecutionControlError('NOT_READY')
    await this.reconcileControlPool(lease.baseline_id)
    current = this.poolCurrent(slot, lease)
    if (kind === 'activate_control' && current.state !== 'committed' || kind === 'park_control' && current.state !== 'unknown') throw new ExecutionControlError('NOT_READY')
    if (this.busy.has(lease.baseline_id)) return unknown()
    this.busy.add(lease.baseline_id)
    try {
      await this.republishRetiredReceipts()
      const previous = this.poolDispatch(lease.baseline_id)
      if (previous && previous.value.phase !== 'retired') return unknown()
      if (previous?.value.request.lease.lease_id === lease.lease_id && previous.value.request.kind === kind) {
        const observed = previous.value.observed_result, expected = kind === 'activate_control' ? 'active' : 'parked'
        if (observed?.state === expected) {
          const memory = await this.poolTarget(previous.value.request, expected)
          return { ...structuredClone(observed), memory_current_bytes: memory }
        }
        if (kind === 'activate_control' && previous.value.helper_invocation_id !== null) return unknown()
      }
      const capacityDeadline = performance.now() + this.policy.budget.timeout_ms + 7000
      for (;;) {
        assertCurrent();current = this.poolCurrent(slot, lease)
        if (kind === 'activate_control' && current.state !== 'committed' || kind === 'park_control' && current.state !== 'unknown') throw new ExecutionControlError('NOT_READY')
        if (performance.now() >= capacityDeadline) throw new ExecutionControlError('CAPACITY_WAIT')
        try { this.assertHelperCapacity();break }
        catch (error) {
          if (!(error instanceof ExecutionControlError) || error.code !== 'CAPACITY_WAIT') throw error
        }
        await pause(50)
      }
      this.installation()
      this.limits(this.policy.parent.cgroup_path, this.policy.parent.memory_bytes, this.policy.parent.pids, this.policy.parent.nano_cpus)
      const operation_id = randomUUID(), unit = 'crabot-resource-' + operation_id.replace(/-/g, '') + '.service'
      const request: LinuxExecutionControlPoolRequest = { version: 1, operation_id, kind, slot: structuredClone(slot), lease: structuredClone(current),
        helper: { ...this.policy.budget, unit, cgroup_path: this.policy.parent.cgroup_path + '/' + unit } }
      this.poolCurrent(slot, lease)
      const initial: LinuxExecutionControlPoolRecord = { version: 1, request, phase: 'prepared',
        helper_invocation_id: null, helper_exit: null, observed_result: null }
      const dispatch = this.saveInitial(lease.baseline_id, initial)
      this.transport('pool-core-operation-' + lease.baseline_id + '.json', request)
      this.transport('pool-core-result-' + lease.baseline_id + '.json', { version: 1, operation_id, baseline_id: lease.baseline_id,
        lease_id: lease.lease_id, helper_invocation_id: null, state: 'pending', memory_current_bytes: null })
      await this.launch(dispatch, undefined, assertCurrent)
      const deadline = performance.now() + request.helper.timeout_ms + 7000
      for (;;) {
        this.poolCurrent(slot, lease)
        const facts = await this.unit(unit)
        if (this.finished(facts, request)) return await this.confirmPoolAndRetire(dispatch, facts)
        if (performance.now() >= deadline) return unknown()
        await pause(50)
      }
    } finally { this.busy.delete(lease.baseline_id) }
  }

  /** Recovery observes only the original attempt and does not start a helper or a Core. */
  async reconcileControlPool(baseline_id: string): Promise<LinuxExecutionControlPoolResult | null> {
    this.writable()
    if (!this.poolControls.has(baseline_id) || this.busy.has(baseline_id)) return unknown()
    const dispatch = this.poolDispatch(baseline_id)
    if (!dispatch) return null
    const request = dispatch.value.request
    if (dispatch.value.phase === 'retired') {
      if (!this.collected(request)) return unknown()
      const original = dispatch.value
      await this.republishReceipt(dispatch)
      if (dispatch.value !== original) return unknown()
      return structuredClone(original.observed_result)
    }
    this.poolCurrent(request.slot, request.lease)
    if (dispatch.value.phase === 'prepared') {
      if (!this.collected(request)) return unknown()
      this.save(dispatch, { ...dispatch.value, phase: 'retired' });return null
    }
    this.busy.add(baseline_id)
    try {
      if (dispatch.value.phase === 'confirmed') {
        await this.retire(dispatch);return structuredClone(dispatch.value.observed_result)
      }
      const facts = await this.unit(request.helper.unit)
      if (!this.finished(facts, request)) return unknown()
      return await this.confirmPoolAndRetire(dispatch, facts)
    } finally { this.busy.delete(baseline_id) }
  }

  /** Fresh post-retirement proof only. No helper dispatch or accounting mutation. */
  async verifyControlPoolParked(reference: ExecutionControlPoolLease): Promise<void> {
    this.writable()
    const lease = copyControlPoolLease(reference), slot = this.poolControls.get(lease.baseline_id)
    if (!slot || this.busy.has(lease.baseline_id)) return unknown()
    this.busy.add(lease.baseline_id)
    try {
      if (this.poolCurrent(slot, lease).state !== 'unknown') return unknown()
      const dispatch = this.poolDispatch(lease.baseline_id), r = dispatch?.value
      if (!r || r.phase !== 'retired' || r.request.kind !== 'park_control' || r.request.lease.lease_id !== lease.lease_id
        || r.observed_result?.state !== 'parked' || !r.helper_invocation_id || !this.collected(r.request)) return unknown()
      await this.poolTarget(r.request, 'parked')
      if (this.poolCurrent(slot, lease).state !== 'unknown') return unknown()
    } finally { this.busy.delete(lease.baseline_id) }
  }

  private poolCurrent(slot: LinuxExecutionControlPoolSlot, lease: ExecutionControlPoolLease): ExecutionControlPoolLease {
    this.writable()
    if (read('/proc/sys/kernel/random/boot_id',64) !== slot.identity.boot_id) return unknown()
    const id = slot.baseline.baseline_id, current = this.pool?.ledger.snapshot().leases.find(row => row.lease_id === lease.lease_id)
    if (!this.store || !current || current.kind !== 'control' || !isDeepStrictEqual(this.poolControls.get(id), slot)
      || !isDeepStrictEqual(this.store.read('pool_slot', id), slot) || !isDeepStrictEqual(this.store.read('pool_baseline', id), slot.baseline)
      || lease.baseline_id !== id || lease.pool_id !== slot.baseline.pool_id || lease.slot_id !== slot.baseline.slot_id
      || lease.boot_id !== slot.identity.boot_id) return unknown()
    assertCurrentControlPoolLease(current, lease)
    const stored = this.store.read('pool_lease', lease.lease_id), core = this.store.read('core', id)
    if (!stored || stored.kind !== 'control' || !core) return unknown()
    assertCurrentControlPoolLease(stored, lease)
    assertIdleExecutionControlRecord(core, { baseline_id: id, instance_id: lease.instance_id, uid: lease.uid })
    return current
  }

  private async poolTarget(request: LinuxExecutionControlPoolRequest, state: 'active' | 'parked'): Promise<number> {
    const { slot, lease } = request, b = slot.baseline, parked = state === 'parked'
    this.poolCurrent(slot, lease)
    const memory = parked ? b.resources.memory_bytes : b.resources.memory_bytes + b.commitment_resources.memory_bytes,
      pids = parked ? b.resources.pids : b.resources.pids + b.commitment_resources.pids
    await this.objects?.verify('control', slot)
    this.poolCurrent(slot, lease)
    const value = await this.target(request, memory, pids, true, true, 'crabot-control-pool-operation-')
    if (parked && value > b.resources.memory_bytes) return unknown()
    this.poolCurrent(slot, lease)
    return value
  }

  private async confirmPoolAndRetire(dispatch: Dispatch<LinuxExecutionControlPoolRecord>, facts: Map<string, string>): Promise<LinuxExecutionControlPoolResult> {
    const request = dispatch.value.request, invocation = facts.get('InvocationID')!
    this.poolCurrent(request.slot, request.lease)
    let observed: LinuxExecutionControlPoolResult = { version: 1, operation_id: request.operation_id, baseline_id: request.lease.baseline_id,
      lease_id: request.lease.lease_id, helper_invocation_id: invocation, state: 'unknown', memory_current_bytes: null }
    try {
      const result = new PrivateExecutionJournal<LinuxExecutionControlPoolResult>(this.state, 'pool-core-result-' + request.lease.baseline_id + '.json', 8192).initial
      this.poolResult(result, request)
      const success = facts.get('ExecMainCode') === '1' && facts.get('ExecMainStatus') === '0' && facts.get('Result') === 'success'
      if (result.helper_invocation_id === invocation && result.state !== 'pending' && (success || result.state === 'unknown')) {
        const expected = request.kind === 'activate_control' ? 'active' : 'parked'
        if (result.state === expected || result.state === 'unknown') {
          const memory = await this.poolTarget(request, expected)
          observed = { ...observed, state: expected, memory_current_bytes: memory }
        } else if (result.state === 'reclaiming') observed = { ...observed, state: 'reclaiming', memory_current_bytes: result.memory_current_bytes }
      }
    } catch {
      // A failed target/result does not release C. Only the independently verified helper can be retired.
      this.poolCurrent(request.slot, request.lease)
    }
    this.save(dispatch, { ...dispatch.value, phase: 'confirmed', helper_invocation_id: invocation,
      helper_exit: { code: Number(facts.get('ExecMainCode')), status: Number(facts.get('ExecMainStatus')), result: facts.get('Result')! }, observed_result: observed })
    await this.retire(dispatch)
    return structuredClone(observed)
  }

  private controlCurrent(slot: LinuxExecutionControlSlot): void {
    if (!isDeepStrictEqual(this.controls.get(slot.baseline_id), slot)) return unknown()
    if (this.store && !isDeepStrictEqual(this.store.read('control_slot', slot.baseline_id), slot)) return unknown()
    const record = this.store ? this.store.read('core', slot.baseline_id)
      : new PrivateExecutionJournal<LinuxExecutionManagedCoreRecord>(this.state, 'core-' + slot.baseline_id + '.json', 16384).initial
    if (!record) return unknown()
    assertIdleExecutionControlRecord(record, slot)
  }
  private async controlObservation(slot:LinuxExecutionControlSlot):Promise<{memory:number;dying:string}> {
    this.controlCurrent(slot)
    const p = slot.parent, group = '/sys/fs/cgroup' + p.cgroup_path
    this.limits(p.cgroup_path, p.memory_bytes, p.pids, p.nano_cpus)
    const facts = await this.unit(p.parent);this.transient(facts, p.parent)
    if (read('/proc/sys/kernel/random/boot_id', 64) !== slot.identity.boot_id || fs.statSync(group, { bigint: true }).ino.toString() !== slot.identity.cgroup_inode
      || facts.get('InvocationID') !== slot.identity.invocation_id || facts.get('ControlGroup') !== p.cgroup_path || facts.get('Job') !== ''
      || facts.get('MemoryMax') !== String(p.memory_bytes) || facts.get('TasksMax') !== String(p.pids)
      || flat(group + '/cgroup.events').get('populated') !== '0' || flat(group + '/cgroup.stat').get('nr_descendants') !== '0') return unknown()
    const memory = numeric(group + '/memory.current'), dying = flat(group + '/cgroup.stat').get('nr_dying_descendants')
    if (!/^(0|[1-9][0-9]*)$/.test(dying ?? '')) return unknown()
    this.controlCurrent(slot)
    if (fs.statSync(group, { bigint: true }).ino.toString() !== slot.identity.cgroup_inode) return unknown()
    return {memory,dying:dying!}
  }
  private async controlTarget(slot:LinuxExecutionControlSlot):Promise<{memory:number;ready:boolean;capacity_wait?:boolean}> {
    const before=await this.controlObservation(slot),budget=slot.parent.memory_bytes
    if(before.memory>budget)return {memory:before.memory,ready:false}
    if(!this.objects)return {memory:before.memory,ready:before.dying==='0'}
    try{await this.objects.verify('control',slot)}catch(error){
      if(error instanceof ExecutionControlError&&error.code==='CAPACITY_WAIT')return {memory:before.memory,ready:false,capacity_wait:true}
      throw error
    }
    const after=await this.controlObservation(slot)
    return {memory:after.memory,ready:after.memory<=budget}
  }

  private async launch<T extends HelperRecord>(dispatch: Dispatch<T>,record?:ExecutionDomainRecord,assertCurrent:()=>void=()=>{}): Promise<void> {
    const { request } = dispatch.value
    const { helper } = request
    const assertPrepared=()=>{
      assertCurrent()
      if(dispatch.value.phase!=='prepared'||!this.collected(request))return unknown()
      if(request.kind==='reclaim_control')this.controlCurrent(request.slot)
      else if(isPoolRequest(request)) {
        const lease = this.poolCurrent(request.slot,request.lease)
        if(request.kind==='activate_control'&&lease.state!=='committed'||request.kind==='park_control'&&lease.state!=='unknown')return unknown()
      }
      else {if(!record)return unknown();this.current(record,request)}
    }
    assertPrepared()
    const objects=this.objects
    try {
      this.objectInventory()
      await objects?.verify('helper')
      assertPrepared()
      if(objects) {
        let waited = false, recovered = false
        for (;;) {
          const active = [...this.dispatches.values()].filter(item => item.value.phase === 'dispatching' || item.value.phase === 'confirmed')
          const pending = active.filter(item => item.value.phase === 'dispatching').map(item => item.value.request.helper.unit)
          try {
            objects.verifyHelperLaunch(pending)
            break
          } catch (error) {
            if (!(error instanceof ExecutionControlError) || error.code !== 'CAPACITY_WAIT') throw error
            if (active.length && !waited) {
              waited = true
              if (!await this.waitForHelperRetirement(active)) throw error
              // Earlier shared recovery may have made room for the helper that just retired.
              recovered = false
            } else {
              if (recovered || !await objects.recoverIdleHelperCache(active.map(item => item.value.request.helper.unit))) throw error
              recovered = true
            }
            await objects.verify('helper')
            assertPrepared()
          }
        }
      }
    } catch(error) {
      if(error instanceof ExecutionControlError&&error.code==='CAPACITY_WAIT') {
        assertPrepared()
        this.save(dispatch,{...dispatch.value,phase:'retired'})
      }
      throw error
    }
    // No await between the last census, durable dispatch stage, and the actual launch.
    this.save(dispatch,{...dispatch.value,phase:'dispatching'})
    await command('/usr/bin/systemd-run', ['--quiet', '--no-block', '--unit=' + helper.unit, '--slice=' + this.policy.parent.parent,
      ...(request.kind === 'reclaim' || request.kind === 'park_control' ? ['--property=DefaultDependencies=no'] : []),
      '--property=Type=oneshot', '--property=RemainAfterExit=yes', '--property=CollectMode=inactive', '--property=Restart=no',
      '--property=KillMode=control-group', '--property=SendSIGKILL=yes', '--property=NoNewPrivileges=yes', '--property=CapabilityBoundingSet=',
      '--property=TimeoutStartSec=' + helper.timeout_ms + 'ms', '--property=TimeoutStopSec=2s', '--property=MemoryMax=' + helper.memory_bytes,
      '--property=MemorySwapMax=0', '--property=TasksMax=' + helper.pids, '--property=CPUQuota=' + helper.nano_cpus / 10000000 + '%',
      '--property=StandardOutput=null', '--property=StandardError=journal',
      '--property=UnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT',
      '--', this.policy.node_path, this.policy.program_path, path.join(this.state, transportPrefix(request) + '-operation-' + baselineOf(request) + '.json')])
  }

  private async waitForHelperRetirement(prior: ReadonlyArray<Dispatch>): Promise<boolean> {
    const deadline = performance.now() + helperRetirementWaitMs
    while (prior.some(item => item.value.phase !== 'retired')) {
      this.writable()
      if (performance.now() >= deadline) return false
      await pause(helperRetirementPollMs)
    }
    return true
  }

  private async confirmAndRetire(record: ExecutionDomainRecord, dispatch: Dispatch<LinuxExecutionResourceOperationRecord>, facts: Map<string, string>): Promise<LinuxExecutionResourceOperationResult> {
    const { request } = dispatch.value, slot = request.slot
    this.current(record, request)
    const result = new PrivateExecutionJournal<LinuxExecutionResourceOperationResult>(this.state, 'slot-result-' + slot.baseline_id + '.json', 8192).initial
    const invocation = facts.get('InvocationID')!
    this.resultIdentity(result, request)
    if (result.helper_invocation_id !== invocation || result.state === 'pending') return unknown()
    const success = facts.get('ExecMainCode') === '1' && facts.get('ExecMainStatus') === '0' && facts.get('Result') === 'success'
    if (!success && result.state !== 'unknown') return unknown()
    const expectedState = request.kind === 'activate' ? 'active' : 'sealed'
    const state = result.state === 'unknown' ? expectedState : result.state
    if ((state !== 'reclaiming' && state !== expectedState) || (state === 'reclaiming' && request.kind !== 'reclaim')) return unknown()
    const memory = state === 'sealed' ? slot.parent.memory_bytes : slot.parent.memory_bytes + slot.lease!.resources.memory_bytes
    const pids = state === 'sealed' ? slot.parent.pids : slot.parent.pids + slot.lease!.resources.pids
    const current = await this.target(request, memory, pids, state !== 'reclaiming')
    if (state === 'sealed' && current > slot.parent.memory_bytes) return unknown()
    const observed: LinuxExecutionResourceOperationResult = { ...result, state, memory_current_bytes: current, resource_floor: state === 'sealed'
      ? { baseline_id: slot.baseline_id, lease_id: slot.lease!.lease_id, identity: { ...slot.identity }, limit: { memory_bytes: memory, pids }, memory_current_bytes: current } : null }
    this.current(record, request)
    this.save(dispatch, { ...dispatch.value, phase: 'confirmed', helper_invocation_id: invocation,
      helper_exit: { code: Number(facts.get('ExecMainCode')), status: Number(facts.get('ExecMainStatus')), result: facts.get('Result')! }, observed_result: observed })
    await this.retire(dispatch)
    return structuredClone(observed)
  }

  private async target(request: { slot: Pick<LinuxExecutionResourceSlot, 'parent' | 'identity'>; operation_id: string }, memory: number, pids: number,
    marker: boolean | 'previous', empty = true, prefix = 'crabot-resource-operation-'): Promise<number> {
    const { slot } = request, group = '/sys/fs/cgroup' + slot.parent.cgroup_path
    this.limits(slot.parent.cgroup_path, memory, pids, slot.parent.nano_cpus)
    if (read('/proc/sys/kernel/random/boot_id', 64) !== slot.identity.boot_id || fs.statSync(group, { bigint: true }).ino.toString() !== slot.identity.cgroup_inode
      || empty && (flat(group + '/cgroup.events').get('populated') !== '0' || flat(group + '/cgroup.stat').get('nr_descendants') !== '0')) return unknown()
    const facts = await this.unit(slot.parent.parent)
    this.transient(facts, slot.parent.parent)
    const description = facts.get('Description') ?? ''
    if (facts.get('InvocationID') !== slot.identity.invocation_id || facts.get('ControlGroup') !== slot.parent.cgroup_path || facts.get('Job') !== ''
      || facts.get('MemoryMax') !== String(memory) || facts.get('TasksMax') !== String(pids)
      || marker === true && description !== prefix + request.operation_id
      || marker === 'previous' && (!description.startsWith(prefix) || !controlUuid(description.slice(prefix.length))
        || description === prefix + request.operation_id)) return unknown()
    this.limits(slot.parent.cgroup_path, memory, pids, slot.parent.nano_cpus)
    if (read('/proc/sys/kernel/random/boot_id', 64) !== slot.identity.boot_id || fs.statSync(group, { bigint: true }).ino.toString() !== slot.identity.cgroup_inode
      || empty && (flat(group + '/cgroup.events').get('populated') !== '0' || flat(group + '/cgroup.stat').get('nr_descendants') !== '0')) return unknown()
    return numeric(group + '/memory.current')
  }

  private finished(facts: Map<string, string>, request: HelperRequest): boolean {
    this.transient(facts, request.helper.unit)
    if (facts.get('Type') !== 'oneshot' || facts.get('RemainAfterExit') !== 'yes'
      || facts.get('Restart') !== 'no' || facts.get('MemoryMax') !== String(request.helper.memory_bytes)
      || facts.get('MemorySwapMax') !== '0' || facts.get('TasksMax') !== String(request.helper.pids)) return unknown()
    if (facts.get('Job') !== '' || !['exited', 'failed'].includes(facts.get('SubState') ?? '')) return false
    if (!/^[a-f0-9]{32}$/.test(facts.get('InvocationID') ?? '') || !['1', '2', '3'].includes(facts.get('ExecMainCode') ?? '')
      || !/^[1-9][0-9]*$/.test(facts.get('ExecMainPID') ?? '')
      || Number(facts.get('ExecMainPID')) < 2 || !/^[0-9]+$/.test(facts.get('ExecMainStatus') ?? '')
      || Number(facts.get('ExecMainStatus')) > 255 || !serviceResults.includes(facts.get('Result') ?? '')) return unknown()
    const own = '/sys/fs/cgroup' + request.helper.cgroup_path
    if (facts.get('ControlGroup') !== '' && facts.get('ControlGroup') !== request.helper.cgroup_path) return unknown()
    if (exists(own)) {
      directory(own)
      if (flat(own + '/cgroup.events').get('populated') !== '0' || flat(own + '/cgroup.stat').get('nr_descendants') !== '0') return false
    }
    return true
  }

  private async retire(dispatch: Dispatch): Promise<void> {
    const original = dispatch.value, { request, helper_invocation_id } = original
    if (dispatch.value.phase !== 'confirmed' || !helper_invocation_id) return unknown()
    if (!this.collected(request)) {
      const facts = await this.unit(request.helper.unit)
      if (facts.get('InvocationID') !== helper_invocation_id || !this.finished(facts, request)) return unknown()
      await command('/usr/bin/systemctl', ['stop', request.helper.unit])
      if (facts.get('ActiveState') === 'failed') await command('/usr/bin/systemctl', ['reset-failed', request.helper.unit])
      const deadline = performance.now() + 5000
      while (!this.collected(request)) {
        if (performance.now() >= deadline) return unknown()
        await pause(50)
      }
    }
    await this.republishReceipt(dispatch)
    if (dispatch.value !== original) return unknown()
    this.save(dispatch, { ...original, phase: 'retired' })
  }

  private async republishRetiredReceipts(): Promise<void> {
    for (const dispatch of this.dispatches.values()) if (dispatch.value.phase === 'retired') await this.republishReceipt(dispatch)
  }

  /** Only the latest original request may move its finite, already produced receipt into Root's budget. */
  private async republishReceipt(dispatch: Dispatch): Promise<void> {
    const original = dispatch.value, request = original.request, id = baselineOf(request)
    if (!this.receiptCurrent(dispatch, original)) return
    const key = request.operation_id + ':' + original.helper_invocation_id
    if (this.republishedReceipts.get(id) === key) return
    let receipt: PrivateExecutionJournal<HelperResult>
    try {
      receipt = new PrivateExecutionJournal(this.state, transportPrefix(request) + '-result-' + id + '.json', 8192)
      const result = receipt.initial
      if (isPoolRequest(request)) this.poolResult(result as LinuxExecutionControlPoolResult, request)
      else if (request.kind === 'reclaim_control') this.controlResult(result as LinuxExecutionControlReclaimResult, request)
      else this.resultIdentity(result as LinuxExecutionResourceOperationResult, request)
      if (result.state === 'pending' || result.helper_invocation_id !== original.helper_invocation_id) return
    } catch { return } // Missing or unqualified original results confer no new authority.
    const helper = await this.unit(request.helper.unit)
    if (!this.receiptCurrent(dispatch, original)) return
    if (helper.get('LoadState') !== 'not-found' || helper.get('ActiveState') !== 'inactive' || helper.get('Transient') !== 'no'
      || helper.get('FragmentPath') !== '' || helper.get('ControlGroup') !== '' || helper.get('InvocationID') !== '' || helper.get('Job') !== '') return unknown()
    const parent = await this.unit(request.slot.parent.parent)
    if (!this.receiptCurrent(dispatch, original)) return
    this.transient(parent, request.slot.parent.parent)
    if (parent.get('ControlGroup') !== request.slot.parent.cgroup_path || parent.get('InvocationID') !== request.slot.identity.invocation_id
      || parent.get('Job') !== '') return
    if (this.republishedReceipts.get(id) === key) return
    try { receipt.republish() }
    catch { this.blocked = true;throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
    this.republishedReceipts.set(id, key)
  }

  private receiptCurrent(dispatch: Dispatch, original: HelperRecord): boolean {
    this.writable()
    const request = original.request, id = baselineOf(request), slot = request.slot
    if (dispatch.value !== original || this.dispatches.get(id) !== dispatch || !['confirmed', 'retired'].includes(original.phase)
      || !original.helper_invocation_id || !original.helper_exit || !original.observed_result || !this.collected(request)
      || read('/proc/sys/kernel/random/boot_id', 64) !== slot.identity.boot_id) return false
    const group = '/sys/fs/cgroup' + slot.parent.cgroup_path
    directory(group)
    if (fs.statSync(group, { bigint: true }).ino.toString() !== slot.identity.cgroup_inode) return false
    const kind = isPoolRequest(request) ? 'pool_control_dispatch' : request.kind === 'reclaim_control' ? 'control_dispatch' : 'work_dispatch'
    const persisted = this.store ? this.store.read(kind, id)
      : new PrivateExecutionJournal(this.state, this.filename(id, request.kind === 'reclaim_control'), 32768).initial
    if (!isDeepStrictEqual(persisted, original)) return false
    if (request.kind === 'reclaim_control') {
      const core = this.store ? this.store.read('core', id)
        : new PrivateExecutionJournal<LinuxExecutionManagedCoreRecord>(this.state, 'core-' + id + '.json', 16384).initial
      if (core?.phase !== 'idle') return false
      this.controlCurrent(request.slot)
      return true
    }
    if (isPoolRequest(request)) {
      if (!this.pool || !this.store || !isDeepStrictEqual(this.poolControls.get(id), slot)
        || !isDeepStrictEqual(this.store.read('pool_slot', id), slot) || !isDeepStrictEqual(this.store.read('pool_baseline', id), request.slot.baseline)) return false
      const occupants = this.pool.ledger.snapshot().leases.filter(row => row.baseline_id === id)
      if (occupants.length) {
        if (occupants.length !== 1 || occupants[0].kind !== 'control' || occupants[0].lease_id !== request.lease.lease_id) return false
        assertCurrentControlPoolLease(occupants[0], request.lease)
        const stored = this.store.read('pool_lease', request.lease.lease_id)
        if (!stored || stored.kind !== 'control') return false
        assertCurrentControlPoolLease(stored, request.lease)
      } else {
        if (this.store.read('pool_lease', request.lease.lease_id)) return false
        assertIdleExecutionControlRecord(this.store.read('core', id)!, { baseline_id: id, instance_id: request.lease.instance_id, uid: request.lease.uid })
        if (flat(group + '/cgroup.events').get('populated') !== '0' || flat(group + '/cgroup.stat').get('nr_descendants') !== '0') return false
      }
      return true
    }
    const work = request.slot, current = this.slots.snapshot().slots.find(row => row.baseline_id === id)
    if (!current || current.instance_id !== request.slot.instance_id || !isDeepStrictEqual(current.parent, slot.parent)
      || !isDeepStrictEqual(current.identity, slot.identity)) return false
    if (current.lease && !isDeepStrictEqual({ ...current.lease, state: work.lease!.state, resource_floor: work.lease!.resource_floor }, work.lease)) return false
    if (!this.poolWorks.has(id)) return current.lease !== null
    if (!this.pool || !this.store || !request.pool_lease || !isDeepStrictEqual(this.store.read('pool_slot', id), this.poolWorks.get(id))
      || !isDeepStrictEqual(this.store.read('pool_baseline', id), this.poolWorks.get(id)!.baseline)) return false
    const occupants = this.pool.ledger.snapshot().leases.filter(row => row.baseline_id === id)
    if (occupants.length) {
      if (occupants.length !== 1 || !isDeepStrictEqual(occupants[0], request.pool_lease)
        || !isDeepStrictEqual(this.store.read('pool_lease', request.pool_lease.lease_id), request.pool_lease)) return false
      this.workPoolCurrent(request)
    } else {
      const domain = this.store.read('domain', work.lease!.domain_id)
      if (original.observed_result.state !== 'sealed' || !domain || domain.state !== 'stopped'
        || domain.commitment_id !== work.lease!.commitment_id || domain.execution_id !== work.lease!.execution_id
        || !isDeepStrictEqual(domain.owner, work.lease!.owner) || this.store.read('commitment', work.lease!.commitment_id)
        || this.pool.ledger.snapshot().commitments.some(row => row.commitment_id === work.lease!.commitment_id)
        || this.store.read('pool_lease', request.pool_lease.lease_id)
        || flat(group + '/cgroup.events').get('populated') !== '0' || flat(group + '/cgroup.stat').get('nr_descendants') !== '0') return false
    }
    return true
  }

  private async unit(name: string): Promise<Map<string, string>> {
    const properties = ['Id', 'LoadState', 'Transient', 'FragmentPath', 'ControlGroup', 'InvocationID', 'Job', 'ActiveState', 'SubState',
      'MemoryMax', 'MemorySwapMax', 'TasksMax', 'Description']
    if (name.endsWith('.service')) properties.push('Type', 'RemainAfterExit', 'Restart', 'ExecMainCode', 'ExecMainStatus', 'ExecMainPID', 'Result')
    const output = await command('/usr/bin/systemctl', ['show', ...properties.map(name => '--property=' + name), name])
    const values = new Map<string, string>()
    for (const line of output.split('\n')) {
      const at = line.indexOf('='), key = line.slice(0, at)
      if (at < 1 || values.has(key) || !properties.includes(key)) return unknown()
      values.set(key, line.slice(at + 1))
    }
    if (values.size !== properties.length || values.get('Id') !== name) return unknown()
    return values
  }
  private transient(facts: Map<string, string>, unit: string): void {
    const file = '/run/systemd/transient/' + unit
    if (facts.get('LoadState') !== 'loaded' || facts.get('Transient') !== 'yes' || facts.get('FragmentPath') !== file) return unknown()
    directory(path.dirname(file))
    const info = fs.lstatSync(file)
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022 || info.nlink !== 1 || info.size > 16384
      || exists('/run/systemd/system.control/' + unit + '.d')) return unknown()
  }
  private limits(group: string, memory: number, pids: number, nano: number): void {
    const file = '/sys/fs/cgroup' + group
    if (!path.isAbsolute(group) || path.normalize(group) !== group || group === '/') return unknown()
    directory(file)
    if (numeric(file + '/memory.max') !== memory || read(file + '/memory.swap.max', 128) !== '0' || numeric(file + '/pids.max') !== pids) return unknown()
    const cpu = read(file + '/cpu.max', 128).split(' ')
    if (cpu.length !== 2 || !cpu.every(value => /^[1-9][0-9]*$/.test(value)) || BigInt(cpu[0]) * 1000000000n !== BigInt(nano) * BigInt(cpu[1])) return unknown()
  }
  private collected(request: HelperRequest): boolean {
    const unit = request.helper.unit
    return !exists('/sys/fs/cgroup' + request.helper.cgroup_path) && !exists('/run/systemd/transient/' + unit)
      && !exists('/run/systemd/transient/' + unit + '.d') && !exists('/run/systemd/system.control/' + unit + '.d')
  }
  private current(record: ExecutionDomainRecord, request: LinuxExecutionResourceOperationRequest): void {
    const slot = this.slots.lookup(record)
    if (!slot?.lease) return unknown()
    if (slot.lease.state === 'unknown') slot.lease.state = request.slot.lease!.state
    if (!isDeepStrictEqual(slot, request.slot)) return unknown()
    this.workPoolCurrent(request)
  }
  private captureWorkPoolLease(record: ExecutionDomainRecord, previous: Dispatch<LinuxExecutionResourceOperationRecord> | undefined): ExecutionWorkPoolLease {
    const current = this.pool!.ledger.snapshot().leases.find(row => row.kind === 'work' && row.domain_id === record.domain_id)
    if (current?.kind === 'work') return structuredClone(current)
    const request = previous?.value.request
    if (!request?.pool_lease || previous!.value.phase !== 'retired' || request.slot.lease?.domain_id !== record.domain_id) return unknown()
    return copyWorkPoolOperationLease(request)
  }
  private workPoolCurrent(request: LinuxExecutionResourceOperationRequest): void {
    const configured = this.poolWorks.get(request.slot.baseline_id)
    if (!configured && !request.pool_lease) return
    if (!configured || !request.pool_lease || !this.store || !this.pool
      || !isDeepStrictEqual(this.store.read('pool_slot', request.slot.baseline_id), configured)
      || !isDeepStrictEqual(this.store.read('pool_baseline', request.slot.baseline_id), configured.baseline)) return unknown()
    assertExecutionWorkPoolOperation(request, configured, this.pool.ledger.snapshot().leases,
      this.store.read('commitment', request.slot.lease!.commitment_id), this.store.read('domain', request.slot.lease!.domain_id))
  }
  private objectInventory(): void {
    const baselines = this.pool?.ledger.snapshot().pool_baselines ?? []
    const pooledWork = baselines.filter(row => row.kind === 'work'), ids = new Set(pooledWork.map(row => row.baseline_id))
    this.objects?.inventory(this.slots.snapshot().slots.filter(slot => !ids.has(slot.baseline_id)).length + pooledWork.length,
      this.controls.size + baselines.filter(row => row.kind === 'control').length, this.policy.max_in_flight)
  }
  private resultIdentity(value: LinuxExecutionResourceOperationResult, request: LinuxExecutionResourceOperationRequest): void {
    if (!value || Object.keys(value).sort().join(',') !== 'baseline_id,helper_invocation_id,lease_id,memory_current_bytes,operation_id,resource_floor,state,version'
      || value.version !== 1 || value.operation_id !== request.operation_id || value.baseline_id !== request.slot.baseline_id
      || value.lease_id !== request.slot.lease!.lease_id || !['pending', 'active', 'reclaiming', 'sealed', 'unknown'].includes(value.state)
      || value.helper_invocation_id !== null && !/^[a-f0-9]{32}$/.test(value.helper_invocation_id)) return unknown()
    if (value.state === 'pending' || value.state === 'unknown') {
      if (value.memory_current_bytes !== null || value.resource_floor !== null) return unknown()
      return
    }
    if (!Number.isSafeInteger(value.memory_current_bytes) || value.memory_current_bytes! < 0
      || value.state === 'active' && request.kind !== 'activate' || value.state !== 'active' && request.kind !== 'reclaim') return unknown()
    if (value.state !== 'sealed') {
      if (value.resource_floor !== null) return unknown()
      return
    }
    if (!value.resource_floor) return unknown()
    const slot = request.slot, floor = copyResourceFloor(value.resource_floor, { baseline_id: slot.baseline_id,
      resources: { memory_bytes: slot.parent.memory_bytes, pids: slot.parent.pids } })
    if (floor.lease_id !== slot.lease!.lease_id || !isDeepStrictEqual(floor.identity, slot.identity)
      || value.memory_current_bytes !== floor.memory_current_bytes) return unknown()
  }
  private controlResult(value: LinuxExecutionControlReclaimResult, request: LinuxExecutionControlReclaimRequest): void {
    if (!value || Object.keys(value).sort().join(',') !== 'baseline_id,helper_invocation_id,memory_current_bytes,operation_id,state,version'
      || value.version !== 1 || value.operation_id !== request.operation_id || value.baseline_id !== request.slot.baseline_id
      || !['pending', 'ready', 'reclaiming', 'unknown'].includes(value.state)
      || value.helper_invocation_id !== null && !/^[a-f0-9]{32}$/.test(value.helper_invocation_id)) return unknown()
    if (value.state === 'pending' || value.state === 'unknown') {
      if (value.memory_current_bytes !== null) return unknown()
    } else if (!Number.isSafeInteger(value.memory_current_bytes) || value.memory_current_bytes! < 0
      || value.state === 'ready' && value.memory_current_bytes! > request.slot.parent.memory_bytes) return unknown()
  }
  private validateControlRecord(value: LinuxExecutionControlReclaimRecord, slot: LinuxExecutionControlSlot): void {
    if (!value || Object.keys(value).sort().join(',') !== 'helper_exit,helper_invocation_id,observed_result,phase,request,version' || value.version !== 1
      || !['prepared', 'dispatching', 'confirmed', 'retired'].includes(value.phase)) return unknown()
    const r = value.request, unit = r && 'crabot-resource-' + r.operation_id?.replace(/-/g, '') + '.service'
    if (!r || Object.keys(r).sort().join(',') !== 'helper,kind,operation_id,slot,version' || r.version !== 1 || r.kind !== 'reclaim_control'
      || !controlUuid(r.operation_id) || !isDeepStrictEqual(r.slot, slot)
      || !isDeepStrictEqual(r.helper, { ...this.policy.budget, unit, cgroup_path: this.policy.parent.cgroup_path + '/' + unit })) return unknown()
    if ((value.phase === 'confirmed' || value.phase === 'retired') && value.helper_invocation_id !== null) {
      const exit = value.helper_exit
      if (!/^[a-f0-9]{32}$/.test(value.helper_invocation_id) || !exit || Object.keys(exit).sort().join(',') !== 'code,result,status'
        || ![1, 2, 3].includes(exit.code) || !Number.isInteger(exit.status) || exit.status < 0 || exit.status > 255 || !serviceResults.includes(exit.result)
        || !value.observed_result) return unknown()
      this.controlResult(value.observed_result, r)
      if (value.observed_result.helper_invocation_id !== value.helper_invocation_id || !['ready', 'reclaiming'].includes(value.observed_result.state)) return unknown()
    } else if (value.helper_invocation_id !== null || value.helper_exit !== null || value.observed_result !== null
      || value.phase === 'confirmed') return unknown()
  }
  private controlDispatch(baseline: string): Dispatch<LinuxExecutionControlReclaimRecord> | undefined {
    const dispatch = this.dispatches.get(baseline)
    if (dispatch && dispatch.value.request.kind !== 'reclaim_control') return unknown()
    return dispatch as Dispatch<LinuxExecutionControlReclaimRecord> | undefined
  }
  private poolDispatch(baseline: string): Dispatch<LinuxExecutionControlPoolRecord> | undefined {
    const dispatch = this.dispatches.get(baseline)
    if (dispatch && !isPoolRequest(dispatch.value.request)) return unknown()
    return dispatch as Dispatch<LinuxExecutionControlPoolRecord> | undefined
  }
  private poolResult(value: LinuxExecutionControlPoolResult, request: LinuxExecutionControlPoolRequest): void {
    if (!value || Object.keys(value).sort().join(',') !== 'baseline_id,helper_invocation_id,lease_id,memory_current_bytes,operation_id,state,version'
      || value.version !== 1 || value.operation_id !== request.operation_id || value.baseline_id !== request.lease.baseline_id
      || value.lease_id !== request.lease.lease_id || !['pending', 'unknown', 'active', 'parked', 'reclaiming'].includes(value.state)
      || value.helper_invocation_id !== null && !/^[a-f0-9]{32}$/.test(value.helper_invocation_id)) return unknown()
    if (value.state === 'pending' || value.state === 'unknown') {
      if (value.memory_current_bytes !== null) return unknown()
    } else if (!Number.isSafeInteger(value.memory_current_bytes) || value.memory_current_bytes! < 0
      || value.state === 'active' && request.kind !== 'activate_control'
      || ['parked', 'reclaiming'].includes(value.state) && request.kind !== 'park_control'
      || value.state === 'parked' && value.memory_current_bytes! > request.slot.parent.memory_bytes) return unknown()
  }
  private validatePoolRecord(value: LinuxExecutionControlPoolRecord, slot: LinuxExecutionControlPoolSlot): void {
    if (!value || Object.keys(value).sort().join(',') !== 'helper_exit,helper_invocation_id,observed_result,phase,request,version'
      || value.version !== 1 || !['prepared', 'dispatching', 'confirmed', 'retired'].includes(value.phase)) return unknown()
    const r = value.request
    if (!r || Object.keys(r).sort().join(',') !== 'helper,kind,lease,operation_id,slot,version' || r.version !== 1
      || !controlUuid(r.operation_id) || !isPoolRequest(r) || !isDeepStrictEqual(copyLinuxExecutionControlPoolSlot(r.slot), slot)) return unknown()
    const lease = copyControlPoolLease(r.lease), b = slot.baseline, unit = 'crabot-resource-' + r.operation_id.replace(/-/g, '') + '.service'
    if (lease.state === 'reserved' || lease.baseline_id !== b.baseline_id || lease.pool_id !== b.pool_id || lease.slot_id !== b.slot_id
      || lease.boot_id !== slot.identity.boot_id || !isDeepStrictEqual(r.helper, { ...this.policy.budget, unit, cgroup_path: this.policy.parent.cgroup_path + '/' + unit })) return unknown()
    const unstarted = value.phase === 'retired' && value.helper_invocation_id === null && value.helper_exit === null && value.observed_result === null
    if ((value.phase === 'confirmed' || value.phase === 'retired') && !unstarted) {
      const exit = value.helper_exit
      if (!/^[a-f0-9]{32}$/.test(value.helper_invocation_id ?? '') || !exit || Object.keys(exit).sort().join(',') !== 'code,result,status'
        || ![1, 2, 3].includes(exit.code) || !Number.isInteger(exit.status) || exit.status < 0 || exit.status > 255
        || !serviceResults.includes(exit.result) || !value.observed_result) return unknown()
      this.poolResult(value.observed_result, r)
      if (value.observed_result.helper_invocation_id !== value.helper_invocation_id || value.observed_result.state === 'pending') return unknown()
    } else if (value.helper_invocation_id !== null || value.helper_exit !== null || value.observed_result !== null) return unknown()
  }
  private validateRecord(value: LinuxExecutionResourceOperationRecord, slot: LinuxExecutionResourceSlot): void {
    if (!value || Object.keys(value).sort().join(',') !== 'helper_exit,helper_invocation_id,observed_result,phase,request,version' || value.version !== 1
      || !['prepared', 'dispatching', 'confirmed', 'retired'].includes(value.phase)) return unknown()
    const request = value.request
    const pooled = this.poolWorks.get(slot.baseline_id)
    if (!request || Object.keys(request).sort().join(',') !== (pooled ? 'helper,kind,operation_id,pool_lease,slot,slots_max_bytes,version' : 'helper,kind,operation_id,slot,slots_max_bytes,version')
      || request.version !== 1 || !controlUuid(request.operation_id) || !['activate', 'reclaim'].includes(request.kind)
      || request.slots_max_bytes !== this.policy.slots_max_bytes || !request.slot?.lease
      || !(pooled ? isDeepStrictEqual(request.slot.parent, pooled.parent) && isDeepStrictEqual(request.slot.identity, pooled.identity)
        && request.slot.baseline_id === pooled.baseline.baseline_id
        : isDeepStrictEqual({ ...request.slot, lease: null }, { ...slot, lease: null }))) return unknown()
    if (pooled) copyWorkPoolOperationLease(request)
    const unit = 'crabot-resource-' + request.operation_id.replace(/-/g, '').toLowerCase() + '.service'
    if (!isDeepStrictEqual(request.helper, { ...this.policy.budget, unit, cgroup_path: this.policy.parent.cgroup_path + '/' + unit })) return unknown()
    const confirmed = value.phase === 'confirmed' || value.phase === 'retired'
    const unstarted = value.phase === 'retired' && value.helper_invocation_id === null && value.helper_exit === null && value.observed_result === null
    if (confirmed && !unstarted) {
      if (!/^[a-f0-9]{32}$/.test(value.helper_invocation_id ?? '') || !value.observed_result) return unknown()
      const exit = value.helper_exit
      if (!exit || Object.keys(exit).sort().join(',') !== 'code,result,status' || ![1, 2, 3].includes(exit.code)
        || !Number.isInteger(exit.status) || exit.status < 0 || exit.status > 255 || !serviceResults.includes(exit.result)) return unknown()
      this.resultIdentity(value.observed_result, request)
      if (value.observed_result.helper_invocation_id !== value.helper_invocation_id || !['active', 'reclaiming', 'sealed'].includes(value.observed_result.state)) return unknown()
    } else if (value.helper_invocation_id !== null || value.helper_exit !== null || value.observed_result !== null) return unknown()
  }
  private filename(baseline: string, control = false): string { return (control ? 'core' : 'slot') + '-dispatch-' + baseline + '.json' }
  private installation(): void {
    for (const [file, expected] of this.installed) {
      directory(path.dirname(file))
      const info = fs.lstatSync(file, { bigint: true })
      if (fs.realpathSync(file) !== file || !info.isFile() || info.uid !== 0n || info.mode & 0o022n || info.nlink !== 1n
        || fingerprint(info) !== expected) throw new ExecutionControlError('NOT_READY')
    }
  }
  private saveInitial<T extends HelperRecord>(baseline: string, value: T): Dispatch<T> {
    let dispatch = this.dispatches.get(baseline) as Dispatch<T> | undefined
    if (dispatch) this.save(dispatch, value)
    else {
      try {
        if (this.store) {
          const kind = isPoolRequest(value.request) ? 'pool_control_dispatch' : value.request.kind === 'reclaim_control' ? 'control_dispatch' : 'work_dispatch'
          this.store.commit([{ kind, key: baseline, before: null, after: value } as ExecutionPlatformStateChange])
          dispatch = { journal: new SqliteExecutionRecordJournal(this.store, kind, baseline), value } as Dispatch<T>
        } else {
          if (isPoolRequest(value.request)) return unknown()
          const file = this.filename(baseline, value.request.kind === 'reclaim_control')
          PrivateExecutionJournal.initialize(this.state, file, value)
          dispatch = { journal: new PrivateExecutionJournal(this.state, file, 32768), value }
        }
        this.dispatches.set(baseline, dispatch)
      } catch { this.blocked = true;throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
    }
    return dispatch!
  }
  private save<T extends HelperRecord>(dispatch: Dispatch<T>, value: T): void {
    if (isPoolRequest(value.request)) this.poolCurrent(value.request.slot, value.request.lease)
    try { dispatch.journal.write(value);dispatch.value = structuredClone(value) }
    catch { this.blocked = true;throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
  }
  private workDispatch(dispatch: Dispatch | undefined): Dispatch<LinuxExecutionResourceOperationRecord> | undefined {
    if (dispatch && (dispatch.value.request.kind === 'reclaim_control' || isPoolRequest(dispatch.value.request))) return unknown()
    return dispatch as Dispatch<LinuxExecutionResourceOperationRecord> | undefined
  }
  private assertHelperCapacity(): void {
    const occupied=new Set(this.preparingHelpers)
    for(const [id,item] of this.dispatches)if(item.value.phase!=='retired')occupied.add(id)
    if (occupied.size >= this.policy.max_in_flight) throw new ExecutionControlError('CAPACITY_WAIT')
  }
  private transport(file: string, value: unknown): void {
    try {
      if (exists(path.join(this.state, file))) new PrivateExecutionJournal(this.state, file, 8192).write(value)
      else {
        if (Buffer.byteLength(JSON.stringify(value) + '\n') > 8192) throw new Error('Resource helper request exceeds bound')
        PrivateExecutionJournal.initialize(this.state, file, value)
      }
    } catch { this.blocked = true;throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
  }
  private writable(): void { if (this.persistenceBlocked) throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
}
