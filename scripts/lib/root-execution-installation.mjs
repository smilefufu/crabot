// Root bootstrap only: no native/third-party imports before the installed tree is trusted.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import location from './cli-location.cjs'
import product from './product-runtime.cjs'
import { verifyCoreRelease, verifyLinuxUserCoreBase, isLinuxUserExecutionBackendPath } from './core-release.mjs'
import hostExecution from './system-host-execution.cjs'

const fail = (detail = '') => { throw Object.assign(new Error('执行保护安装无法核验。' + detail + '请管理员检查当前选中的完整受管发行及其只读权限，使用完整匹配安装包修复。'),
  { code: 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED' }) }
const identifier = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

function protectedEntry(file, directory, readable = true) {
  const info = fs.lstatSync(file)
  const kind = directory ? info.isDirectory() && info.mode & 0o001 : info.isFile() && (!(info.mode & 0o111) || info.mode & 0o001)
  if (!kind || info.uid !== 0 || info.mode & 0o7022 || readable && !(info.mode & 0o004)) {
    fail('路径 ' + JSON.stringify(file) + ' 的类型/归属/权限不安全（uid=' + info.uid + '，mode=' + (info.mode & 0o7777).toString(8) + '）。')
  }
}

function protectedTree(root, directory = root, linuxUserBase = false) {
  protectedEntry(directory, true)
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name)
    if (linuxUserBase && isLinuxUserExecutionBackendPath(path.relative(root, file).split(path.sep).join('/'))) continue
    const info = fs.lstatSync(file)
    if (info.isSymbolicLink()) {
      const relative = path.relative(root, fs.realpathSync(file))
      if (info.uid !== 0 || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
        || linuxUserBase && isLinuxUserExecutionBackendPath(relative.split(path.sep).join('/'))) fail('载荷链接 ' + JSON.stringify(file) + ' 的归属或边界不安全。')
    } else if (info.isDirectory()) protectedTree(root, file, linuxUserBase)
    else protectedEntry(file, false)
  }
}

async function digest(file) {
  const hash = createHash('sha256')
  for await (const bytes of fs.createReadStream(file)) hash.update(bytes)
  return hash.digest('hex')
}

/** Current installation integrity/ownership only; no process, resource or backend readiness is granted. */
export async function verifyRootExecutionInstallation(root, scope) {
  return verifyRootInstallation(root, scope, false)
}

/** Personal base integrity only; this never qualifies the execution backend or grants business readiness. */
export async function verifyLinuxUserExecutionBaseInstallation(root) {
  return verifyRootInstallation(root, 'user', true)
}

async function verifyRootInstallation(root, scope, linuxUserBase) {
  let stage = '管理员身份与规范安装路径'
  try {
    if (!['system', 'user'].includes(scope) || process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || typeof root !== 'string'
      || /[\0\r\n]/.test(root) || root !== path.resolve(root) || root !== fs.realpathSync(root)) fail('仅接受 Linux root 及规范的完整发行目录。')
    const releases = path.dirname(root), install = path.dirname(releases)
    if (path.basename(releases) !== 'releases' || !identifier(path.basename(root))) fail('安装目录不是受管 Core 版本目录。')
    for (let parent = root;; parent = path.dirname(parent)) {
      protectedEntry(parent, true, false)
      if (parent === path.dirname(parent)) break
    }
    const launcher = path.join(install, 'bin/crabot')
    protectedEntry(path.dirname(launcher), true)
    for (const file of [launcher, path.join(install, 'cli-installation.json'), path.join(install, 'current-core')]) protectedEntry(file, false)
    if (linuxUserBase && hostExecution.requiresManagedSystemExecution({ scope })) fail('宿主已有 system mode 登记，不能选择个人底座入口。')
    protectedTree(root, root, linuxUserBase)
    stage = '当前 ' + scope + ' 版本选择'
    const selected = location.assertSelectedCli(root)
    if (!selected || selected.scope !== scope || selected.root !== install || selected.coreRoot !== root) fail('当前目录不是所需模式的已选中 Core。')
    stage = linuxUserBase ? '个人启动底座文件清单' : '完整 Core 文件清单'
    const release = await (linuxUserBase ? verifyLinuxUserCoreBase(root) : verifyCoreRelease(root))
    if (release.inventory_sha256 !== selected.id) fail('完整 Core 文件清单与所选版本不一致。')
    stage = '内置运行环境与固定程序'
    const runtime = product.loadProductRuntime(root, { required: true })
    const programs = { node: path.join(root, '.product-runtime/node/bin/node'), controller: path.join(root, scope === 'system' ? 'scripts/system-service.mjs' : 'scripts/linux-user-service.mjs'),
      core: path.join(root, 'crabot-core/dist/main.js'), helper: path.join(root, 'crabot-core/dist/execution-linux-resource-helper-main.js') }
    if (runtime.executables.node !== programs.node) fail('内置 Node 不是固定的受管程序路径。')
    for (const file of [...Object.values(programs), ...(scope === 'system' ? [path.join(root, 'scripts/system-user-helper.mjs')] : [])]) protectedEntry(file, false)
    stage = '启动器摘要及最终版本选择'
    if (!(fs.statSync(programs.node).mode & 0o111)) fail('内置 Node 不可执行。')
    if (await digest(launcher) !== location.readCliMetadata(install).launcher_sha256) fail('共享启动器与安装摘要不一致。')
    const current = location.assertSelectedCli(root)
    if (!current || current.id !== selected.id || current.scope !== scope || current.root !== install || current.coreRoot !== root) fail('核验期间 Core 版本选择已改变。')
    return Object.freeze({ install_root: install, core_id: selected.id, programs: Object.freeze(programs) })
  } catch (error) {
    if (error.code === 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED') throw error
    const code = /^[A-Z0-9_]{1,64}$/.test(error.code ?? '') ? '（' + error.code + '）' : ''
    fail('检查环节：' + stage + code + '。')
  }
}

/** Fixed Root entry selects its own protected deployment mode; no frame or environment can choose it. */
export async function verifyExecutionInstallation(root) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || typeof root !== 'string'
    || root !== path.resolve(root) || fs.realpathSync(root) !== root) fail('固定 Root 入口或路径无法核验。')
  for (let parent = root;; parent = path.dirname(parent)) {
    protectedEntry(parent, true, false)
    if (parent === path.dirname(parent)) break
  }
  const install = path.dirname(path.dirname(root))
  protectedEntry(path.join(install, 'cli-installation.json'), false)
  const scope = location.readCliMetadata(install).scope
  if (scope === 'user' && hostExecution.requiresManagedSystemExecution({ scope })) fail('宿主已有 system mode 登记，不能选择个人保护入口。')
  const installed = await verifyRootExecutionInstallation(root, scope)
  return Object.freeze({ ...installed, deployment_mode: scope })
}
