import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import { hasExecutionInstanceProvisionShape } from './execution-platform-state-types.js'
import { parseLinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import { copyExecutionPoolBootSource } from './execution-pool-boot-source.js'
import { copyLinuxExecutionPoolSlot } from './execution-resource-pool-slot.js'
import { executionPoolBootExitScope } from './execution-pool-boot-native-exit.js'
import { readExecutionBootHostRemainderAbsence } from './execution-boot-host-absence.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionPoolInstancePriorBootSource, ExecutionPoolInstancePriorBootNativeExit } from './execution-pool-prior-boot-types.js'

type Slot = ExecutionPoolInstancePriorBootSource['slots'][number]
interface DomainScope {
  baseline_id: string
  domain_id: string
  limits: { domain: ExecutionBackendRoleLimit; work: ExecutionBackendRoleLimit; auxiliary: ExecutionBackendRoleLimit }
}
interface Input extends Pick<Parameters<typeof readExecutionBootHostRemainderAbsence>[0], 'binding' | 'native' | 'assertCurrent'> {
  source: ExecutionPoolInstancePriorBootSource
  profile_bytes: Buffer
  node: string
  helper: Parameters<typeof copyExecutionPoolBootSource>[2]
  domains: readonly DomainScope[]
  /** Installed Root observes the original stock definition, real B, limits, empty tree and no jobs; never an employee assertion. */
  observeStock(slot: LinuxExecutionResourcePoolSlot, assertCurrent: () => void): Promise<LinuxExecutionResourceIdentity>
}
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const closed = (value: unknown, keys: string) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === keys

/** Scope projection only. Caller qualifies the real graph and private original material; this proves no exit. */
export function executionPoolPriorBootExitScope(row: Slot, domain?: DomainScope) {
  const original = row.source, root = original.slot.parent, scope = executionPoolBootExitScope(original)
  scope.groups = scope.groups.filter(group => group.cgroup_path !== root.cgroup_path)
  if (!original.domain) { if (domain) return unknown();return scope }
  const unstarted = original.commitment?.state === 'reserved' && !original.work_slot?.lease
  if (unstarted) { if (domain) return unknown();return scope }
  if (!domain || !closed(domain, 'baseline_id,domain_id,limits') || domain.baseline_id !== row.stock.baseline.baseline_id
    || domain.domain_id !== original.domain.domain_id || !closed(domain.limits, 'auxiliary,domain,work')) return unknown()
  const { domain: aggregate, work, auxiliary } = domain.limits, resources = original.slot.baseline.commitment_resources
  for (const role of [aggregate, work, auxiliary]) {
    if (!closed(role, 'cgroup_path,memory_bytes,nano_cpus,parent,pids')
      || ![role.memory_bytes, role.nano_cpus, role.pids].every(value => Number.isSafeInteger(value) && value > 0)
      || path.posix.basename(role.cgroup_path) !== role.parent) return unknown()
  }
  if (aggregate.cgroup_path !== root.cgroup_path + '/' + aggregate.parent
    || !aggregate.parent.endsWith('-' + domain.domain_id.replace(/-/g, '') + '.slice')
    || work.parent !== aggregate.parent.replace(/\.slice$/, '-work.slice') || auxiliary.parent !== aggregate.parent.replace(/\.slice$/, '-auxiliary.slice')
    || path.posix.dirname(work.cgroup_path) !== aggregate.cgroup_path || path.posix.dirname(auxiliary.cgroup_path) !== aggregate.cgroup_path
    || aggregate.memory_bytes !== resources.memory_bytes || aggregate.pids !== resources.pids || aggregate.nano_cpus > root.nano_cpus
    || aggregate.memory_bytes !== work.memory_bytes + auxiliary.memory_bytes || aggregate.pids !== work.pids + auxiliary.pids
    || aggregate.nano_cpus !== work.nano_cpus + auxiliary.nano_cpus) return unknown()
  for (const role of [aggregate, work, auxiliary]) scope.groups.push({ unit: role.parent, cgroup_path: role.cgroup_path })
  return scope
}

/** Fresh original remainder plus current B observations only. No lifecycle effect, object deletion, SQL mutation or credit return. */
export async function readExecutionPoolPriorBootNativeExit(input: Input): Promise<ExecutionPoolInstancePriorBootNativeExit> {
  try {
    input.assertCurrent()
    const source = structuredClone(input.source), binding = structuredClone(input.binding), domains = structuredClone([...input.domains])
    assertExecutionInstallBinding(binding)
    if (!Buffer.isBuffer(input.profile_bytes) || input.profile_bytes.length > 32768) return unknown()
    const profileBytes = Buffer.from(input.profile_bytes), profile = parseLinuxExecutionInstalledProfile(JSON.parse(profileBytes.toString('utf8')))
    if (createHash('sha256').update(profileBytes).digest('hex') !== binding.profile_sha256) return unknown()
    const id = source.instance.instance_id, provision = source.provision
    if (!closed(source, 'gid,instance,provision,slots,uid,version') || source.version !== 1 || !/^[a-f0-9]{64}$/.test(id)
      || !hasExecutionInstanceProvisionShape(provision) || provision.version !== 1 || !controlUuid(provision.operation_id) || provision.phase !== 'prepared'
      || provision.instance_id !== id || provision.uid !== source.uid || !/^[a-f0-9]{64}$/.test(provision.binding_sha256)
      || provision.profile_sha256 !== createHash('sha256').update(JSON.stringify(profile)).digest('hex')
      || !Number.isSafeInteger(source.uid) || source.uid < 1 || source.uid > 0xfffffffe
      || !Number.isSafeInteger(source.gid) || source.gid < 0 || source.gid > 0xfffffffe
      || !Array.isArray(source.slots) || !source.slots.length || source.slots.length > 401 || domains.length > 201
      || new Set(domains.map(d => d.baseline_id)).size !== domains.length) return unknown()
    const required = source.slots.filter(row => row.source.domain && row.source.commitment?.state !== 'reserved').map(row => row.stock.baseline.baseline_id)
    if (required.length !== domains.length || domains.some(d => !required.includes(d.baseline_id))) return unknown()
    const scopes = source.slots.map((row, index) => {
      const original = copyExecutionPoolBootSource(row.source, input.node, input.helper), stock = copyLinuxExecutionPoolSlot(row.stock), lease = original.lease
      if (!closed(row, 'source,stock') || stock.identity.boot_id !== binding.boot_id || original.slot.identity.boot_id === binding.boot_id
        || !isDeepStrictEqual({ ...original.slot, identity: stock.identity }, stock)
        || index > 0 && source.slots[index - 1].stock.baseline.baseline_id >= stock.baseline.baseline_id
        || lease && ((lease.kind === 'control' ? lease.instance_id : lease.owner.instance_id) !== id
          || lease.uid !== source.uid || lease.gid !== source.gid || lease.binding_sha256 !== provision.binding_sha256)
        || !lease && (!original.work_slot?.lease || original.work_slot.instance_id !== id)) return unknown()
      return { row, scope: executionPoolPriorBootExitScope({ stock, source: original }, domains.find(d => d.baseline_id === stock.baseline.baseline_id)) }
    })
    const slots: ExecutionPoolInstancePriorBootNativeExit['slots'] = []
    const stock = async (row: Slot) => {
      input.assertCurrent()
      const observed = await input.observeStock(structuredClone(row.stock), input.assertCurrent);input.assertCurrent()
      if (!isDeepStrictEqual(observed, row.stock.identity)) return unknown()
      return structuredClone(observed)
    }
    for (const { row, scope } of scopes) {
      await stock(row)
      const host = await readExecutionBootHostRemainderAbsence({ ...scope, source_boot_id: row.source.slot.identity.boot_id,
        binding, native: input.native, assertCurrent: input.assertCurrent })
      input.assertCurrent()
      const identity = await stock(row)
      slots.push({ baseline_id: row.stock.baseline.baseline_id, identity, host })
    }
    input.assertCurrent()
    return { source_sha256: createHash('sha256').update(JSON.stringify(source)).digest('hex'), binding, slots }
  } catch { input.assertCurrent();return unknown() }
}
