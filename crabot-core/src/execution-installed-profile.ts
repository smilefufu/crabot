import type { ExecutionResourceVector } from './execution-resource-types.js'
import type { LinuxExecutionControlBudget } from './execution-managed-core-types.js'
import type { LinuxExecutionResourceHelper } from './execution-opensandbox-types.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'
import type { ExecutionControlLimits } from './execution-control-server.js'
import type { LinuxExecutionProfile } from './execution-linux-resources.js'

export function isQualifiedLinuxExecutionArchitecture(arch: NodeJS.Architecture): boolean {
  return arch === 'arm64' || arch === 'x64'
}

/** Canonical fields: protocol-execution-control §1.6. Sealed data only; no host paths or programs. */
export type LinuxExecutionPlatformServiceRole = 'control' | 'anchor' | 'engine' | 'server' | 'uplink'
export interface ExecutionAdmissionProfile { total: number; per_instance: number; wait_ms: number }
export interface ExecutionServiceWireProfile { control: ExecutionControlLimits; startup: ExecutionControlLimits }
export interface LinuxExecutionInstalledProfile {
  version: 1
  arch: 'arm64' | 'amd64'
  image: string
  capacity: ExecutionResourceVector
  platform: LinuxExecutionControlBudget
  infrastructure: LinuxExecutionControlBudget
  helpers: LinuxExecutionControlBudget
  work_parent: LinuxExecutionControlBudget
  core_budget: LinuxExecutionControlBudget
  work_baseline: ExecutionResourceVector
  work_slots_per_instance: number
  sandbox_infrastructure: LinuxExecutionControlBudget
  services: Record<LinuxExecutionPlatformServiceRole, LinuxExecutionControlBudget>
  helper_budget: Omit<LinuxExecutionResourceHelper, 'unit' | 'cgroup_path'>
  helper_concurrency: number
  slots_max_bytes: number
  core_wait_ms: number
  state_limits: ExecutionPlatformStoreLimits
  admission: ExecutionAdmissionProfile
  wire: ExecutionServiceWireProfile
  workload: LinuxExecutionProfile
}
const invalid = (): never => { throw Object.assign(new Error('固定执行容量 profile 无法核验，请使用已资格的匹配完整发行修复。'), { code: 'CRABOT_EXECUTION_PROFILE_UNVERIFIED' }) }
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0
function keys(v: unknown, names: string): void {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== names) invalid()
}
function budget(v: LinuxExecutionControlBudget): void {
  keys(v, 'memory_bytes,nano_cpus,pids')
  if (!Object.values(v).every(positive) || v.nano_cpus < 10000000 || v.nano_cpus % 10000) invalid()
}
function wire(v: ExecutionControlLimits): void {
  keys(v, 'connections,connectionsPerUid,frameBytes,idleMs,inFlight,inFlightPerConnection,inFlightPerUid,pendingBytes,requestMs,requestsPerSecond,requestsPerUidSecond')
  if (!Object.values(v).every(positive) || v.connections > 4096 || v.connectionsPerUid > v.connections || v.inFlight > 4096
    || v.inFlightPerUid > v.inFlight || v.inFlightPerConnection > v.inFlightPerUid || v.frameBytes > 1048576
    || v.pendingBytes < v.frameBytes + 4 || v.pendingBytes > 8388608 || v.requestMs > 120000 || v.idleMs > 3600000) invalid()
}

export function parseLinuxExecutionInstalledProfile(input: unknown): LinuxExecutionInstalledProfile {
  keys(input, 'admission,arch,capacity,core_budget,core_wait_ms,helper_budget,helper_concurrency,helpers,image,infrastructure,platform,sandbox_infrastructure,services,slots_max_bytes,state_limits,version,wire,work_baseline,work_parent,work_slots_per_instance,workload')
  const v = input as LinuxExecutionInstalledProfile
  if (v.version !== 1 || !['arm64', 'amd64'].includes(v.arch) || !/^sha256:[a-f0-9]{64}$/.test(v.image)) invalid()
  keys(v.capacity, 'memory_bytes,pids');if (!Object.values(v.capacity).every(positive)) invalid()
  for (const b of [v.platform, v.infrastructure, v.helpers, v.work_parent, v.sandbox_infrastructure, v.core_budget]) budget(b)
  keys(v.work_baseline, 'memory_bytes,pids')
  if (!Object.values(v.work_baseline).every(positive) || !positive(v.work_slots_per_instance) || v.work_slots_per_instance > 64) invalid()
  keys(v.services, 'anchor,control,engine,server,uplink')
  for (const b of Object.values(v.services)) budget(b)
  for (const field of ['memory_bytes', 'pids'] as const) {
    const shared = v.infrastructure[field] + v.helpers[field] + v.services.anchor[field] + v.services.uplink[field]
    if (!Number.isSafeInteger(shared) || shared + v.capacity[field] > v.platform[field]
      || v.services.control[field] + v.services.engine[field] + v.services.server[field] > v.infrastructure[field]
      || v.work_parent[field] + v.core_budget[field] > v.capacity[field]
      || v.work_baseline[field] * v.work_slots_per_instance > v.work_parent[field]) invalid()
  }
  keys(v.helper_budget, 'memory_bytes,nano_cpus,pids,timeout_ms')
  budget({ memory_bytes: v.helper_budget.memory_bytes, nano_cpus: v.helper_budget.nano_cpus, pids: v.helper_budget.pids })
  if (!positive(v.helper_budget.timeout_ms) || v.helper_budget.timeout_ms > 30000 || !positive(v.helper_concurrency) || v.helper_concurrency > 256
    || v.helper_budget.memory_bytes * v.helper_concurrency > v.helpers.memory_bytes || v.helper_budget.pids * v.helper_concurrency > v.helpers.pids
    || v.helper_budget.nano_cpus * v.helper_concurrency > v.helpers.nano_cpus
    || !positive(v.slots_max_bytes) || v.slots_max_bytes > 8388608 || !positive(v.core_wait_ms) || v.core_wait_ms > 90000) invalid()
  keys(v.state_limits, 'busy_ms,cache_bytes,database_bytes,journal_bytes,record_bytes,records,transaction_bytes,transaction_records')
  const s = v.state_limits
  if (!Object.values(s).every(positive) || s.database_bytes < 12288 || s.database_bytes > 67108864 || s.database_bytes % 4096
    || s.journal_bytes < s.database_bytes || s.journal_bytes > 134217728 || s.record_bytes > 32768 || s.records > 65536
    || s.transaction_records > s.records || s.transaction_bytes < s.record_bytes || s.transaction_bytes > 8388608
    || s.cache_bytes < 1024 || s.cache_bytes > 8388608 || s.cache_bytes % 1024 || s.busy_ms > 5000) invalid()
  keys(v.admission, 'per_instance,total,wait_ms')
  if (!Object.values(v.admission).every(positive) || v.admission.total > 4096 || v.admission.per_instance > v.admission.total || v.admission.wait_ms > 90000) invalid()
  keys(v.wire, 'control,startup');wire(v.wire.control);wire(v.wire.startup)
  // One workload channel can have input, output and a fresh proof in flight together.
  if (v.wire.control.inFlightPerConnection < 3) invalid()
  if (v.wire.startup.inFlight < 2 || v.wire.startup.inFlightPerUid < 2
    || v.wire.startup.connections < v.wire.startup.inFlight || v.wire.startup.connectionsPerUid < v.wire.startup.inFlightPerUid) invalid()
  keys(v.workload, 'auxiliary,runtime_bytes,work');budget(v.workload.work);budget(v.workload.auxiliary)
  if (!positive(v.workload.runtime_bytes) || v.workload.runtime_bytes > v.workload.auxiliary.memory_bytes) invalid()
  for (const field of ['memory_bytes', 'pids'] as const) {
    const demand = v.workload.work[field] + v.workload.auxiliary[field] + v.work_baseline[field] * v.work_slots_per_instance
    if (!Number.isSafeInteger(demand) || demand > v.work_parent[field]) invalid()
  }
  if (v.workload.work.nano_cpus % 10000000 || v.workload.auxiliary.nano_cpus % 10000000
    || v.workload.work.nano_cpus + v.workload.auxiliary.nano_cpus > v.work_parent.nano_cpus) invalid()
  return structuredClone(v)
}
