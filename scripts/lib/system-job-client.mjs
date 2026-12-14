// CLI attachment is optional; the administrator job runs in its own system unit.
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { verifyRootExecutable } from './system-user.mjs'
import { systemError } from './system-registry.mjs'
const execute = promisify(execFile)
const options = { env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' }, cwd: '/', timeout: 15_000, maxBuffer: 65536 }
export function systemOperationStage(stage) {
  const labels = { batch_dispatched: '按原计划处理实例', stopping: '核对停止集合', stop_dispatched: '停止实例', snapshot_dispatched: '备份配置和数据库',
    snapshot_ready: '备份已验证', selection_dispatched: '切换共享核心', target_selected: '共享核心已切换',
    platform_preflight: '核对源和目标执行保护', platform_source_stop_dispatched: '核实源保护平台退出', platform_source_stopped: '源保护平台已退出',
    platform_target_prepare_dispatched: '准备并验证目标执行保护', platform_target_prepared: '目标设施已准备',
    platform_target_start_dispatched: '启动目标执行控制服务', platform_target_ready: '目标执行保护已核验',
    platform_target_boot_recovery: '核验目标平台的本次开机恢复',
    target_platform_preflight: '核对首次保护准备条件', target_platform_prepare_dispatched: '准备并核验首次执行保护',
    target_platform_ready: '首次执行保护已核验', target_provision_dispatched: '核验本人开通设施', target_provision_ready: '本人开通已核验',
    migration_dispatched: '迁移本人数据', migration_completed: '本人数据迁移完成', target_start_dispatched: '恢复原运行实例',
    source_preparation_cancel_dispatched: '撤销未改数据的准备', source_start_dispatched: '恢复原版本实例', selection_unsettled: '共享切换结果待核对' }
  return labels[stage] ?? '核验实例状态'
}
export async function submitSystemOperation(plan, { root, store, recoveryId, log = console.log, run = execute }) {
  if (!recoveryId) await store.prepare(plan)
  const node = verifyRootExecutable(path.join(root, '.product-runtime/node/bin/node'))
  const job = verifyRootExecutable(path.join(root, 'scripts/system-job.mjs'))
  const unit = recoveryId ? 'crabot-recovery-' + recoveryId : 'crabot-operation-' + plan.id
  await run('/usr/bin/systemd-run', ['--quiet', '--unit=' + unit, '--service-type=exec',
    '--property=WorkingDirectory=/', '--property=Restart=no', '--property=TasksAccounting=yes', node, job, plan.id, ...(recoveryId ? [recoveryId] : [])], options)
  log('已提交作业 ' + plan.id + '；SSH断开后继续，可运行sudo crabot system status查看。')
  const coordinatorStopped = async () => {
    let state
    try {
      state = await run('/usr/bin/systemctl', ['show', unit, '--property=ActiveState', '--value'], options)
    } catch (error) {
      if (error instanceof Error) {
        error.message = '无法从 systemd 查询作业 ' + plan.id + ' 的进度，作业仍可能在运行。'
          + '请运行 sudo crabot system status，按此编号核对作业结果和各实例状态。确认前不要重复提交。'
      }
      throw error
    }
    return ['failed', 'inactive'].includes(state.stdout.trim())
  }
  const displayed = new Map()
  let lastStage
  for (;;) {
    const current = store.read(store.file(plan.id), true), progress = current.progress
    const stage = progress && String(progress.current_uid ?? '') + ':' + String(progress.stage ?? '')
    const platformStage = progress?.stage?.startsWith('target_platform_')
      || progress?.platform_handoff && progress.stage?.startsWith('platform_')
    if (progress?.current_uid && stage !== lastStage) {
      const user = (plan.instances ?? plan.items).find(item => item.entry.uid === progress.current_uid)?.entry.user
      log('正在处理 ' + user + '：' + systemOperationStage(progress.stage))
    } else if (platformStage && stage !== lastStage) {
      log(systemOperationStage(progress.stage))
    }
    lastStage = stage
    for (const row of progress?.results ?? []) {
      if (row.state === 'pending') continue
      const summary = row.state + (row.message || row.error?.message ? '：' + (row.message ?? row.error.message) : '')
      if (displayed.get(row.uid) !== summary) { log(row.user + '\t' + summary); displayed.set(row.uid, summary) }
    }
    if (current.phase === 'completed' || current.phase === 'interrupted') {
      let completed
      try { completed = store.completion(plan.id) }
      catch (error) {
        if (error.code !== 'CRABOT_SYSTEM_JOURNAL_FAILED') throw error
        // The coordinator publishes the private result before the public fence.
        if (!await coordinatorStopped()) {
          await new Promise(resolve => setTimeout(resolve, 500)); continue
        }
        completed = store.completion(plan.id)
      }
      log('作业' + (current.phase === 'completed' ? '结束' : '中断，保留维护保护') + '：' + progress.results.length + '个实例。')
      if (progress.error) log(progress.error.message)
      return completed.exit_code ?? 1
    }
    if (await coordinatorStopped()) throw systemError('协调作业已停止，结果需要核对；维护记录保留，请运行system status，不自动重试。', 'CRABOT_SYSTEM_OPERATION_INTERRUPTED')
    await new Promise(resolve => setTimeout(resolve, 500))
  }
}
