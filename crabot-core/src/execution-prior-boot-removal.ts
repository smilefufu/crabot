import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { readExecutionPriorBootObjectFacts, type readExecutionPriorBootObjects } from './execution-prior-boot-objects.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'

export interface ExecutionPriorBootRemovalTarget {
  domain_id: string
  container_id: string
  state: 'pending' | 'dispatching' | 'absent'
}
interface Input {
  scope: { instance_id: string; uid: number; gid: number; source_boot_id: string; core_id: string }
  original: Awaited<ReturnType<typeof readExecutionPriorBootObjects>>
  targets: readonly ExecutionPriorBootRemovalTarget[]
  platform: Pick<ExecutionOpenSandboxClient, 'containers' | 'sandboxContainers' | 'container' | 'removeStoppedContainer'>
  /** The sole Root writer persists these targets in the same bounded original intent before returning true. */
  persist(targets: readonly ExecutionPriorBootRemovalTarget[]): true
  assertCurrent(): void
}
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const keys = (value: unknown, expected: string) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === expected

function listing(values: unknown[]): string[] {
  if (!Array.isArray(values) || values.length > 2) return unknown()
  const ids = values.map(value => (value as { Id?: unknown } | null)?.Id)
  if (!ids.every(hash) || new Set(ids).size !== ids.length) return unknown()
  return ids.sort()
}

function originalObjects(scope: Input['scope'], original: Input['original']) {
  if (!hash(scope.instance_id) || !hash(scope.core_id) || !controlUuid(scope.source_boot_id)
    || !Number.isSafeInteger(scope.uid) || scope.uid < 1 || scope.uid > 0xfffffffe
    || !Number.isSafeInteger(scope.gid) || scope.gid < 0 || scope.gid > 0xfffffffe
    || !hash(original.boot_inventory_sha256) || original.domains.length > 64
    || new Set(original.domains.map(row => row.domain_id)).size !== original.domains.length) return unknown()
  const expected = new Map<string, { domain_id: string; facts: ReturnType<typeof readExecutionPriorBootObjectFacts> | null; initiallyAbsent:boolean }>()
  for (const domain of original.domains) {
    const c = domain.creation, r = domain.receipt
    if (!controlUuid(domain.domain_id) || c.version !== 2 || c.phase !== 'dispatching' || c.domain_id !== domain.domain_id
      || c.owner.instance_id !== scope.instance_id || c.backend.boot_id !== scope.source_boot_id || c.backend.core_id !== scope.core_id
      || !hash(domain.plan_sha256) || !hash(domain.objects_sha256) || c.plan_sha256 !== domain.plan_sha256 || r.plan_sha256 !== c.plan_sha256
      || r.version !== 1 || r.state !== 'created' || !controlUuid(r.sandbox_id) || r.domain_id !== c.domain_id
      || r.execution_id !== c.execution_id || r.commitment_id !== c.commitment_id || !isDeepStrictEqual(r.owner, c.owner)
      || !isDeepStrictEqual(r.backend, c.backend) || !Array.isArray(domain.objects) || domain.objects.length > 2) return unknown()
    const deletion=domain.deletion_source
    if(deletion&&(!keys(deletion,'backend,commitment_id,create_receipt_sha256,domain_id,execution_id,objects,owner,plan_sha256,sandbox_id,version')
      ||deletion.version!==1||deletion.domain_id!==domain.domain_id||!isDeepStrictEqual(deletion.owner,c.owner)
      ||deletion.execution_id!==c.execution_id||deletion.commitment_id!==c.commitment_id||deletion.plan_sha256!==c.plan_sha256
      ||!isDeepStrictEqual(deletion.backend,c.backend)||deletion.sandbox_id!==r.sandbox_id
      ||deletion.create_receipt_sha256!==createHash('sha256').update(JSON.stringify(r)+'\n').digest('hex')
      ||!Array.isArray(deletion.objects)||deletion.objects.length!==2||deletion.objects[0].id>=deletion.objects[1].id))return unknown()
    const identities=deletion?.objects??domain.objects
    if(identities.length!==2||new Set(domain.objects.map(row=>row.id)).size!==domain.objects.length
      ||domain.objects.some(row=>!identities.some(identity=>identity.id===row.id)))return unknown()
    const roles = new Set<string>()
    for (const identity of identities) {
      const facts=domain.objects.find(row=>row.id===identity.id)??null
      if(deletion&&facts) {
        const {state:_,...observedIdentity}=facts
        if(!isDeepStrictEqual(observedIdentity,identity))return unknown()
      }
      const labels = identity.labels, sidecar = labels['opensandbox.io/egress-sidecar-for'], role = sidecar ? 'auxiliary' : 'work'
      const limit = domain.limits[role], state = facts?.state, host = identity.host
      if (!hash(identity.id) || expected.has(identity.id) || roles.has(role) || typeof identity.user !== 'string'
        || !sidecar && identity.user !== scope.uid + ':' + scope.gid
        || labels['crabot.domain_id'] !== domain.domain_id || labels['crabot.instance_id'] !== scope.instance_id
        || labels['crabot.runtime_id'] !== c.owner.runtime_id || labels['crabot.commitment_id'] !== c.commitment_id
        || labels['crabot.plan_sha256'] !== c.plan_sha256 || (sidecar ?? labels['opensandbox.io/id']) !== r.sandbox_id
        || typeof identity.image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(identity.image)
        || state&&(['Running', 'Paused', 'Restarting', 'Dead'].some(key => state[key] !== false) || state.Pid !== 0
        || !['created', 'exited'].includes(state.Status as string)) || host.Privileged !== false
        || !['', 'no'].includes(host.RestartPolicy.Name as string) || host.RestartPolicy.MaximumRetryCount !== 0
        || ![limit.memory_bytes, limit.nano_cpus, limit.pids].every(value => Number.isSafeInteger(value) && value > 0)
        || host.CgroupParent !== limit.parent || host.Memory !== limit.memory_bytes || host.MemorySwap !== limit.memory_bytes
        || host.NanoCpus !== limit.nano_cpus || host.PidsLimit !== limit.pids) return unknown()
      roles.add(role);expected.set(identity.id, { domain_id: domain.domain_id, facts,initiallyAbsent:facts===null })
    }
  }
  return expected
}

/** Pure original-proof validation; this neither records dispatch nor proves an object has disappeared. */
export function executionPriorBootRemovalTargets(scope: Input['scope'], original: Input['original']): ExecutionPriorBootRemovalTarget[] {
  try { return [...originalObjects(scope, original)].map(([container_id, value]) => ({ container_id, domain_id: value.domain_id, state: 'pending' })) }
  catch { return unknown() }
}

/** Exact original container removal only; Core/native exit, SQL proof and accounting remain with Root. */
export async function removeExecutionPriorBootObjects(input: Input): Promise<ExecutionPriorBootRemovalTarget[]> {
  try {
    input.assertCurrent()
    const scope = structuredClone(input.scope), original = structuredClone(input.original)
    let targets = structuredClone([...input.targets])
    const expected = originalObjects(scope, original)
    if (targets.length !== expected.size || new Set(targets.map(row => row.container_id)).size !== targets.length
      || targets.some(row => !keys(row, 'container_id,domain_id,state') || !['pending', 'dispatching', 'absent'].includes(row.state)
        || expected.get(row.container_id)?.domain_id !== row.domain_id)) return unknown()
    for (const domain of original.domains) {
      const labelled = listing(await input.platform.containers(domain.domain_id));input.assertCurrent()
      const sandbox = listing(await input.platform.sandboxContainers(domain.receipt.sandbox_id));input.assertCurrent()
      const sameDomain = targets.filter(row => row.domain_id === domain.domain_id)
      const allowed = sameDomain.filter(row => row.state !== 'absent').map(row => row.container_id)
      if (!isDeepStrictEqual(labelled, sandbox) || labelled.some(id => !allowed.includes(id))
        || sameDomain.some(row => row.state === 'pending' && !labelled.includes(row.container_id)&&!expected.get(row.container_id)!.initiallyAbsent)) return unknown()
    }
    const checkpoint = (id: string, state: ExecutionPriorBootRemovalTarget['state']) => {
      input.assertCurrent()
      const next = targets.map(row => row.container_id === id ? { ...row, state } : { ...row })
      const result: unknown = input.persist(structuredClone(next))
      if (result !== true) {
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') void Promise.resolve(result).catch(() => {})
        return unknown()
      }
      input.assertCurrent();targets = next
    }
    const inspect = async (id: string) => { const value = await input.platform.container(id);input.assertCurrent();return value }
    for (const target of targets) {
      input.assertCurrent()
      // Persist this original target check before its fresh observation, keeping the existing durable state sequence.
      if(target.state==='pending'&&expected.get(target.container_id)!.initiallyAbsent)checkpoint(target.container_id,'dispatching')
      const value = await inspect(target.container_id)
      if (target.state === 'absent') { if (value !== null) return unknown();continue }
      if (value === null) {
        if (target.state !== 'dispatching'&&!expected.get(target.container_id)!.initiallyAbsent) return unknown()
        checkpoint(target.container_id, 'absent');continue
      }
      const before = expected.get(target.container_id)!.facts
      if(!before)return unknown()
      if (!isDeepStrictEqual(readExecutionPriorBootObjectFacts(value, target.container_id), before)) return unknown()
      if (target.state === 'pending') checkpoint(target.container_id, 'dispatching')
      input.assertCurrent()
      try { await input.platform.removeStoppedContainer(target.container_id) }
      catch { input.assertCurrent() }
      input.assertCurrent()
      if (await inspect(target.container_id) !== null) return unknown()
      checkpoint(target.container_id, 'absent')
    }
    for (const domain of original.domains) {
      if (listing(await input.platform.containers(domain.domain_id)).length !== 0) return unknown()
      input.assertCurrent()
      if (listing(await input.platform.sandboxContainers(domain.receipt.sandbox_id)).length !== 0) return unknown()
      input.assertCurrent()
    }
    return structuredClone(targets)
  } catch {
    input.assertCurrent()
    return unknown()
  }
}
