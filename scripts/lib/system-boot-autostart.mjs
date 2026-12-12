// The Root boot sequence shares the administrator's OS lock; it never claims an intent here.
import { acquireExistingCliLock, releaseCliLock } from './cli-lock.mjs'
import { readSystemBootId } from './system-context.mjs'
import { SystemOperationStore } from './system-operation.mjs'
import { SystemRegistry, systemError } from './system-registry.mjs'

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
const uid = value => Number.isSafeInteger(value) && value > 0 && value <= 0xfffffffe
const invalid = () => { throw systemError('本次开机与管理员维护记录无法对应，请用 sudo crabot system status 核对；未认领自启。') }

function excludedTargets(store, bootId) {
  const maintenance = store.maintenance()
  if (!maintenance) return new Set()
  const record = store.read(store.file(maintenance.id), true), plan = record?.plan
  const items = plan?.instances ?? plan?.items
  if (!record || record.schema_version !== 1 || record.phase !== maintenance.phase || plan.id !== maintenance.id
    || !['start', 'stop', 'restart', 'upgrade', 'conversion'].includes(maintenance.operation)
    || maintenance.operation !== (plan.kind ?? plan.action) || !Array.isArray(items) || items.length > 200
    || !maintenance.targets.every(uid) || new Set(maintenance.targets).size !== maintenance.targets.length
    || JSON.stringify(items.map(item => item.entry?.uid)) !== JSON.stringify(maintenance.targets)
    || !maintenance.unsettled.every(value => uid(value) && maintenance.targets.includes(value))
    || new Set(maintenance.unsettled).size !== maintenance.unsettled.length) invalid()
  if (maintenance.phase !== 'completed') return new Set(maintenance.targets)
  const completion = store.completion(maintenance.id)
  if (!uuid(maintenance.boot_id) || record.boot_id !== maintenance.boot_id
    || completion?.phase !== 'completed' || completion.id !== maintenance.id || !Array.isArray(completion.results)
    || JSON.stringify(completion.results.map(item => item.uid)) !== JSON.stringify(maintenance.targets)) invalid()
  const unsettled = completion.results.filter(row => row.state === 'unknown' || row.code === 'CRABOT_SYSTEM_USER_UNKNOWN').map(row => row.uid)
  if (JSON.stringify(unsettled) !== JSON.stringify(maintenance.unsettled)) invalid()
  // A completed operation in this boot supersedes the old automatic selection, including stop.
  return new Set(maintenance.boot_id === bootId ? maintenance.targets : maintenance.unsettled)
}

/** Internal registry/readBootId seams are only for fixtures, never deployment configuration. */
export async function coordinateSystemBootAutostart(bootId, targets, assertCurrent, run,
  { registry = new SystemRegistry(), readBootId = readSystemBootId } = {}) {
  const current = () => {
    assertCurrent();registry.authority()
    if (!uuid(bootId) || readBootId() !== bootId) invalid()
  }
  current()
  if (!targets().length) return
  const lock = await acquireExistingCliLock(registry.directory, 'system-boot-autostart', 5000)
  try {
    current()
    const excluded = excludedTargets(new SystemOperationStore(registry), bootId)
    const accounts = registry.read(), selected = targets()
    if (!Array.isArray(selected) || selected.length > 200 || !selected.every(uid)
      || new Set(selected).size !== selected.length) invalid()
    const eligible = selected.filter(value => !excluded.has(value)
      && accounts.some(entry => entry.uid === value && entry.enabled && entry.autostart))
    current()
    if (eligible.length) await run(eligible)
  } finally { releaseCliLock(lock) }
}
