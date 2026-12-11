// GUI side of the simplified removal: what must happen while this application
// still runs. Nothing here deletes a program file; the standard removal program
// does that after this GUI exits, from the handoff written here.
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { assertRemovalDataTarget, removalFileListText, removalHandoffName, removalHandoffText, removalListName, removalProgramFiles, removalRuntimeFolders, runtimeFolderPrefix } from './removal-plan.js'

type Load = (name: string) => Promise<any>
// How far a removal got before it failed: nothing changed, only the service
// stopped, or the handoff is written and waits for the removal program.
export type RemovalStage = 'checked' | 'stopped' | 'prepared'
export type RemovalResult =
  | { outcome: 'handed-off'; retained: string[] }
  | { outcome: 'cancelled' }
  | { outcome: 'failed'; stage: RemovalStage; error: unknown }

const fail = (message: string): never => { throw Object.assign(new Error(message), { code: 'CRABOT_DESKTOP_INSTALLATION' }) }
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200)
async function present(file: string) {
  try { return await fs.lstat(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}
const samePath = (a: string, b: string) => path.toNamespacedPath(path.resolve(a)).toLowerCase() === path.toNamespacedPath(path.resolve(b)).toLowerCase()
// A private regular file of this user, as the product writes its own records.
async function ownedText(identity: any, file: string, limit: number): Promise<string | null> {
  const stat = await present(file)
  if (!stat) return null
  const owned = typeof identity.isOwnedFile === 'function' ? identity.isOwnedFile(file) : String(stat.uid) === identity.inspectProcess(process.pid).owner
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > limit || !owned) fail('发现无法确认归属的文件，已保留：' + file)
  return fs.readFile(file, 'utf8')
}
const localAppData = (options: { home: string; env: NodeJS.ProcessEnv }) => options.env.LOCALAPPDATA || path.join(options.home, 'AppData/Local')

// The same normal stop that `crabot stop` performs, under the same lifecycle
// lock: the full graceful window, only confirmed processes, never a name or port.
export async function stopForRemoval(options: { dataDir: string; load: Load }): Promise<void> {
  const { acquireCliLock, releaseCliLock } = await options.load('cli-lock.mjs')
  const { stopInstance } = await options.load('instance-controller.mjs')
  const lock = await acquireCliLock(options.dataDir, 'desktop-uninstall')
  try { await stopInstance(options.dataDir) } finally { releaseCliLock(lock) }
}
// Only a plain folder of the product's own naming is taken; a link or a file of
// that name may lead somewhere else and is reported instead.
async function runtimeFolders(directory: string) {
  let entries
  try { entries = await fs.readdir(directory, { withFileTypes: true }) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { folders: [] as string[], kept: [] as string[] }; throw error }
  const folders: string[] = [], kept: string[] = []
  for (const entry of entries) {
    if (!entry.name.startsWith(runtimeFolderPrefix)) continue
    if (entry.isDirectory() && !entry.isSymbolicLink()) folders.push(entry.name)
    else kept.push('program/core/' + entry.name)
  }
  return { folders, kept }
}

export interface RemovalHandoffOptions {
  installRoot: string; home: string; env: NodeJS.ProcessEnv; deleteData: boolean; guiPid: number
  // Shortcut files as the OS places them; only one leading to this installation's GUI is marked.
  programsMenu: string; desktop: string
  load: Load; identity: any
  shortcutOwned: (file: string) => boolean
  unregisterLoginItem: () => Promise<unknown>
  notifyPathChange: (coreRoot: string) => Promise<unknown>
}

export async function prepareRemovalHandoff(options: RemovalHandoffOptions): Promise<{ uninstaller: string; retained: string[] }> {
  const installation = await options.load('desktop-installation.cjs')
  const own = installation.readDesktopInstallationBinding(options.installRoot)
  const root: string = own.root, installationId: string = own.record.installation_id, retained: string[] = []
  try { await options.unregisterLoginItem() }
  catch (error) { retained.push('登录启动项未能注销，可在系统设置中手动关闭：' + reason(error)) }

  // The `crabot` command: only the three objects carrying this installation's
  // own registration are removed. Anything else found there is kept and reported.
  const prefix = path.join(localAppData(options), 'Crabot', 'cli')
  const command = path.join(prefix, 'crabot.cmd'), pointer = path.join(prefix, '.crabot-desktop-core'), metadata = path.join(prefix, '.crabot-desktop-cli.json')
  let registered = false
  try {
    const text = await ownedText(options.identity, metadata, 65536)
    if (text) {
      const value = JSON.parse(text)
      if (value?.schema_version === 2 && typeof value.install_root === 'string' && samePath(value.install_root, root)) registered = true
      else retained.push('另一份安装的 crabot 命令已保留：' + command)
    }
  } catch (error) { retained.push('crabot 命令注册记录无法核对，已保留：' + reason(error)) }
  if (registered) {
    try {
      options.identity.removeUserPathDirectory(prefix, options.identity.readUserPath())
      await options.notifyPathChange(path.join(root, 'program', 'core'))
    } catch (error) { retained.push('用户 PATH 中的命令目录未能移除：' + reason(error)) }
    try {
      const text = await ownedText(options.identity, command, 65536), texts = await options.load('desktop-cli-text.mjs')
      if (text !== null && text !== texts.windowsCommand && text !== texts.windowsPairedCommand) retained.push('已保留自定义的 crabot 命令：' + command)
      else if (text !== null) await fs.unlink(command)
    } catch (error) { retained.push('crabot 命令未能移除：' + reason(error)) }
    try {
      const stat = await present(pointer)
      if (stat && (!stat.isSymbolicLink() || !samePath(path.resolve(path.dirname(pointer), await fs.readlink(pointer)), root))) fail('无法确认归属')
      else if (stat) await fs.unlink(pointer)
    } catch { retained.push('命令入口已保留，未能移除：' + pointer) }
    try { if (await present(metadata)) await fs.unlink(metadata) } catch (error) { retained.push('命令注册记录未能移除：' + reason(error)) }
    try { if (await present(prefix) && (await fs.readdir(prefix)).length === 0) await fs.rmdir(prefix) } catch { /* left as it is */ }
  }
  const locator = path.join(localAppData(options), 'Crabot', 'desktop-integration', 'installation.json')
  try {
    const text = await ownedText(options.identity, locator, 65536)
    if (text) {
      const value = JSON.parse(text)
      if (value?.schema_version === 1 && typeof value.install_root === 'string' && samePath(value.install_root, root) && value.installation_id === installationId) {
        if (await present(locator)) await fs.unlink(locator)
      } else retained.push('另一份安装的入口定位已保留：' + locator)
    }
  } catch (error) { retained.push('入口定位已保留，未能移除：' + reason(error)) }

  // An interrupted removal already wrote what to delete, and by now the programs
  // may be half gone, the lists they are made from included: that handoff is
  // used again as it is, and the scope chosen then is kept.
  const resumed = existsSync(path.join(root, removalHandoffName)) && existsSync(path.join(root, removalListName))
  if (!resumed) {
    const payload = JSON.parse(await fs.readFile(path.join(root, 'program', 'desktop-payload.json'), 'utf8'))
    const core = JSON.parse(await fs.readFile(path.join(root, 'program', 'core', 'core-files.json'), 'utf8'))
    if (options.deleteData) assertRemovalDataTarget(own.dataDir, root, options.home)
    const listed = removalProgramFiles(payload, core, options.deleteData ? ['desktop-installation.json'] : [])
    // Folders the product prepared while the programs were in use are taken
    // whole, old versions left by upgrades included. A look-alike that is not a
    // plain folder is left alone and named.
    const runtime = await runtimeFolders(path.join(root, 'program', 'core'))
    const whole = removalRuntimeFolders(runtime.folders)
    for (const name of [...listed.unlisted, ...whole.unlisted]) retained.push('名称含非英文字符，未列入卸载清单：' + name)
    for (const name of runtime.kept) retained.push('名称像运行时文件夹，但不是普通文件夹，已保留：' + name)
    const programs = { files: listed.files, directories: listed.directories, trees: whole.trees }
    // Written privately and atomically, the list first: the facts file is what
    // tells the removal program that a handoff is ready.
    const writeHandoff = async (name: string, bytes: Buffer) => {
      const file = path.join(root, name), temporary = file + '.tmp-' + process.pid
      try {
        if (typeof options.identity.writePrivateFile === 'function') {
          options.identity.writePrivateFile(temporary, '')
          await fs.writeFile(temporary, bytes, { flag: 'r+', flush: true })
        } else await fs.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true })
        await fs.rename(temporary, file)
      } finally { await fs.rm(temporary, { force: true }) }
    }
    await writeHandoff(removalListName, removalFileListText(programs))
    await writeHandoff(removalHandoffName, removalHandoffText({ installationId, guiPid: options.guiPid, deleteData: options.deleteData, dataDir: own.dataDir,
      startMenuLink: options.shortcutOwned(options.programsMenu), desktopLink: options.shortcutOwned(options.desktop) }, programs))
  }
  // Written last: from here on nothing of this installation starts until the
  // removal program has finished and removes the state itself. Without it the
  // handoff alone would later let the removal program delete unasked, so a
  // handoff whose state could not be written is taken back.
  const pending = await options.load('desktop-removal-pending.mjs')
  try { await pending.writeDesktopRemovalPending(root) }
  catch (error) {
    if (!resumed) for (const stale of [removalHandoffName, removalListName]) await fs.rm(path.join(root, stale), { force: true }).catch(() => {})
    throw error
  }
  return { uninstaller: path.join(root, 'uninstall.exe'), retained }
}

// Confirm, stop, hand over, start the removal program. A failure is reported
// together with how far it got; nothing is deleted by this process.
export async function runRemovalFromGui(options: Omit<RemovalHandoffOptions, 'deleteData'> & {
  confirm: (facts: { root: string; dataDir: string; continuing: boolean; resuming: boolean }) => Promise<{ confirmed: boolean; deleteData: boolean }>
  uninstallerExists: (uninstaller: string) => boolean
  startUninstaller: (uninstaller: string) => Promise<void>
}): Promise<RemovalResult> {
  let stage: RemovalStage = 'checked'
  try {
    const installation = await options.load('desktop-installation.cjs')
    const bound = installation.readDesktopInstallationBinding(options.installRoot), root: string = bound.root
    const uninstaller = path.join(root, 'uninstall.exe')
    if (!options.uninstallerExists(uninstaller)) fail('缺少卸载程序。请重新运行安装包修复后再卸载。')
    // With both handoff files present the removal is resumed from them, so the
    // scope chosen earlier cannot be changed here.
    const resuming = existsSync(path.join(root, removalHandoffName)) && existsSync(path.join(root, removalListName))
    const answer = await options.confirm({ root, dataDir: bound.dataDir, continuing: existsSync(path.join(root, '.desktop-removal.json')), resuming })
    if (!answer.confirmed) return { outcome: 'cancelled' }
    try {
      await stopForRemoval({ dataDir: bound.dataDir, load: options.load })
      stage = 'stopped'
      const handoff = await prepareRemovalHandoff({ ...options, installRoot: root, deleteData: resuming ? false : answer.deleteData })
      stage = 'prepared'
      await options.startUninstaller(handoff.uninstaller)
      return { outcome: 'handed-off', retained: handoff.retained }
    } catch (error) { return { outcome: 'failed', stage, error } }
  } catch (error) { return { outcome: 'failed', stage, error } }
}
