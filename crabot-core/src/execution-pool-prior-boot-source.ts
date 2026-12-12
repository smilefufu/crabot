import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { isOriginalExecutionPoolAccount } from './execution-installed-pool-accounts.js'
import { readExecutionPoolBootStockSource } from './execution-pool-boot-source.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { LinuxExecutionPoolAccountPlan } from './execution-pool-account-types.js'
import type { ExecutionPoolInstancePriorBootSlotSource, ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'

type Store = Pick<ExecutionPlatformState, 'read' | 'list' | 'assertAvailable'>
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const sameRows = (a: unknown[], b: unknown[]) => a.length === b.length && a.every(row => b.some(other => isDeepStrictEqual(row, other)))

/** Read real SQL after the caller qualifies each original private inventory; this grants no Native, object or release authority. */
export function readExecutionPoolInstancePriorBootSource(store: Store, plan: LinuxExecutionPoolAccountPlan, boot: string,
  originals: readonly ExecutionPoolInstancePriorBootSlotSource[], node: string,
  helper: Parameters<typeof readExecutionPoolBootStockSource>[4]): ExecutionPoolInstancePriorBootSource {
  store.assertAvailable()
  try {
    const id = plan.instance_id, { uid, gid } = plan.account, provision = store.read('provision', id), instance = store.read('instance', id)
    if (!controlUuid(boot) || !Number.isSafeInteger(uid) || uid < 1 || uid > 0xfffffffe || !Number.isSafeInteger(gid) || gid < 0 || gid > 0xfffffffe
      || !plan.account.enabled || !isOriginalExecutionPoolAccount(plan, provision) || provision.phase !== 'prepared'
      || !isDeepStrictEqual(instance, { instance_id: id, limit: plan.limit }) || store.list('baseline').length || store.list('control_slot').length
      || store.list('provision').some(row => row.uid === uid && row.instance_id !== id)
      || !Array.isArray(originals) || !originals.length || originals.length > 401) return unknown()
    const ids = new Set<string>(), slots = structuredClone([...originals]).sort((a,b) => a.stock.baseline.baseline_id.localeCompare(b.stock.baseline.baseline_id))
    for (const row of slots) {
      const { stock, source } = row, lease = source.lease, metadata = source.work_slot, key = stock.baseline.baseline_id
      if (Object.keys(row).sort().join(',') !== 'source,stock' || ids.has(key) || stock.identity.boot_id !== boot
        || source.slot.identity.boot_id === boot
        || !isDeepStrictEqual(readExecutionPoolBootStockSource(store, stock, source.slot, node, helper), source)) return unknown()
      ids.add(key)
      if (lease) {
        if ((lease.kind === 'control' ? lease.instance_id : lease.owner.instance_id) !== id || lease.uid !== uid || lease.gid !== gid
          || lease.binding_sha256 !== provision.binding_sha256) return unknown()
      } else if (!metadata?.lease || metadata.instance_id !== id) return unknown()
      if (source.domain && source.domain.owner.instance_id !== id || source.commitment && source.commitment.owner.instance_id !== id
        || source.core && (source.core.instance_id !== id || source.core.uid !== uid)) return unknown()
    }
    const capturedLeases = slots.flatMap(row => row.source.lease ? [row.source.lease] : [])
    const ownLeases = store.list('pool_lease').filter(row => row.uid === uid || (row.kind === 'control' ? row.instance_id : row.owner.instance_id) === id)
    const work = slots.flatMap(row => row.source.work_slot?.lease ? [row.source.work_slot] : [])
    const domains = slots.flatMap(row => row.source.domain ? [row.source.domain] : [])
    const commitments = slots.flatMap(row => row.source.commitment ? [row.source.commitment] : [])
    if (capturedLeases.filter(row => row.kind === 'control').length > 1 || capturedLeases.filter(row => row.kind === 'work').length > 2
      || !sameRows(ownLeases, capturedLeases)
      || !sameRows(store.list('commitment').filter(row => row.owner.instance_id === id), commitments)
      || !sameRows(store.list('work_slot').filter(row => row.instance_id === id && row.lease !== null), work)
      || !sameRows(store.list('domain').filter(row => row.owner.instance_id === id && (row.state !== 'stopped'
        || commitments.some(c => c.commitment_id === row.commitment_id) || work.some(s => s.lease!.domain_id === row.domain_id))), domains)
      || store.list('core').some(row => row.instance_id === id && row.phase !== 'idle' && !slots.some(s => isDeepStrictEqual(s.source.core, row)))) return unknown()
    store.assertAvailable()
    return structuredClone({ version: 1, uid, gid, instance: instance!, provision, slots })
  } catch { store.assertAvailable();return unknown() }
}
