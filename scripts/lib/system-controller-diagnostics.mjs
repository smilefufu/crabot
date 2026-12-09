// Read-only PID 1 evidence for the original current startup. Never an exit or resource receipt.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readSystemBootId } from './system-context.mjs'
import { SystemRegistry } from './system-registry.mjs'

const execute = promisify(execFile), maximum = 262144, candidatesLimit = 100
const startedId = '39f53479d3a045ac8e11786248231fbf', exitedId = '98e322203f7a4ed290d09fe03c09fe15'
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
const unitName = startup => 'crabot-core-' + startup.replaceAll('-', '') + '.service'
const stamp = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value)
const fields = ['_PID', '_UID', '_TRANSPORT', '_BOOT_ID', 'MESSAGE_ID', 'UNIT', 'INVOCATION_ID',
  'EXIT_CODE', 'EXIT_STATUS', '__REALTIME_TIMESTAMP', '__MONOTONIC_TIMESTAMP']

/** The command accepts only derived unit names and metadata fields, not messages or argv. */
export async function querySystemControllerJournal(bootId, units, run = execute) {
  if (!uuid(bootId) || !Array.isArray(units) || !units.length || units.length > candidatesLimit
    || !units.every(unit => /^crabot-core-[a-f0-9]{32}\.service$/.test(unit))) throw new Error('Controller journal scope unavailable')
  const result = await run('/usr/bin/journalctl', ['--system', '--boot=' + bootId.replaceAll('-', ''), '--quiet', '--no-pager', '--output=json',
    '--output-fields=' + fields.join(','), '--lines=201', '_PID=1', '_UID=0', '_TRANSPORT=journal',
    'MESSAGE_ID=' + startedId, 'MESSAGE_ID=' + exitedId, ...units.map(unit => 'UNIT=' + unit)],
  { env: { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_PAGER: 'cat', SYSTEMD_COLORS: '0' }, cwd: '/',
    encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: maximum })
  if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr ?? '') > maximum) throw new Error('Controller journal exceeded limit')
  return result.stdout
}

function describe(candidate, rows, bootId) {
  const events = rows.filter(row => row?._PID === '1' && row._UID === '0' && row._TRANSPORT === 'journal'
    && row._BOOT_ID === bootId.replaceAll('-', '') && row.UNIT === candidate.unit)
  const starts = events.filter(row => row.MESSAGE_ID === startedId), exits = events.filter(row => row.MESSAGE_ID === exitedId)
  if (starts.length !== 1 || exits.length !== 1) return null
  const [start] = starts, [exit] = exits
  if (!/^[a-f0-9]{32}$/.test(start.INVOCATION_ID ?? '') || start.INVOCATION_ID !== exit.INVOCATION_ID
    || ![start.__REALTIME_TIMESTAMP, start.__MONOTONIC_TIMESTAMP, exit.__REALTIME_TIMESTAMP, exit.__MONOTONIC_TIMESTAMP].every(stamp)
    || BigInt(exit.__MONOTONIC_TIMESTAMP) <= BigInt(start.__MONOTONIC_TIMESTAMP)
    || BigInt(exit.__REALTIME_TIMESTAMP) < BigInt(start.__REALTIME_TIMESTAMP)
    || BigInt(exit.__REALTIME_TIMESTAMP) > BigInt(candidate.at) * 1000n
    || typeof exit.EXIT_STATUS !== 'string' || !/^(0|[1-9][0-9]{0,2})$/.test(exit.EXIT_STATUS)) return null
  const status = Number(exit.EXIT_STATUS)
  let detail
  if (exit.EXIT_CODE === 'exited' && status <= 255) {
    detail = status === 90 ? '已登记的数据目录不存在。请核对本人原目录和备份，沿既有维护流程恢复原目录。'
      : status === 91 ? '已登记的数据目录未通过本人私有目录核验。请检查原目录类型、本人 UID 和私有访问权限，按原绑定修复。'
        : '原控制器已退出，具体失败项尚无证据。'
    detail = '退出状态 ' + status + '。' + detail
  } else if (['killed', 'dumped'].includes(exit.EXIT_CODE) && status > 0 && status <= 64) {
    detail = '原控制器被信号 ' + status + ' 终止，具体检查项尚无证据。'
  } else return null
  const stage = candidate.stage === 'observe_controller' ? '控制器核验' : 'Core 出生核验'
  return { uid: candidate.uid, startup_id: candidate.startup_id,
    message: detail + '原启动阶段：' + stage + '；原单元：' + candidate.unit
      + '。修复后先用 sudo crabot system status 核对原状态，再按原维护流程处理；不重复启动、不清账或重放业务。' }
}

/** All seams are internal test dependencies; normal status always reads the fixed Root journal. */
export async function readSystemControllerExitDiagnostics(observations, { readBootId = readSystemBootId,
  assertAdmin = () => new SystemRegistry().authority(), readDiagnostic, readJournal = querySystemControllerJournal } = {}) {
  try {
    assertAdmin()
    const bootId = readBootId()
    if (!uuid(bootId) || !Array.isArray(observations) || observations.length > candidatesLimit) return []
    if (!readDiagnostic) {
      const { ExecutionManagedCoreDiagnostics } = await import('../../crabot-core/dist/execution-managed-core-diagnostics.js')
      const original = new ExecutionManagedCoreDiagnostics('/var/lib/crabot-execution', assertAdmin)
      readDiagnostic = uid => original.latest(uid)
    }
    const candidates = [], seen = new Set()
    for (const { entry, status } of observations) {
      if (!Number.isSafeInteger(entry?.uid) || entry.uid < 1 || entry.uid > 0xfffffffe || seen.has(entry.uid)) return []
      seen.add(entry.uid)
      if (status?.state !== 'starting' || !status.generation?.startsWith('execution:')) continue
      const startup_id = status.generation.slice('execution:'.length)
      if (!uuid(startup_id)) continue
      const original = await readDiagnostic(entry.uid), diagnostic = original?.diagnostic, at = Date.parse(original?.at)
      if (diagnostic?.uid !== entry.uid || diagnostic.startup_id !== startup_id || diagnostic.operation !== 'start_core'
        || diagnostic.phase !== 'starting' || !['observe_controller', 'observe_core'].includes(diagnostic.stage)
        || !Number.isSafeInteger(at) || new Date(at).toISOString() !== original.at) continue
      candidates.push({ uid: entry.uid, startup_id, unit: unitName(startup_id), stage: diagnostic.stage, at })
    }
    if (!candidates.length) return []
    const text = await readJournal(bootId, candidates.map(candidate => candidate.unit))
    assertAdmin()
    if (readBootId() !== bootId || typeof text !== 'string' || Buffer.byteLength(text) > maximum) return []
    const lines = text.split('\n').filter(Boolean)
    if (lines.length > 200) return []
    const rows = lines.map(line => JSON.parse(line))
    return candidates.map(candidate => describe(candidate, rows, bootId)).filter(Boolean)
  } catch { return [] }
}
