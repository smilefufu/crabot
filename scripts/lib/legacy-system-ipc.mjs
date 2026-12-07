// Bind the published preview's local control to the original same-UID launcher.
import fs from 'node:fs'
import path from 'node:path'
import identity from './process-identity.cjs'
import records from './instance-runtime-record.cjs'
import { assertLegacyProcessesCurrent, observeLegacyProcessGraph } from './legacy-process-graph.mjs'
import { inspectLegacySystemDataDirectory } from './legacy-system-directory.mjs'
import { openLegacyMmRpc } from './legacy-mm-rpc.mjs'
import { systemError } from './system-registry.mjs'

const launchLimit = 6 * 1024 * 1024
const launchError = () => systemError('无法核验预览版原 MM 的启动目录和代际。请以原账号检查进程及 /proc 读取权限。', 'CRABOT_LEGACY_SYSTEM_IPC_LAUNCH')
const recordError = () => systemError('预览版原运行记录与已核实的启动器、目录或代际不符。请检查本人运行记录和原实例状态。', 'CRABOT_LEGACY_SYSTEM_IPC_RECORD')
const channelError = () => systemError('预览版原本地 IPC 无法核验。请检查本人实例是否就绪以及控制入口和运行代际是否匹配。', 'CRABOT_LEGACY_SYSTEM_IPC_UNAVAILABLE')

function readLaunchEnvironment(mm) {
  if (process.platform !== 'linux') throw launchError()
  const fd = fs.openSync('/proc/' + mm.pid + '/environ', fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || String(stat.uid) !== mm.owner) throw launchError()
    const bytes = Buffer.alloc(launchLimit + 1)
    let size = 0
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null)
      if (!count) break
      size += count
    }
    return bytes.subarray(0, size)
  } finally { fs.closeSync(fd) }
}

function readLaunchBinding(snapshot, readEnvironment) {
  const uid = process.getuid?.()
  if (!uid || snapshot.mm.owner !== String(uid)) throw launchError()
  assertLegacyProcessesCurrent(snapshot)
  try {
    const bytes = readEnvironment(snapshot.mm)
    if (!bytes.length || bytes.length > launchLimit || bytes.at(-1) !== 0) throw launchError()
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }), values = new Map()
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(0, start), entry = bytes.subarray(start, end)
      start = end + 1
      const equals = entry.indexOf(61)
      if (equals < 1) continue
      const key = entry.toString('latin1', 0, equals)
      if (key !== 'DATA_DIR' && key !== 'CRABOT_INSTANCE_GENERATION') continue
      if (values.has(key)) throw launchError()
      values.set(key, decoder.decode(entry.subarray(equals + 1)))
    }
    const dataDir = values.get('DATA_DIR'), generation = values.get('CRABOT_INSTANCE_GENERATION')
    if (!dataDir || !path.isAbsolute(dataDir) || Buffer.byteLength(dataDir) >= 4096 || /[\0\r\n]/.test(dataDir)
      || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(generation ?? '')) throw launchError()
    return { dataDir, generation }
  } catch { throw launchError() }
  finally { assertLegacyProcessesCurrent(snapshot) }
}

// readEnvironment is an internal fixture seam. Production reads only /proc
// after the fixed user role has dropped to the original account.
export async function withVerifiedLegacySystemIpc(root, use, { mmPort, signal, readEnvironment = readLaunchEnvironment } = {}) {
  const snapshot = observeLegacyProcessGraph(root)
  if (snapshot.state === 'stopped') return use(snapshot, null)
  const { dataDir, generation } = readLaunchBinding(snapshot, readEnvironment)
  let directory
  try { directory = inspectLegacySystemDataDirectory(fs.realpathSync(dataDir)) }
  catch { throw systemError('预览版原启动目录不存在、无法读取或不归本人所有。请检查原 DATA_DIR。', 'CRABOT_LEGACY_SYSTEM_DIRECTORY') }
  try {
    const stat = fs.lstatSync(path.join(directory.directory, 'instance-runtime.json'))
    if (!stat.isFile() || String(stat.uid) !== snapshot.mm.owner || stat.mode & 0o022 || stat.nlink !== 1 || stat.size > 65536) throw recordError()
    const record = records.readInstanceRuntime(directory.directory)
    if (record?.schema_version !== 2 || record.control_transport !== 'pipe' || record.install_root !== root
      || record.mm_port !== mmPort || record.generation !== generation
      || !identity.sameProcess(record.controller, snapshot.controller) || !identity.sameProcess(record.mm, snapshot.mm)
      || record.mm.parent !== snapshot.controller.pid) throw recordError()
  } catch { throw recordError() }
  assertLegacyProcessesCurrent(snapshot)
  let rpc
  try { rpc = await openLegacyMmRpc(snapshot.mm, mmPort, { dataDir: directory.directory, expectedGeneration: generation, signal }) }
  catch { throw channelError() }
  try {
    assertLegacyProcessesCurrent(snapshot)
    return await use({ ...snapshot, mm_port: mmPort, data_dir: directory.directory, data_directory: directory.identity }, rpc)
  } finally { rpc.close() }
}
