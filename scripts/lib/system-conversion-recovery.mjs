// Continue from verified source snapshots and the original target stages.
import { advanceSystemConversionProtection, completeSystemConversionAccount,
  hasStoppedSystemConversionSources, validateSystemConversionPlan } from './system-conversion.mjs'
import { systemError } from './system-registry.mjs'
const fail = () => { throw systemError('旧转换的退出、备份或当前阶段尚未核实，需专用阶段核对；未重放未知动作。', 'CRABOT_SYSTEM_CONVERSION_RECOVERY_REQUIRED') }
const protectionFlags = ['migration_dispatched', 'migrated', 'registration_dispatched', 'registered',
  'configure_dispatched', 'configured', 'provision_dispatched', 'provisioned']
export function systemConversionRecoveryOptions(plan, prior) {
  validateSystemConversionPlan(plan)
  if (prior?.schema_version !== 1 || prior.kind !== 'conversion' || prior.id !== plan.id
    || !['running', 'interrupted', 'completed'].includes(prior.phase) || !hasStoppedSystemConversionSources(plan, prior)) fail()
  const protectedTarget = prior.target_platform !== undefined
  if (protectedTarget && !['pending', 'prepare_dispatched', 'ready'].includes(prior.target_platform)) fail()
  let canCancel = !protectedTarget || prior.target_platform === 'ready'
  for (let index = 0; index < plan.instances.length; index++) {
    const { observation } = plan.instances[index], row = prior.results[index]
    const dataReady = row.migration_dispatched === true && row.migrated === true && row.registration_dispatched === true
      && row.registered === true && row.configured === true
    const inconsistentProtection = protectedTarget && (
      protectionFlags.some(flag => row[flag] !== undefined && typeof row[flag] !== 'boolean')
      || row.migration_dispatched && prior.target_platform !== 'ready'
      || row.migrated && row.migration_dispatched !== true
      || row.registration_dispatched && !row.migrated || row.registered && !row.registration_dispatched
      || row.configure_dispatched && !row.registered || row.configured && !row.configure_dispatched
      || row.provision_dispatched && !dataReady || row.provisioned && !row.provision_dispatched
      || row.start_dispatched && !row.provisioned)
    if (row.originally_running !== (observation.runtime_state === 'running')
      || typeof row.resume_required !== 'boolean' || row.resume_required && !row.originally_running
      || row.originally_running && row.stop_dispatched !== true
      || !protectedTarget && !dataReady || inconsistentProtection
      || row.start_dispatched !== undefined && typeof row.start_dispatched !== 'boolean' || row.started !== undefined && typeof row.started !== 'boolean'
      || row.started === true && row.start_dispatched !== true
      || !['pending', 'unknown', 'healthy', 'kept_stopped', 'observed_running', 'observed_stopped'].includes(row.state)) fail()
    if (protectedTarget && (!dataReady || row.provisioned !== true)) canCancel = false
  }
  return { continue: true, cancel: canCancel }
}
function targetObservation(plan, value) {
  if (!value || value.maintenance || !(value.state === 'stopped' && value.generation === null
    || value.state === 'running' && value.ready === true && value.core_id === plan.target.id && value.core_version === plan.target.version
      && typeof value.generation === 'string' && value.generation.length > 0 && value.generation.length < 256)) {
    throw systemError('目标实例、版本或数据维护状态尚未核实，未重发启动。', 'CRABOT_SYSTEM_RECOVERY_UNKNOWN')
  }
  return value
}
export async function executeSystemConversionRecovery(plan, prior, { mode, operations }) {
  const options = systemConversionRecoveryOptions(plan, prior)
  if (!['continue', 'cancel'].includes(mode) || !options[mode] || typeof operations.verify !== 'function'
    || typeof operations.verifyTargetData !== 'function' || typeof operations.observeTarget !== 'function' || typeof operations.startTarget !== 'function' || typeof operations.save !== 'function') fail()
  const result = { ...structuredClone(prior), phase: 'running', recovery_mode: mode, stage: 'target_recovery_observing',
    results: prior.results.map(row => ({ ...structuredClone(row), state: 'pending' })) }
  delete result.allow_start; delete result.current_uid; delete result.error; delete result.exit_code
  const save = async () => {
    try { await operations.save(structuredClone(result)) }
    catch { throw systemError('恢复进度无法写入，未继续派发，保护和原记录已保留。', 'CRABOT_SYSTEM_JOURNAL_FAILED') }
  }
  const stage = async (name, uid) => { result.stage = name; result.current_uid = uid; delete result.allow_start; await save() }
  await save()
  const protectedTarget = result.target_platform !== undefined
  if (protectedTarget) {
    try {
      await operations.verify()
      await advanceSystemConversionProtection(result, operations, stage, { recovering: true })
    } catch (error) {
      if (error.code === 'CRABOT_SYSTEM_JOURNAL_FAILED') throw error
      result.phase = 'interrupted'; result.exit_code = 1
      result.error = { code: error.code ?? 'CRABOT_SYSTEM_RECOVERY_UNKNOWN', message: error.message }
      await save(); return result
    }
  }
  for (let index = 0; index < plan.instances.length; index++) {
    const { entry } = plan.instances[index], row = result.results[index], previous = prior.results[index]
    delete row.error; delete row.message; delete row.cancelled; delete row.original_action_unknown
    try {
      await stage('target_recovery_observing', entry.uid)
      await operations.verify()
      if (!protectedTarget || previous.migrated) {
        const data = await operations.verifyTargetData(entry)
        if (!data || Object.keys(data).length !== 2 || data.verified !== true || data.service_started !== false) {
          throw systemError('目标实例的数据和备份尚未核实，未派发启动。', 'CRABOT_SYSTEM_RECOVERY_UNKNOWN')
        }
      }
      if (protectedTarget && mode === 'continue') await completeSystemConversionAccount(row, entry, operations, stage, save)
      const current = targetObservation(plan, await operations.observeTarget(entry))
      if (previous.start_dispatched && !previous.started) {
        row.original_action_unknown = true
        row.message = '已核对当前状态，原启动回执未知；未重放。'
      }
      const unissued = previous.resume_required && !previous.start_dispatched && !previous.started
      if (mode === 'continue' && unissued && current.state === 'stopped') {
        row.start_dispatched = true; await stage('target_start_dispatched', entry.uid)
        result.allow_start = { uid: entry.uid, core_id: plan.target.id }; await save()
        await operations.verify()
        const started = await operations.startTarget(entry, current)
        const observed = targetObservation(plan, await operations.observeTarget(entry))
        if (started?.state !== 'started' || observed.state !== 'running' || observed.generation !== started.generation) {
          throw systemError('本次目标启动及健康回执尚未一致，未重试。', 'CRABOT_SYSTEM_RECOVERY_UNKNOWN')
        }
        row.state = 'healthy'; row.started = true; row.generation = started.generation
      } else {
        row.state = 'observed_' + current.state; row.generation = current.generation
        if (mode === 'cancel' && unissued && current.state === 'stopped') { row.cancelled = true; row.message = '已取消尚未派发的启动，保留已完成迁移和停止状态。' }
      }
    } catch (error) {
      if (error.code === 'CRABOT_SYSTEM_JOURNAL_FAILED') throw error
      row.state = 'unknown'; row.error = { code: error.code ?? 'CRABOT_SYSTEM_RECOVERY_UNKNOWN', message: error.message }
    }
    delete result.allow_start; await save()
  }
  delete result.current_uid
  try { await operations.verify(); result.phase = 'completed' }
  catch (error) { result.phase = 'interrupted'; result.error = { code: error.code ?? 'CRABOT_SYSTEM_RECOVERY_UNKNOWN', message: error.message } }
  result.exit_code = result.phase === 'interrupted' || result.results.some(row => row.state === 'unknown' || row.original_action_unknown || row.cancelled) ? 1 : 0
  await save(); return result
}
