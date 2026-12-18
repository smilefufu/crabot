// Authority for a selected installation's active legacy conversion.
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import cliLocation from './cli-location.cjs'
import { readSystemBootId } from './system-context.mjs'
import { hasStoppedSystemConversionSources, validateSystemConversionPlan } from './system-conversion.mjs'
import { SystemOperationStore } from './system-operation.mjs'
import { systemError } from './system-registry.mjs'

export function readSystemConversionStage(registry, root, stage, uid) {
  root = path.resolve(root)
  const reject = () => { throw systemError('无法核验当前转换作业的保护阶段及目标身份。请用 sudo crabot system status 核对并继续原作业。', 'CRABOT_SYSTEM_CONVERSION_UNVERIFIED') }
  const store = new SystemOperationStore(registry), current = store.maintenance(), boot = readSystemBootId()
  if (!boot || current?.operation !== 'conversion' || current.phase !== 'running' || current.boot_id !== boot
    || current.stage !== stage || current.current_uid !== uid) reject()
  const record = store.read(store.file(current.id), true)
  if (!record || record.phase !== 'running' || record.boot_id !== boot || record.recovery?.id !== current.recovery_id) reject()
  const plan = validateSystemConversionPlan(record.plan), progress = record.progress
  if (plan.id !== current.id || progress?.id !== plan.id || progress.phase !== 'running' || progress.kind !== 'conversion'
    || progress.stage !== stage || progress.current_uid !== uid || !hasStoppedSystemConversionSources(plan, progress)
    || !isDeepStrictEqual(plan.instances.map(({ entry }) => entry.uid), current.targets)) reject()
  const installation = cliLocation.assertSelectedCli(root)
  if (installation?.scope !== 'system' || installation.id !== plan.target.id || installation.root !== plan.install_root
    || installation.coreRoot !== root) reject()
  return { current, record, progress, plan }
}
