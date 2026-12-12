import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readExecutionBootHostAbsence } from './execution-boot-host-absence.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { readExecutionPriorBootSource } from './execution-prior-boot-source.js'
import type { readExecutionPriorBootObjects } from './execution-prior-boot-objects.js'

interface Input {
  source: Pick<ReturnType<typeof readExecutionPriorBootSource>, 'source_boot_id' | 'core' | 'control' | 'work_slots' | 'domains' | 'work_dispatches' | 'control_dispatch'>
  binding: ExecutionBootContext['binding']
  domains: Pick<Awaited<ReturnType<typeof readExecutionPriorBootObjects>>['domains'][number], 'domain_id' | 'limits'>[]
  helpers_parent: string
  native: { inspectProcess(pid: number): WorkerProcessIdentity | null }
  assertCurrent(): void
}

const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const canonical = (value: string) => typeof value === 'string' && value.startsWith('/') && value !== '/'
  && path.posix.normalize(value) === value && !/[\0\r\n]/.test(value)
/** Actual host observations only. It neither retires old helpers nor settles SQL or object deletion. */
export async function readExecutionPriorBootNativeExit(input: Input) {
  try {
    input.assertCurrent()
    const source = structuredClone(input.source), binding = structuredClone(input.binding), domains = structuredClone(input.domains)
    assertExecutionInstallBinding(binding)
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
      || !controlUuid(source.source_boot_id) || source.source_boot_id === binding.boot_id
      || source.control.identity.boot_id !== source.source_boot_id || source.core.instance_id !== source.control.instance_id
      || source.core.uid !== source.control.uid || source.work_slots.length > 64 || source.domains.length > source.work_slots.length
      || domains.length !== source.domains.length || new Set(domains.map(row => row.domain_id)).size !== domains.length
      || input.helpers_parent !== '/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice') return unknown()
    const units = new Map<string, string>()
    const add = (unit: string, group: string) => {
      if (!/^[A-Za-z0-9_-]{1,220}\.(slice|service)$/.test(unit) || !canonical(group) || path.posix.basename(group) !== unit
        || units.has(unit)) return unknown()
      units.set(unit, group)
    }
    add(source.control.parent.parent, source.control.parent.cgroup_path)
    for (const slot of source.work_slots) {
      if (slot.instance_id !== source.control.instance_id || slot.identity.boot_id !== source.source_boot_id) return unknown()
      add(slot.parent.parent, slot.parent.cgroup_path)
    }
    if (source.core.launch) {
      const launch = source.core.launch
      if (launch.unit !== 'crabot-core-' + launch.startup_id.replace(/-/g, '') + '.service'
        || launch.parent_identity.boot_id !== source.source_boot_id || !isDeepStrictEqual(launch.parent, source.control.parent)) return unknown()
      add(launch.unit, launch.parent.cgroup_path + '/' + launch.unit)
    } else if (source.core.phase !== 'idle') return unknown()
    const runtime = source.domains.map(row => {
      if (!controlUuid(row.domain_id) || row.owner.instance_id !== source.control.instance_id) return unknown()
      const original = domains.find(item => item.domain_id === row.domain_id)
      if (!original) return unknown()
      const limit = original.limits
      if (!source.work_slots.some(slot => path.posix.dirname(limit.domain.cgroup_path) === slot.parent.cgroup_path)
        || !limit.domain.parent.endsWith('-' + row.domain_id.replace(/-/g, '') + '.slice')
        || path.posix.dirname(limit.work.cgroup_path) !== limit.domain.cgroup_path
        || path.posix.dirname(limit.auxiliary.cgroup_path) !== limit.domain.cgroup_path) return unknown()
      for (const role of [limit.domain, limit.work, limit.auxiliary]) add(role.parent, role.cgroup_path)
      return '/run/crabot-execution-domains/' + row.domain_id
    }).sort()
    const helpers = [...source.work_dispatches, ...(source.control_dispatch ? [source.control_dispatch] : [])]
    for (const helper of helpers) {
      const request = helper.request, unit = 'crabot-resource-' + request.operation_id.replace(/-/g, '') + '.service'
      if (!controlUuid(request.operation_id) || request.helper.unit !== unit || request.helper.cgroup_path !== input.helpers_parent + '/' + unit) return unknown()
      add(unit, request.helper.cgroup_path)
    }
    if (source.core.birth && source.core.birth.identity.boot_id !== source.source_boot_id) return unknown()
    const facts = await readExecutionBootHostAbsence({source_boot_id:source.source_boot_id,binding,
      groups:[...units].map(([unit,cgroup_path])=>({unit,cgroup_path})),runtime,controller:source.core.birth?.controller ?? null,
      native:input.native,assertCurrent:input.assertCurrent})
    return {source_boot_id:facts.source_boot_id,boot_id:facts.boot_id,original_core:source.core,
      absent_cgroups:facts.absent_cgroups,absent_runtime:facts.absent_runtime,units:facts.units,mountinfo_sha256:facts.mountinfo_sha256}
  } catch {
    input.assertCurrent()
    return unknown()
  }
}
