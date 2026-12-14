import path from 'node:path'
import { createHash } from 'node:crypto'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import { hasExecutionInstanceProvisionShape, type ExecutionInstanceProvision } from './execution-platform-state-types.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'

const unavailable = (): never => { throw new ExecutionControlError('NOT_READY') }
const uidValue = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 0xfffffffe
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

type PreparationStore = Pick<ExecutionPlatformState, 'assertAvailable' | 'list'>

function preparationTarget(store: PreparationStore, uid: number, dataDir: string): string {
  if (!uidValue(uid) || typeof dataDir !== 'string' || dataDir === '/' || dataDir !== path.resolve(dataDir)) unavailable()
  store.assertAvailable()
  return createHash('sha256').update(uid + '\0' + dataDir).digest('hex')
}

function validProvision(row: ExecutionInstanceProvision): boolean {
  return !!row && hasExecutionInstanceProvisionShape(row) && row.version === 1 && controlUuid(row.operation_id)
    && uidValue(row.uid) && hash(row.instance_id) && hash(row.binding_sha256) && hash(row.profile_sha256)
    && ['reserved', 'preparing', 'prepared', 'unknown'].includes(row.phase)
}

/** The preparation writer excludes new births. An unresolved original birth can outlive that writer. */
export function assertLinuxUserPreparationCoreStopped(store: PreparationStore, uid: number, dataDir: string): void {
  const id = preparationTarget(store, uid, dataDir)
  const matches = (row: { uid: number; instance_id: string }) => row.uid === uid || row.instance_id === id
  const provisions = store.list('provision').filter(matches)
  const slots = store.list('control_slot').filter(matches)
  const cores = store.list('core').filter(matches)
  const [provision] = provisions
  if (provisions.length > 1 || provision && (!validProvision(provision) || provision.instance_id !== id || provision.uid !== uid)) unavailable()
  if (provision?.phase === 'prepared') {
    const [slot] = slots, [core] = cores
    if (slots.length !== 1 || cores.length !== 1 || slot.uid !== uid || slot.instance_id !== id || !controlUuid(slot.baseline_id)
      || Object.keys(core).sort().join(',') !== 'baseline_id,birth,instance_id,launch,phase,uid,version'
      || core.version !== 1 || core.uid !== uid || core.instance_id !== id || core.baseline_id !== slot.baseline_id
      || core.phase !== 'idle' || core.launch !== null || core.birth !== null) unavailable()
  } else if (slots.length || cores.length) unavailable()
  store.assertAvailable()
}

/** Fresh registration only. Original Root rows are observed, never repaired, retired or released. */
export function assertNoLinuxUserPlatformRecords(store: PreparationStore, uid: number, dataDir: string): void {
  const target = preparationTarget(store, uid, dataDir)
  const owners = new Map<string, number>()
  for (const row of store.list('provision')) {
    if (!validProvision(row) || row.uid === uid || row.instance_id === target || owners.has(row.instance_id)) unavailable()
    owners.set(row.instance_id, row.uid)
  }
  const instances = store.list('instance')
  if (instances.length !== owners.size || new Set(instances.map(row => row.instance_id)).size !== instances.length) unavailable()
  for (const kind of ['instance', 'baseline', 'commitment', 'domain', 'work_slot', 'control_slot', 'core', 'work_dispatch', 'control_dispatch'] as const) {
    for (const original of kind === 'instance' ? instances : store.list(kind)) {
      const row = original as unknown as Record<string, any>
      if (!row || typeof row !== 'object') unavailable()
      const slot = kind === 'work_dispatch' || kind === 'control_dispatch' ? row.request?.slot : row
      const id = kind === 'commitment' || kind === 'domain' ? row.owner?.instance_id : slot?.instance_id
      if (!hash(id) || id === target || !owners.has(id)) unavailable()
      if (['core', 'control_slot', 'control_dispatch'].includes(kind)
        && (!uidValue(slot.uid) || slot.uid !== owners.get(id) || slot.uid === uid)) unavailable()
    }
  }
  store.assertAvailable()
}
