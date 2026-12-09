import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
async function show(args) {
  try {
    const result = await execute('/usr/bin/systemctl', ['--system', '--no-pager', 'show', ...args], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, encoding: 'utf8', timeout: 1000, maxBuffer: 2048,
    })
    return result.stdout.trim()
  } catch { return '' }
}

export function executionManagerState() {
  return show(['--property=SystemState', '--value'])
}

const bootUnit = 'crabot-execution-boot.service'
const serverUnit = 'crabot-execution-server.service'

/** Read-only repair advice. Readiness is still verified by the control service. */
export async function sharedExecutionFailureDiagnostic(read = show) {
  const boot = (await read([bootUnit, '--property=ActiveState', '--property=SubState'])).split('\n')
  const serverFailed = await read([serverUnit, '--property=ActiveState', '--value']) === 'failed'

  if (boot.includes('ActiveState=failed')) {
    return '共享执行设施的开机恢复失败。请管理员检查 journalctl -u ' + bootUnit + ' -n 80 --no-pager。'
      + (serverFailed ? ' 同时检查 journalctl -u ' + serverUnit + ' -n 80 --no-pager。' : '')
      + '保留原账本和收据。修复后执行 sudo systemctl start ' + bootUnit
      + '。成功时会报告本次开机恢复收据及正式控制入口已核验。'
  }
  if (!serverFailed) return null

  const diagnosis = '共享沙盒服务失败，使用该服务的实例暂时无法启动新任务。'
    + '请管理员检查 journalctl -u ' + serverUnit + ' -n 80 --no-pager，保留原账本和收据。'
  if (!boot.includes('ActiveState=active') || !boot.includes('SubState=exited')) {
    return diagnosis + '请先用 systemctl status ' + bootUnit + ' --no-pager 核对开机恢复阶段，按对应日志处理。'
  }

  return diagnosis + '开机恢复已完成。修复故障后执行 sudo systemctl start ' + serverUnit + '。'
    + '启动命令返回不代表管理接口已就绪；服务可能仍在校验安装文件或启动。'
    + '若提示连接被拒绝或结果未知，请先执行 systemctl status ' + serverUnit + ' --no-pager 并查看上述日志，确认准备完成后再显式重试原实例的停止命令；保留原账本和额度，不重放业务。'
    + '若管理后台的执行保护仍未就绪，请记下受影响且原来运行的实例。'
    + '按原维护流程，对这些实例逐个执行 sudo -H -u 用户名 crabot stop，其中用户名为实例对应的 Linux 账号。'
    + '用 sudo crabot system status 核对受影响实例的 Core 均已停止。若此时还提示「本人旧沙盒工作尚未收口」，保留原账本和额度。'
    + '确认受影响的 Core 都已停止后，执行 sudo systemctl restart crabot-execution.service。'
    + '控制服务恢复后，若仍提示旧沙盒尚未收口，仅对这些实例再次执行 sudo -H -u 用户名 crabot stop。'
    + '用 sudo crabot system status 确认原工作域和额度已收口。'
    + '只对原来运行的实例执行 sudo -H -u 用户名 crabot start -d，然后在对应管理后台点「重新核验」。'
    + '基础执行保护就绪后再启动新任务。'
}

/** The boot helper holds its systemd activation open until the protected Root publishes its socket. */
export async function activeExecutionBootInvocation() {
  const unit = bootUnit
  const properties = ['Id', 'ActiveState', 'MainPID', 'InvocationID', 'ControlGroup', 'FragmentPath', 'DropInPaths', 'NeedDaemonReload', 'Transient']
  const text = await show([unit, ...properties.map(p => '--property=' + p)])
  const rows = new Map()
  for (const row of text.split('\n')) {
    const i = row.indexOf('='), key = row.slice(0, i)
    if (i < 1 || !properties.includes(key) || rows.has(key)) return null
    rows.set(key, row.slice(i + 1))
  }
  const invocation_id = rows.get('InvocationID'), pid = Number(rows.get('MainPID'))
  if (rows.size !== properties.length || rows.get('Id') !== unit || rows.get('ActiveState') !== 'activating'
    || rows.get('ControlGroup') !== '/crabot.slice/' + unit || rows.get('FragmentPath') !== '/etc/systemd/system/' + unit
    || rows.get('DropInPaths') !== '' || rows.get('NeedDaemonReload') !== 'no' || rows.get('Transient') !== 'no'
    || !/^[a-f0-9]{32}$/.test(invocation_id ?? '') || !Number.isSafeInteger(pid) || pid < 2) return null
  return { invocation_id, pid }
}
