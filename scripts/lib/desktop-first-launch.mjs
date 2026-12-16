// First-use binding for programs already extracted to their final directory.
// No program copy, service start or legacy conversion occurs in this layer.
import { promises as fs, constants } from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import identity from './process-identity.cjs'
import installation from './desktop-installation.cjs'
import management from './desktop-management.cjs'
import { verifyDesktopPrograms } from './desktop-payload.mjs'
import { privateJson } from './desktop-preparation-files.mjs'
import { acquireExistingCliLock, cliLockToken, releaseCliLock } from './cli-lock.mjs'
import { readDesktopRemoval } from './desktop-removal-record.cjs'
import { readDesktopRemovalProof } from './desktop-removal-proof.mjs'
const fail = () => { throw Object.assign(new Error('程序位置或已有数据绑定无法核对，原文件已保留；请重新打开原应用。'), { code: 'CRABOT_DESKTOP_INSTALLATION' }) }
const hash = text => createHash('sha256').update(text).digest('hex')
async function present(file) { try { return await fs.lstat(file) } catch (error) { if (error.code !== 'ENOENT') throw error; return null } }

// A failed first preparation must leave management usable. Subsequent launches can
// finish the same unpublished registration, never initialize a replacement account.
async function prepareWindowsAccount(own, installLock, newBinding = false) {
  const { root, dataDir, record: { installation_id, owner } } = own
  if (process.platform !== 'win32' || dataDir !== path.join(root, 'data')) return
  let resumeLock
  try {
    if (!installLock) {
      if (!await present(path.join(root, 'app/work-quotas.pending.json'))) return
      resumeLock = await acquireExistingCliLock(root, 'desktop-first-launch-binding', 0)
    }
    const lock = installLock ?? resumeLock, token = cliLockToken(lock)
    const { default: account } = await import('./windows-work-registration.cjs')
    const assertCurrent = () => {
      const current = installation.readDesktopInstallation(root)
      if (!token || cliLockToken(lock) !== token || current.root !== root || current.dataDir !== dataDir
        || current.record.installation_id !== installation_id || current.record.owner !== owner) fail()
    }
    const fresh = newBinding && !await present(path.join(root, 'current-release.json'))
      && (await fs.readdir(dataDir)).every(name => name === 'cli.lock' || name === 'desktop-profile')
    account.prepareDesktopWorkAccount({ install_root: root, data_dir: dataDir, installation_id, owner, assertCurrent }, fresh)
  } catch {
    console.warn('[Crabot] 无法核实 Windows 工作额度。请保留原数据和额度记录，在管理后台「执行保护」查看修复方法。')
  } finally { if (resumeLock) releaseCliLock(resumeLock) }
}

async function initializedGui(resources, pinText) {
  const selected = installation.locatePinnedDesktopGui(resources, pinText)
  await prepareWindowsAccount(selected)
  return { initialized: true, ...selected }
}

export async function readFirstLaunchPrograms({ resources, pinText }) {
  resources = await fs.realpath(resources)
  const guiRoot = path.resolve(resources, process.platform === 'darwin' ? '../../..' : '..')
  const installRoot = management.requireExistingDataRoot(installation.guiInstallationRoot(guiRoot), { label: '安装目录' })
  const fixed = guiRoot === path.join(installRoot, 'program/gui')
  let selection
  try { selection = JSON.parse(pinText) } catch { fail() }
  if (typeof pinText !== 'string' || pinText !== JSON.stringify(selection) + '\n'
    || selection.schema_version !== 1 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(selection.gui_id)
    || !/^[a-f0-9]{64}$/.test(selection.core_id) || Object.keys(selection).join(',') !== 'schema_version,version,gui_id,core_id'
    || !fixed && guiRoot !== path.join(installRoot, 'app/releases', selection.gui_id)) fail()
  if (fixed) {
    const coreRoot = path.join(installRoot, 'program/core')
    const release = JSON.parse(await fs.readFile(path.join(coreRoot, 'core-release.json'), 'utf8'))
    if (release.version !== selection.version || release.inventory_sha256 !== selection.core_id
      || release.platform !== process.platform || release.arch !== process.arch) fail()
    const payloadFile = path.join(installRoot, 'program/desktop-payload.json')
    const payloadText = await fs.readFile(payloadFile, 'utf8'), payload = JSON.parse(payloadText)
    if (JSON.stringify(payload.selection) + '\n' !== pinText) fail()
    const removal = await present(path.join(installRoot, '.desktop-removal.json')) ? readDesktopRemoval(installRoot) : null
    if (!removal && await present(path.join(installRoot, 'desktop-installation.json'))) {
      const own = installation.readDesktopInstallation(installRoot)
      if (!installation.isFixedDesktopInstallation(own.record)) fail() // Installer must finish replacing program entries first.
      if (management.readDesktopManagement(own.dataDir)) return { fixed: true, ...await initializedGui(resources, pinText) }
    }
    return { initialized: false, fixed: true, installRoot, selection, coreRoot, guiRoot, payload, payloadText, payloadFile, removal }
  }
  // An existing selected installation stays on its normal startup/update path.
  // Missing or damaged selected programs cannot turn into fresh initialization.
  let source
  const removal = await present(path.join(installRoot, '.desktop-removal.json')) ? readDesktopRemoval(installRoot) : null
  if (!removal && await present(path.join(installRoot, 'current-release.json'))) {
    const selected = installation.readDesktopSelection(installRoot)
    if (JSON.stringify(selected.selection) + '\n' === pinText) return initializedGui(resources, pinText)
    source = selected
  }
  if (!removal && await present(path.join(installRoot, '.desktop-installing.json'))) fail()
  const incoming = path.join(installRoot, 'app/installers', selection.gui_id + '.json')
  const payload = await present(incoming) ? incoming : path.join(installRoot, '.desktop-install-payload.json'), stat = await fs.lstat(payload)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024) fail()
  const text = await fs.readFile(payload, 'utf8'), record = JSON.parse(text)
  if (JSON.stringify(record.selection) + '\n' !== pinText) fail()
  const coreRoot = path.join(installRoot, 'releases', selection.core_id)
  await verifyDesktopPrograms(coreRoot, guiRoot, record)
  return { initialized: false, installRoot, selection, coreRoot, guiRoot, payload: record, payloadText: text, payloadFile: payload, source, removal }
}
export async function bindFirstLaunchData(programs, dataDir) {
  const root = programs.installRoot
  dataDir = management.requireExistingDataRoot(dataDir, { label: '数据目录' })
  const lock = await acquireExistingCliLock(root, 'desktop-first-launch-binding')
  try {
    const bin = path.join(root, 'bin')
    if (!await present(bin)) management.ensurePrivateDataRoot(bin, { label: '命令目录' })
    else management.requireExistingDataRoot(bin, { label: '命令目录' })
    const name = process.platform === 'win32' ? 'crabot.exe' : 'crabot', command = path.join(bin, name)
    const expected = path.join(programs.source?.coreRoot ?? programs.coreRoot, 'bin', name)
    if (await present(command)) {
      const stat = await fs.lstat(command)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail()
      const bytes = await fs.readFile(command)
      if (!bytes.equals(await fs.readFile(expected))) {
        if (programs.removal?.schema_version === 1) {
          const { proof } = await readDesktopRemovalProof(root), original = JSON.parse(proof.core.inventory).files['bin/' + name]
          if (original?.type !== 'file' || original.size !== bytes.length || original.sha256 !== hash(bytes)) fail()
        } else if (programs.removal || programs.source || await present(path.join(root, 'current-release.json'))) fail()
        const temporary = command + '.tmp-' + randomUUID()
        try {
          await fs.copyFile(expected, temporary, constants.COPYFILE_EXCL)
          if (process.platform !== 'win32') await fs.chmod(temporary, 0o755)
          if (!(await fs.readFile(command)).equals(bytes)) fail()
          await fs.rename(temporary, command)
        } finally { await fs.rm(temporary, { force: true }) }
      }
    } else {
      await fs.copyFile(expected, command, constants.COPYFILE_EXCL)
      if (process.platform !== 'win32') await fs.chmod(command, 0o755)
    }
    const metadata = path.join(root, 'desktop-installation.json')
    const existing = await present(metadata)
    if (existing) {
      const current = installation.readDesktopInstallation(root)
      if (current.dataDir !== dataDir) {
        // Only a never-committed first launch may move its old external binding to the new copy.
        if (programs.source || await present(path.join(root, 'current-release.json')) || dataDir !== path.join(root, 'data') || current.record.schema_version !== 2) fail()
        const record = { ...current.record, schema_version: 1, paths: { ...current.record.paths, data: 'data' } }
        delete record.data_dir; delete record.data_identity
        await privateJson(metadata, record, true)
      }
    } else {
      const stat = await fs.lstat(root, { bigint: true }), data = await fs.lstat(dataDir, { bigint: true })
      const external = dataDir !== path.join(root, 'data')
      await privateJson(metadata, { schema_version: external ? 2 : 1, installation_id: randomUUID(), owner: identity.inspectProcess(process.pid).owner,
        install_root: root, root_identity: { dev: String(stat.dev), ino: String(stat.ino) },
        paths: { app: programs.fixed ? 'program/gui' : 'app/releases', core: programs.fixed ? 'program/core' : 'releases', ...(external ? {} : { data: 'data' }), bin: 'bin' },
        ...(external ? { data_dir: dataDir, data_identity: { dev: String(data.dev), ino: String(data.ino) } } : {}) })
    }
    const own = installation.readDesktopInstallation(root)
    const directory = management.ensurePrivateDataRoot(path.join(root, 'app/payloads'), { label: '程序校验目录' })
    const file = path.join(directory, programs.selection.gui_id + '.json'), text = JSON.stringify(programs.payload) + '\n'
    if (await present(file)) { if (await fs.readFile(file, 'utf8') !== text) fail() }
    else await privateJson(file, programs.payload)
    // NSIS creates the inventory as an ordinary program file. Publish the same
    // already-verified bytes privately for existing repair/removal consumers.
    if (await fs.readFile(programs.payloadFile, 'utf8') !== programs.payloadText) fail()
    if (programs.payloadFile === path.join(root, '.desktop-install-payload.json')) await privateJson(programs.payloadFile, programs.payload, true)
    if (!programs.source && !programs.removal) await prepareWindowsAccount(own, lock, !existing)
    return { ...own, selection: programs.selection, coreRoot: programs.coreRoot, guiRoot: programs.guiRoot,
      proof: { file, sha256: hash(text) } }
  } finally { releaseCliLock(lock) }
}
export async function completeFreshFirstLaunch(bound, registerEntries) {
  const lock = await acquireExistingCliLock(bound.dataDir, 'desktop-first-launch')
  try {
    const current = installation.readDesktopInstallation(bound.root)
    if (current.dataDir !== bound.dataDir || current.record.installation_id !== bound.record.installation_id) fail()
    management.initializeDesktopManagement(bound.dataDir)
    await registerEntries({ installRoot: bound.root, installation_id: bound.record.installation_id,
      selection: bound.selection, coreRoot: bound.coreRoot, guiRoot: bound.guiRoot })
    if (!installation.isFixedDesktopInstallation(current.record)) await privateJson(path.join(bound.root, 'current-release.json'), bound.selection)
    return installation.readDesktopSelection(bound.root)
  } finally { releaseCliLock(lock) }
}

// The copied data is already converted; fresh initialization must not reject its business files.
export async function completeImportedFirstLaunch(bound, registerEntries) {
  if (!management.readDesktopManagement(bound.dataDir)) {
    await privateJson(path.join(bound.dataDir, 'desktop-managed.json'), { schema_version: 1, install_kind: 'desktop', admin_listen_host: '127.0.0.1' })
  }
  return completeFreshFirstLaunch(bound, registerEntries)
}
