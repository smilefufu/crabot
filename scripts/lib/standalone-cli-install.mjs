// Fresh/repeated installation of a standalone bundled CLI. Version upgrades and
// legacy takeover are separate transactions; this entry never migrates data or
// starts a service. The native OS installers own PATH/command registration.
import { promises as fs, realpathSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import identity from './process-identity.cjs'
import { prepareCliPayload, selectCliPayload, readCliSelection } from './cli-installation.mjs'
import { inspectInstance, readInstanceRuntime } from './instance-runtime.mjs'
import { acquireCliLock, releaseCliLock } from './cli-lock.mjs'
import management from './desktop-management.cjs'
import { detectMode } from './mode.mjs'
import { assertVersionMaintenanceAllowsStart } from './version-maintenance.mjs'

const fail = message => { throw Object.assign(new Error(message), { code: 'CRABOT_CLI_INSTALLATION' }) }
async function present(file) { try { return await fs.lstat(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error } }
function canonicalRoot(directory) {
  try { return realpathSync(directory) } catch (error) { if (error.code === 'ENOENT') return directory; throw error }
}
const bindingName = 'cli-managed.json'
export async function readStandaloneCliBinding(dataDir, installRoot) {
  const file = path.join(dataDir, bindingName), stat = await present(file)
  if (!stat) return null
  const privateFile = process.platform === 'win32' ? identity.isPrivateFile(file)
    : String(stat.uid) === String(process.getuid()) && (stat.mode & 0o777) === 0o600
  if (!stat.isFile() || stat.size > 4096 || !privateFile) fail('CLI 数据归属记录无法核验，原数据已保留。')
  let record
  try { record = JSON.parse(await fs.readFile(file, 'utf8')) } catch { fail('CLI 数据归属记录损坏，原数据已保留。') }
  if (record.schema_version !== 1 || record.install_root !== installRoot || record.data_dir !== realpathSync(dataDir)
    || Object.keys(record).some(key => !['schema_version', 'install_root', 'data_dir'].includes(key))) fail('数据属于另一 CLI 安装，未接管。')
  return record
}
async function initializeBinding(dataDir, installRoot) {
  if (await readStandaloneCliBinding(dataDir, installRoot)) return
  const temporary = path.join(dataDir, bindingName + '.tmp-' + randomUUID())
  const text = JSON.stringify({ schema_version: 1, install_root: installRoot, data_dir: realpathSync(dataDir) }) + '\n'
  try {
    if (process.platform === 'win32') identity.writePrivateFile(temporary, text)
    else await fs.writeFile(temporary, text, { flag: 'wx', mode: 0o600, flush: true })
    await fs.link(temporary, path.join(dataDir, bindingName))
    if (process.platform !== 'win32') {
      const directory = await fs.open(dataDir, 'r')
      try { await directory.sync() } finally { await directory.close() }
    }
  } finally { await fs.rm(temporary, { force: true }) }
}

async function checkData(dataDir, installRoot, selected) {
  if (!await present(dataDir)) return true
  if (management.readDesktopManagement(dataDir)) fail('此实例由桌面管理，请从桌面安装 crabot 命令；不会复制另一套运行环境。')
  const instance = inspectInstance(dataDir)
  if (instance.state !== 'stopped') fail('实例尚未停止，请先使用已有 crabot stop，再重新安装。')
  const records = await fs.readdir(path.join(dataDir, 'module-runtime-registry/records')).catch(error => { if (error.code === 'ENOENT') return []; throw error })
  if (records.some(name => name.endsWith('.json'))) fail('仍有未收口模块记录，无法确认停止；未切换代码。')
  const record = readInstanceRuntime(dataDir)
  const ownData = await readStandaloneCliBinding(dataDir, installRoot) || selected && record?.install_root === path.join(installRoot, 'releases', selected)
  const entries = await fs.readdir(dataDir)
  if (!ownData && entries.some(name => !['cli.lock', '.DS_Store'].includes(name))) fail('发现尚未归属于此 CLI 安装的数据，需要先完成旧安装迁移。原数据已保留。')
  // Old wx locks cannot be adopted by merely opening the new OS lock's inode.
  const file = path.join(dataDir, 'cli.lock')
  if (await present(file)) {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.size > 4096) fail('已有操作锁无法识别，未接管。')
    let lock
    try { lock = JSON.parse(await fs.readFile(file, 'utf8')) } catch {}
    if (!lock?.owner || typeof lock.token !== 'string') fail('发现旧版操作锁，请保留旧安装并先完成迁移。')
  }
  return !ownData
}

export async function installStandaloneCli({ sourceRoot, installRoot, dataDir, scope = 'user', version }) {
  installRoot = path.resolve(installRoot)
  if (scope === 'user' && detectMode() === 'system') fail('此机器使用 system 安装，请通过现有命令或联系系统管理员管理。')
  for (const file of ['cli.mjs', '.git', 'core-release.json', 'desktop-installation.json', 'current-release.json']) if (await present(path.join(installRoot, file))) fail('发现已有代码安装，请使用已有升级或显式接管流程，未覆盖原入口。')
  let selected = null
  if (await present(path.join(installRoot, 'cli-installation.json'))) selected = readCliSelection(installRoot)
  if (selected) {
    const source = JSON.parse(await fs.readFile(path.join(sourceRoot, 'core-release.json'), 'utf8'))
    if (source.inventory_sha256 !== selected) fail('发现另一版本，请使用 crabot upgrade 更新，安装器未切换当前版本。')
  }
  if (scope === 'user') {
    if (!dataDir) fail('缺少实例数据目录，未开始安装。')
    dataDir = path.resolve(dataDir)
    await checkData(dataDir, canonicalRoot(installRoot), selected)
  }
  let lock, macVm, freshMacVm = false, linuxWorkspace
  try {
    const prepared = await prepareCliPayload({ sourceRoot, installRoot, scope, version, repair: scope === 'user', dataDir,
      beforeWrite: async () => {
        if (scope !== 'user') return
        const binding = await readStandaloneCliBinding(dataDir, canonicalRoot(installRoot))
        dataDir = binding ? management.requireExistingDataRoot(dataDir) : management.ensurePrivateDataRoot(dataDir)
        lock = await acquireCliLock(dataDir, 'install-standalone-cli')
        assertVersionMaintenanceAllowsStart(dataDir)
        const newData = await checkData(dataDir, canonicalRoot(installRoot), selected)
        if (process.platform === 'linux' && !selected && process.getuid() > 0 && process.geteuid() === process.getuid()) {
          linuxWorkspace = newData && !await present(path.join(installRoot, 'cli-installation.json')) ? 'create' : 'verify'
        }
        if (process.platform === 'darwin') {
          macVm = await import('./macos-vm-installation.mjs')
          freshMacVm = !selected && !await present(path.join(installRoot, 'cli-installation.json')) && macVm.freshMacVmCli(installRoot, dataDir)
        }
      } })
    if (scope === 'user') await initializeBinding(dataDir, prepared.installRoot)
    if (linuxWorkspace) {
      const { WorkspaceCatalog } = await import('../../crabot-shared/dist/workspace-catalog.js')
      const catalog = new WorkspaceCatalog({ dataRoot: dataDir, files: identity,
        storageRoot: linuxWorkspace === 'create' ? process.env.WORKER_WORKSPACES_DIR || undefined : undefined })
      if (linuxWorkspace === 'create') await catalog.initialize()
      const workspace = await catalog.get('default').catch(error => {
        if (error.code !== 'WORKSPACE_NOT_FOUND' && error.code !== 'WORKSPACE_STATE_INVALID') throw error
        throw Object.assign(new Error('请从原安装或备份恢复原工作区登记，核对默认目录后用原安装包重试。', { cause: error }), { code: error.code })
      })
      management.requireExistingDataRoot(workspace.root, { label: '已登记的默认工作区' })
    }
    await selectCliPayload(prepared, { dataDir, expected: selected })
    if (macVm) await macVm.prepareInstalledMacVm({ scope, coreRoot: prepared.coreRoot, dataDir, installRoot: prepared.installRoot,
      lock, fresh: freshMacVm, verifiedCliId: prepared.id })
    return prepared
  } finally { if (lock) releaseCliLock(lock) }
}
