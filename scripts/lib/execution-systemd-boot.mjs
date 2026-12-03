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

/** Diagnostics only. The actual readiness decision still belongs to the Root boot verifier. */
export async function failedSharedExecutionUnit() {
  for (const unit of ['crabot-execution-server.service', 'crabot-execution-boot.service']) {
    if (await show([unit, '--property=ActiveState', '--value']) === 'failed') return unit
  }
  return null
}

/** The boot helper holds its systemd activation open until the protected Root publishes its socket. */
export async function activeExecutionBootInvocation() {
  const unit = 'crabot-execution-boot.service'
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
