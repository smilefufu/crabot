import path from 'node:path'
import { createHash } from 'node:crypto'
import { readSystemInitialPassword } from './lib/system-password.mjs'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { parseSystemArguments } from './lib/system-arguments.mjs'
import { SystemRegistry, systemError } from './lib/system-registry.mjs'
import { SystemOperationStore } from './lib/system-operation.mjs'
import { planSystemBatch, requireBatchConfirmation } from './lib/system-batch.mjs'
import { runSystemUser, verifyRootExecutable } from './lib/system-user.mjs'
import { installSystemUserService, ensureSystemUserManager, systemdAvailable } from './lib/system-service.mjs'
import cliLocation from './lib/cli-location.cjs'
import { recoverSystemOperation } from './lib/system-recovery-cli.mjs'
import { submitSystemOperation, systemOperationStage } from './lib/system-job-client.mjs'
import { prepareSystemExecutionInstance, recoverSystemExecutionInstance } from './lib/system-execution-control.mjs'
import { acquireExistingCliLock, releaseCliLock } from './lib/cli-lock.mjs'
import { readSystemBootId } from './lib/system-context.mjs'
import { sharedExecutionFailureDiagnostic } from './lib/execution-systemd-boot.mjs'
import { readSystemControllerExitDiagnostics } from './lib/system-controller-diagnostics.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

try {
  const args = parseSystemArguments(process.argv.slice(3)), registry = new SystemRegistry()
  registry.authority()
  const installation = cliLocation.assertSelectedCli(root)
  if (!installation || installation.scope !== 'system') throw systemError('此入口要求已验证的内置system安装；旧部署请使用新版安装器进行兼容转换。')
  verifyRootExecutable(path.join(root, 'scripts/system-user-helper.mjs'))
  const store = new SystemOperationStore(registry)
  if (args.action === 'status') {
    const sharedFailure = await sharedExecutionFailureDiagnostic()
    if (sharedFailure) {
      console.log(sharedFailure)
      process.exitCode = 1
    }
    const recoveryRepairs = {
      MAINTENANCE: '请先核对并完成影响本实例的原管理员作业。',
      DISABLED: '原开机作业中此实例已停用；启用后请重新核对本人资料。',
      ACCOUNT_UNVERIFIED: '请核对本人的 Linux UID、GID、主目录和原登记。',
      SOURCE_UNSETTLED: '开机时未能确认旧工作退出或额度结算。仅凭恢复命令超时或旧容器已消失，不能判断额度是否已归还。请管理员核对原开通收据、Core 退出、工作域和结算记录，并查看 journalctl -u crabot-execution.service -n 80 --no-pager。',
      WORKSPACE_UNVERIFIED: '请检查本人原 workspaces/default、pool-account-results/u<uid>.json 和 pool-workspace-boot/u<uid>.json 及对应 result 的原挂载生产者；活进程或未完成输出不能重挂，保留原记录。',
      OS_EFFECT_UNKNOWN: '请核对同一次恢复的固定资源组及其实际关机依赖、工作区挂载和已记录的派发结果。',
    }
    let bootIssues = []
    try {
      const { readInstalledExecutionPoolBootIssues } = await import('../crabot-core/dist/execution-installed-boot-pools.js')
      bootIssues = readInstalledExecutionPoolBootIssues(readSystemBootId())
    } catch { console.log('开机恢复记录暂无法核验。请检查 journalctl -u crabot-execution-boot.service -n 80 --no-pager。') }
    const maintenance = store.maintenance()
    if (maintenance) {
      console.log('作业 ' + maintenance.id + ': ' + maintenance.operation + ' / ' + maintenance.phase)
      if (maintenance.stage) console.log('当前阶段：' + systemOperationStage(maintenance.stage))
      if (maintenance.phase !== 'completed' || maintenance.unsettled.length) console.log('恢复核对：sudo crabot system recover ' + maintenance.id)
    }
    const observations = []
    for (const entry of registry.read()) {
      if (!entry.enabled) { console.log(entry.user + '\t已停用（数据保留）'); continue }
      const instanceId = createHash('sha256').update(entry.uid + '\0' + entry.data_dir).digest('hex')
      const boot = bootIssues.find(issue => issue.uid === entry.uid && issue.instance_id === instanceId)
      if (boot) {
        const user = "'" + entry.user.replaceAll("'", "'\\''") + "'"
        const command = boot.reason === 'SOURCE_UNSETTLED' ? 'recover' : 'add'
        console.log(entry.user + '\t执行设施待恢复（' + boot.reason + '）。' + recoveryRepairs[boot.reason].replaceAll('<uid>',String(entry.uid))
          + '确认原状态后可执行 sudo crabot system user ' + command + ' ' + user + ' 复验。成功时会报告执行设施已准备。')
      }
      try {
        registry.verifyAccount(entry)
        const status = await runSystemUser(entry, { root, action: 'inspect' })
        observations.push({ entry, status })
        let health = ''
        if (status.state === 'running') health = status.ready ? ' / ' + status.health : ' / 未就绪'
        console.log(entry.user + '\t' + status.state + health
          + '\t安装版本 ' + cliLocation.readCoreVersion(root) + ' / 运行版本 ' + (status.core_version ?? '未运行') + '\thttp://localhost:' + (3000 + entry.port_offset))
      } catch (error) { console.log(entry.user + '\t失败：' + error.message); process.exitCode = 1 }
    }
    for (const diagnostic of await readSystemControllerExitDiagnostics(observations)) {
      const entry = observations.find(item => item.entry.uid === diagnostic.uid).entry
      console.log(entry.user + '\t启动诊断：' + diagnostic.message)
    }
    if (maintenance) {
      const job = store.read(store.file(maintenance.id), true)
      if ((job?.plan?.execution_handoff || job?.progress?.stage === 'platform_preflight') && job.progress?.error) {
        console.log(job.progress.error.message)
        process.exitCode = 1
      }
      for (const row of job?.progress?.results ?? []) console.log(row.user + '\t' + row.state + (row.message || row.error?.message ? '：' + (row.message ?? row.error.message) : ''))
      if (maintenance.unsettled.length) console.log('结果未知用户UID：' + maintenance.unsettled.join(', ') + '；保留维护保护，未自动重试。')
    }
  } else if (args.action === 'recover') {
    process.exitCode = await recoverSystemOperation({ root, registry, store, args })
  } else if (args.action === 'user') {
    store.assertIdle()
    if (args.operation !== 'recover') {
      if (systemdAvailable()) installSystemUserService(installation.root)
      else if (args.autostart !== undefined) throw systemError('当前环境没有systemd，不能配置开机自启动；可省略自启动选项开通CLI实例。', 'CRABOT_SYSTEMD_UNAVAILABLE')
    }
    if (args.operation === 'add') {
      registry.accountLookup(args.user)
      const existing = registry.read().find(entry => entry.user === args.user)
      const initial = existing ? null : await readSystemInitialPassword()
      const entry = await registry.register(args.user, { autostart: args.autostart, assertAvailable: () => store.assertIdle(),
        prepare: value => runSystemUser(value, { root, action: 'prepare', input: { password: initial } }),
        verify: value => runSystemUser(value, { root, action: 'verify-provision' }),
        configure: async value => {
          if (systemdAvailable()) {
            await ensureSystemUserManager(value)
            await runSystemUser(value, { root, action: 'configure-service' })
          }
        } })
      await prepareSystemExecutionInstance(entry)
      console.log('已开通 ' + entry.user + '，执行设施已准备；端口 ' + (3000 + entry.port_offset) + '；开机自启动：' + (entry.autostart ? '开启' : '关闭'))
      console.log('运行方式：' + (systemdAvailable() ? 'systemd按UID托管' : 'CLI（无systemd托管）'))
      console.log('启动：sudo -H -u ' + "'" + entry.user.replaceAll("'", "'\\''") + "'" + ' crabot start -d')
      console.log('服务器本机地址：http://localhost:' + (3000 + entry.port_offset) + '；对外地址请沿已有反向代理配置。')
      console.log('如无对外入口：ssh -L ' + (3000 + entry.port_offset) + ':127.0.0.1:' + (3000 + entry.port_offset) + ' <服务器SSH地址>')
    } else if (args.operation === 'recover') {
      const lock = await acquireExistingCliLock(registry.directory, 'system-user-recover')
      try {
        cliLocation.assertSelectedCli(root);store.assertIdle()
        const entry = registry.read().find(value => value.user === args.user)
        if (!entry?.enabled) throw systemError('仅可恢复原登记且未停用的实例；未修改账号、数据或注册。')
        registry.verifyAccount(entry)
        await recoverSystemExecutionInstance(entry)
        console.log('已结算 ' + entry.user + ' 的原实例，执行设施已准备；本次恢复未派发业务，后续可按正常入口启动。')
      } finally { releaseCliLock(lock) }
    } else {
      await registry.update(async entries => {
        store.assertIdle()
        const entry = entries.find(value => value.user === args.user)
        if (!entry) throw systemError('用户未开通，未操作其他Linux账号。')
        registry.verifyAccount(entry)
        if (entry.enabled) await runSystemUser(entry, { root, action: 'disable' })
        entry.enabled = false
        return entries
      })
      console.log('已停用 ' + args.user + '，账号与数据保留。')
    }
  } else {
    store.assertIdle()
    if (!systemdAvailable()) throw systemError('持久批量作业要求真实systemd；未停止任何实例。', 'CRABOT_SYSTEMD_UNAVAILABLE')
    const plan = await planSystemBatch(args.action, registry.read(), async entry => {
      registry.verifyAccount(entry); return runSystemUser(entry, { root, action: 'inspect' })
    })
    for (const item of plan.items) {
      const settling = item.mutate && item.observation.code === 'CRABOT_SYSTEM_WORK_UNSETTLED'
      const state = settling ? '旧沙盒待回收' : item.observation.state
      const action = settling ? '回收本人旧沙盒' : item.mutate ? args.action : '核对/跳过'
      console.log(item.entry.user + '\t' + state + '\t' + action)
    }
    const interactive = process.stdin.isTTY === true
    if (requireBatchConfirmation(plan, { yes: args.yes, interactive })) {
      const prompt = createInterface({ input: process.stdin, output: process.stdout })
      let answer
      try { answer = await prompt.question('当前工作可能中断，确认本次维护？[y/N] ') } finally { prompt.close() }
      if (!/^y(es)?$/i.test(answer.trim())) throw systemError('已取消，未执行任何启停。')
    }
    process.exitCode = await submitSystemOperation(plan, { root, store })
  }
} catch (error) { console.error('[crabot] ' + error.message); process.exitCode = 1 }
