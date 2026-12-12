import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { executionPriorBootRemovalTargets, removeExecutionPriorBootObjects, type ExecutionPriorBootRemovalTarget } from './execution-prior-boot-removal.js'
import { verifyExecutionPoolPriorBootSavedPlans, observeExecutionPoolPriorBootSettledObjects } from './execution-pool-prior-boot-objects.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'

type OriginalInput = Parameters<typeof verifyExecutionPoolPriorBootSavedPlans>[0]
type Objects = Parameters<typeof verifyExecutionPoolPriorBootSavedPlans>[1]
interface Input extends OriginalInput {
  original: Objects
  targets: readonly ExecutionPriorBootRemovalTarget[]
  platform: Pick<ExecutionOpenSandboxClient, 'containers' | 'sandboxContainers' | 'container' | 'removeStoppedContainer'>
  persist(targets: readonly ExecutionPriorBootRemovalTarget[]): true
}
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
function parts(input: Pick<Input, 'source' | 'original' | 'context'>) {
  const { source, original, context } = input, seen = new Set<string>()
  if (!Array.isArray(original.domains) || original.domains.length > 201) return unknown()
  return original.domains.map(part => {
    const row = source.slots.find(r => r.stock.baseline.baseline_id === part.baseline_id), domain = row?.source.domain
    const captured = part.objects.domains[0]
    if (!row || !domain || seen.has(part.baseline_id) || part.source_boot_id !== row.source.slot.identity.boot_id
      || part.objects.boot_inventory_sha256 !== original.boot_inventory_sha256 || part.objects.domains.length !== 1 || !captured
      || captured.domain_id !== domain.domain_id || captured.receipt.sandbox_id !== domain.sandbox_id && domain.sandbox_id !== null
      || captured.creation.execution_id !== domain.execution_id || captured.creation.commitment_id !== domain.commitment_id
      || !isDeepStrictEqual(captured.creation.owner, domain.owner)) return unknown()
    seen.add(part.baseline_id)
    const scope = { instance_id: source.instance.instance_id, uid: source.uid, gid: source.gid,
      source_boot_id: part.source_boot_id, core_id: context.binding.core_id }
    return { part, scope, targets: executionPriorBootRemovalTargets(scope, part.objects) }
  })
}

/** Exact original full IDs only. Shape validation grants no Native/SQL/owner or effect authority. */
export function executionPoolPriorBootRemovalTargets(input: Pick<Input, 'source' | 'original' | 'context'>): ExecutionPriorBootRemovalTarget[] {
  try {
    const targets = parts(input).flatMap(p => p.targets)
    if (new Set(targets.map(p => p.container_id)).size !== targets.length) return unknown()
    return targets
  } catch { return unknown() }
}

/** Pool object scope only. The caller owns the durable single-UID intent and must qualify Host/current stock before effects and credit return. */
export async function removeExecutionPoolPriorBootObjects(input: Input): Promise<ExecutionPriorBootRemovalTarget[]> {
  try {
    const source = structuredClone(input.source), original = structuredClone(input.original), owned = { ...input, source, original }
    let targets = structuredClone([...input.targets])
    const expected = executionPoolPriorBootRemovalTargets(owned)
    if (!isDeepStrictEqual(targets.map(p => ({ ...p, state: 'pending' })), expected)
      || targets.some(p => !['pending', 'dispatching', 'absent'].includes(p.state))) return unknown()
    const current = () => { input.assertCurrent();verifyExecutionPoolPriorBootSavedPlans(owned, original) }
    current();await observeExecutionPoolPriorBootSettledObjects(owned, original);current()
    for (const { part, scope } of parts(owned)) {
      await removeExecutionPriorBootObjects({ scope, original: part.objects, platform: input.platform,
        targets: targets.filter(p => p.domain_id === part.objects.domains[0].domain_id), assertCurrent: current,
        persist: changed => {
          current()
          const next = targets.map(row => structuredClone(changed.find(p => p.container_id === row.container_id) ?? row))
          const result: unknown = input.persist(structuredClone(next))
          if (result !== true) {
            if (result && typeof (result as PromiseLike<unknown>).then === 'function') void Promise.resolve(result).catch(() => {})
            return unknown()
          }
          current();targets = next;return true
        } })
      current()
    }
    await observeExecutionPoolPriorBootSettledObjects(owned, original);current()
    return targets
  } catch { input.assertCurrent();return unknown() }
}
