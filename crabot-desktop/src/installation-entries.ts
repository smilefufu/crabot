// User-level OS entries only. The installer owns payload verification and final
// pair commit; these entries cannot select another Core or start a service.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { App, Shell } from 'electron'
const identity = createRequire(import.meta.url)('./bootstrap/scripts/lib/process-identity.cjs')
const installation = createRequire(import.meta.url)('./bootstrap/scripts/lib/desktop-installation.cjs')
const removal = createRequire(import.meta.url)('./bootstrap/scripts/lib/desktop-removal-record.cjs')
export interface PreparedInstallation {
  installRoot: string
  installation_id: string
  selection: { schema_version: 1; version: string; gui_id: string; core_id: string }
  coreRoot: string
  guiRoot: string
}
const fail = () => { throw Object.assign(new Error('系统入口与原有记录不一致，已有文件已保留。请检查安装位置后重试。'), { code: 'CRABOT_INSTALL_REGISTRATION' }) }
async function present(file: string) { try { return await fs.lstat(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error } }
export function integrationRoot(home: string, platform: string, env: NodeJS.ProcessEnv): string {
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'Crabot/desktop-integration')
  if (platform === 'darwin') return path.join(home, 'Library/Application Support/Crabot/desktop-integration')
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'crabot/desktop-integration')
}
export function desktopApplicationEntry(executable: string, icon: string, installationId: string): string {
  if ([executable, icon].some(value => /[\r\n\0=]/.test(value)) || !/^[a-f0-9-]{36}$/.test(installationId)) fail()
  const quoted = executable.replace(/\\/g, '\\\\\\\\').replace(/"/g, '\\\\"').replace(/`/g, '\\\\`').replace(/\$/g, '\\\\$').replace(/%/g, '%%')
  return `[Desktop Entry]\nType=Application\nName=Crabot\nExec=/usr/bin/env -- "${quoted}"\nIcon=${icon.replace(/\\/g, '\\\\')}\nTerminal=false\nCategories=Utility;\nX-Crabot-Installation=${installationId}\n`
}
async function ownedDirectory(directory: string) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  if (!identity.isOwnedDirectory(directory)) fail()
  const stat = await fs.lstat(directory)
  if (stat.isSymbolicLink() || process.platform !== 'win32' && stat.mode & 0o022) fail()
}
async function writeUnchanged(file: string, text: string) {
  const stat = await present(file)
  if (stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16_384
      || (process.platform === 'win32' ? !identity.isOwnedFile(file) : stat.uid !== process.getuid!())
      || await fs.readFile(file, 'utf8') !== text) fail()
    return
  }
  const temporary = file + '.tmp-' + randomUUID()
  try {
    if (process.platform === 'win32') identity.writePrivateFile(temporary, text)
    else await fs.writeFile(temporary, text, { flag: 'wx', mode: 0o600, flush: true })
    await fs.link(temporary, file)
    if (process.platform !== 'win32') {
      const directory = await fs.open(path.dirname(file), 'r')
      try { await directory.sync() } finally { await directory.close() }
    }
  } finally { await fs.rm(temporary, { force: true }) }
}
export async function readInstallationLocator(home: string, platform: string, env: NodeJS.ProcessEnv): Promise<{ install_root: string; installation_id: string } | null> {
  const file = path.join(integrationRoot(home, platform, env), 'installation.json'), stat = await present(file)
  if (!stat) return null
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16_384
    || (process.platform === 'win32' ? !identity.isPrivateFile(file) : stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600)) fail()
  let record
  try { record = JSON.parse(await fs.readFile(file, 'utf8')) } catch { fail() }
  if (record.schema_version !== 1 || record.owner !== identity.inspectProcess(process.pid).owner || typeof record.install_root !== 'string'
    || !path.isAbsolute(record.install_root) || typeof record.installation_id !== 'string' || !/^[a-f0-9-]{36}$/.test(record.installation_id)
    || Object.keys(record).some(key => !['schema_version', 'owner', 'install_root', 'installation_id'].includes(key))) fail()
  return record
}
function registerWindowsUninstallEntry(source: PreparedInstallation, target: PreparedInstallation) {
  if (source.installRoot !== target.installRoot || source.installation_id !== target.installation_id) fail()
  const entry = (value: PreparedInstallation) => ({ installRoot: value.installRoot,
    executable: path.join(value.guiRoot, 'Crabot.exe'), version: value.selection.version })
  if (typeof identity.replaceDesktopUninstallEntry !== 'function'
    || identity.replaceDesktopUninstallEntry(target.installation_id, entry(source), entry(target)) !== true) fail()
}

export function sameWindowsPath(actual: string | undefined, expected: string): boolean {
  return typeof actual === 'string' && path.win32.isAbsolute(actual) && path.win32.isAbsolute(expected)
    && path.win32.resolve(actual).toLowerCase() === path.win32.resolve(expected).toLowerCase()
}
/** Resolves the real user Desktop folder (including OneDrive redirection) unless tests override APPDATA. */
export function resolveWindowsDesktopDir(home: string, env: NodeJS.ProcessEnv, app?: Pick<App, 'getPath'>): string {
  if (app && typeof app.getPath === 'function') {
    try {
      const actualAppData = path.win32.resolve(app.getPath('appData')).toLowerCase()
      const configuredAppData = path.win32.resolve(env.APPDATA || path.win32.join(home, 'AppData', 'Roaming')).toLowerCase()
      if (actualAppData === configuredAppData) return app.getPath('desktop')
    } catch {}
  }
  return path.join(home, 'Desktop')
}
function windowsShortcutDetails(prepared: PreparedInstallation) {
  const executable = path.join(prepared.guiRoot, 'Crabot.exe')
  return { target: executable, cwd: prepared.guiRoot, description: 'Crabot', icon: executable, iconIndex: 0, appUserModelId: 'com.crabot.desktop' } as const
}
function windowsShortcutComplete(shortcut: ReturnType<Shell['readShortcutLink']>, prepared: PreparedInstallation): boolean {
  const details = windowsShortcutDetails(prepared)
  return sameWindowsPath(shortcut.target, details.target) && !shortcut.args && sameWindowsPath(shortcut.cwd, details.cwd)
    && sameWindowsPath(shortcut.icon, details.icon) && shortcut.iconIndex === details.iconIndex
    && shortcut.description === details.description && shortcut.appUserModelId === details.appUserModelId
}
async function syncWindowsDesktopShortcut(prepared: PreparedInstallation, options: {
  desktopDir: string; shell: Pick<Shell, 'writeShortcutLink' | 'readShortcutLink'>
  acceptableTargets?: readonly string[]; createIfMissing?: boolean
}) {
  try {
    const details = windowsShortcutDetails(prepared), targets = options.acceptableTargets ?? [details.target]
    const entry = path.join(options.desktopDir, 'Crabot.lnk'), stat = await present(entry)
    if (stat) {
      const parent = path.dirname(entry), canonical = await fs.realpath(parent)
      if (!sameWindowsPath(canonical, path.resolve(parent)) || !identity.isOwnedDirectory(parent)
        || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !identity.isOwnedFile(entry)) return
      const shortcut = options.shell.readShortcutLink(entry)
      if (shortcut.args || !targets.some(target => sameWindowsPath(shortcut.target, target))) return
      if (!windowsShortcutComplete(shortcut, prepared)) options.shell.writeShortcutLink(entry, 'update', details)
    } else if (options.createIfMissing) {
      await ownedDirectory(options.desktopDir)
      options.shell.writeShortcutLink(entry, 'create', details)
    }
  } catch {
    // Desktop shortcut is best-effort and never blocks install/upgrade or overwrites unrelated files.
  }
}
export async function registerInstallationEntries(prepared: PreparedInstallation, options: {
  home: string; platform: string; env: NodeJS.ProcessEnv; shell: Pick<Shell, 'writeShortcutLink' | 'readShortcutLink'>;
  desktopDir?: string; createDesktopShortcut?: boolean; registerMac?: (application: string) => Promise<unknown>
}) {
  const { home, platform, env, shell } = options, root = installation.readDesktopInstallation(prepared.installRoot)
  if (root.record.installation_id !== prepared.installation_id || prepared.guiRoot !== installation.desktopProgramPaths(root.root, prepared.selection, root.record).guiRoot) fail()
  const locator = await readInstallationLocator(home, platform, env)
  if (locator && (locator.install_root !== root.root || locator.installation_id !== prepared.installation_id)) fail()
  const registration = integrationRoot(home, platform, env)
  await ownedDirectory(registration)
  // Claim the user locator before publishing menus; concurrent installations of
  // different roots cannot both become the selected installation for this user.
  await writeUnchanged(path.join(registration, 'installation.json'), JSON.stringify({ schema_version: 1, owner: identity.inspectProcess(process.pid).owner,
    install_root: root.root, installation_id: prepared.installation_id }) + '\n')
  if (platform === 'darwin') {
    const applications = path.join(home, 'Applications'), alias = path.join(applications, 'Crabot.app'), application = path.join(prepared.guiRoot, 'Crabot.app')
    await ownedDirectory(applications)
    const stat = await present(alias)
    if (stat) {
      if (!stat.isSymbolicLink() || stat.uid !== process.getuid!() || await fs.realpath(alias) !== application) fail()
    } else await fs.symlink(application, alias, 'dir')
    const register = options.registerMac || (async app => promisify(execFile)('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', app], { timeout: 30_000, maxBuffer: 64 * 1024 }))
    await register(application)
    return
  }
  if (platform === 'win32') {
    registerWindowsUninstallEntry(prepared, prepared)
    const directory = path.join(env.APPDATA || path.join(home, 'AppData/Roaming'), 'Microsoft/Windows/Start Menu/Programs')
    await ownedDirectory(directory)
    const entry = path.join(directory, 'Crabot.lnk'), details = windowsShortcutDetails(prepared), stat = await present(entry)
    if (stat) {
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !identity.isOwnedFile(entry)) fail()
      const shortcut = shell.readShortcutLink(entry)
      if (!sameWindowsPath(shortcut.target, details.target) || shortcut.args) fail()
      if (!windowsShortcutComplete(shortcut, prepared) && !shell.writeShortcutLink(entry, 'update', details)) fail()
    } else if (!shell.writeShortcutLink(entry, 'create', details)) fail()
    await syncWindowsDesktopShortcut(prepared, { desktopDir: options.desktopDir ?? path.join(home, 'Desktop'), shell,
      createIfMissing: options.createDesktopShortcut === true })
    return
  }
  if (platform !== 'linux') fail()
  const applications = path.join(env.XDG_DATA_HOME || path.join(home, '.local/share'), 'applications')
  await ownedDirectory(applications)
  await writeUnchanged(path.join(applications, 'crabot.desktop'), desktopApplicationEntry(path.join(prepared.guiRoot, 'crabot-desktop'),
    path.join(prepared.guiRoot, 'resources/crabot.png'), prepared.installation_id))
}

function assertPairMember(prepared: PreparedInstallation, root: string, installationId: string) {
  const value = prepared.selection
  if (!value || value.schema_version !== 1 || Object.keys(value).sort().join(',') !== 'core_id,gui_id,schema_version,version'
    || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(value.version) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value.gui_id)
    || !/^[a-f0-9]{64}$/.test(value.core_id) || prepared.installRoot !== root || prepared.installation_id !== installationId
    || prepared.guiRoot !== installation.desktopProgramPaths(root, value).guiRoot || prepared.coreRoot !== installation.desktopProgramPaths(root, value).coreRoot) fail()
}
const samePair = (a: PreparedInstallation['selection'], b: PreparedInstallation['selection']) =>
  a.schema_version === b.schema_version && a.version === b.version && a.gui_id === b.gui_id && a.core_id === b.core_id
async function entryStat(file: string) {
  try { return await fs.lstat(file, { bigint: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}
async function replaceMenuText(file: string, source: string, target: string) {
  const stat = await entryStat(file)
  if (!stat) return // The existing target-only registration safely creates it.
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 16_384n
    || (process.platform === 'win32' ? !identity.isOwnedFile(file) : stat.uid !== BigInt(process.getuid!()))) fail()
  const current = await fs.readFile(file, 'utf8')
  if (current === target) return
  if (current !== source) fail()
  const temporary = file + '.tmp-' + randomUUID()
  try {
    if (process.platform === 'win32') identity.writePrivateFile(temporary, target)
    else await fs.writeFile(temporary, target, { flag: 'wx', mode: 0o600, flush: true })
    const latest = await fs.lstat(file, { bigint: true })
    if (!latest.isFile() || latest.isSymbolicLink() || latest.dev !== stat.dev || latest.ino !== stat.ino
      || await fs.readFile(file, 'utf8') !== source) fail()
    await fs.rename(temporary, file)
    if (process.platform !== 'win32') {
      const directory = await fs.open(path.dirname(file), 'r'); try { await directory.sync() } finally { await directory.close() }
    }
  } finally { await fs.rm(temporary, { force: true }) }
}

// Existing installation only. Caller owns verified program bytes and the common
// maintenance/selection lock. Source/target recognition is separate from fresh
// registration, which is reused only after the entry is absent or at its target.
export async function replaceInstallationEntries(source: PreparedInstallation, prepared: PreparedInstallation,
  options: Parameters<typeof registerInstallationEntries>[1]) {
  const root = installation.readDesktopSelection(prepared.installRoot), { home, platform, env, shell } = options
  assertPairMember(source, root.root, root.record.installation_id); assertPairMember(prepared, root.root, root.record.installation_id)
  if (!samePair(root.selection, source.selection) && !samePair(root.selection, prepared.selection)) fail()
  for (const directory of [prepared.guiRoot, prepared.coreRoot]) {
    const stat = await fs.lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink() || !identity.isOwnedDirectory(directory)) fail()
  }
  const locator = await readInstallationLocator(home, platform, env)
  if (!locator || locator.install_root !== root.root || locator.installation_id !== prepared.installation_id) fail()
  const registration = integrationRoot(home, platform, env)
  await ownedDirectory(registration)
  await writeUnchanged(path.join(registration, 'installation.json'), JSON.stringify({ schema_version: 1, owner: identity.inspectProcess(process.pid).owner,
    install_root: root.root, installation_id: prepared.installation_id }) + '\n')
  await replaceKnownDesktopMenu(source, prepared, options)
  if (options.platform === 'win32') registerWindowsUninstallEntry(source, prepared)
  await registerInstallationEntries(prepared, { ...options, createDesktopShortcut: false })
  const current = installation.readDesktopSelection(prepared.installRoot)
  if (current.record.installation_id !== root.record.installation_id
    || !samePair(current.selection, source.selection) && !samePair(current.selection, prepared.selection)) fail()
}

// Byte/path recognition only. Each caller retains its own lifecycle admission.
async function replaceKnownDesktopMenu(source: PreparedInstallation, prepared: PreparedInstallation,
  options: Parameters<typeof registerInstallationEntries>[1]) {
  const { home, platform, env, shell } = options
  if (platform === 'darwin') {
    const alias = path.join(home, 'Applications/Crabot.app'), stat = await entryStat(alias)
    const application = path.join(prepared.guiRoot, 'Crabot.app')
    if (stat) {
      if (!stat.isSymbolicLink() || stat.uid !== BigInt(process.getuid!())) fail()
      const existing = path.resolve(path.dirname(alias), await fs.readlink(alias))
      if (existing !== application) {
        if (existing !== path.join(source.guiRoot, 'Crabot.app')) fail()
        const temporary = path.join(path.dirname(alias), '.Crabot-update-' + randomUUID() + '.app')
        try {
          await fs.symlink(application, temporary, 'dir')
          const latest = await fs.lstat(alias, { bigint: true })
          if (!latest.isSymbolicLink() || latest.dev !== stat.dev || latest.ino !== stat.ino
            || path.resolve(path.dirname(alias), await fs.readlink(alias)) !== existing) fail()
          await fs.rename(temporary, alias)
        } finally { await fs.rm(temporary, { force: true }) }
      }
    }
  } else if (platform === 'win32') {
    const entry = path.join(env.APPDATA || path.join(home, 'AppData/Roaming'), 'Microsoft/Windows/Start Menu/Programs/Crabot.lnk')
    const stat = await present(entry), details = windowsShortcutDetails(prepared), sourceExecutable = path.join(source.guiRoot, 'Crabot.exe')
    if (stat) {
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !identity.isOwnedFile(entry)) fail()
      const shortcut = shell.readShortcutLink(entry)
      if (![sourceExecutable, details.target].some(target => sameWindowsPath(shortcut.target, target)) || shortcut.args) fail()
      if (!shell.writeShortcutLink(entry, 'update', details)) fail()
    }
    await syncWindowsDesktopShortcut(prepared, { desktopDir: options.desktopDir ?? path.join(home, 'Desktop'), shell,
      acceptableTargets: [sourceExecutable, details.target], createIfMissing: false })
  } else if (platform === 'linux') {
    const entry = path.join(env.XDG_DATA_HOME || path.join(home, '.local/share'), 'applications/crabot.desktop')
    const text = (member: PreparedInstallation) => desktopApplicationEntry(path.join(member.guiRoot, 'crabot-desktop'),
      path.join(member.guiRoot, 'resources/crabot.png'), member.installation_id)
    await replaceMenuText(entry, text(source), text(prepared))
  } else fail()
}

export async function registerRetainedInstallationEntries(prepared: PreparedInstallation,
  options: Parameters<typeof registerInstallationEntries>[1] & { operationId: string }) {
  const own = installation.readDesktopInstallation(prepared.installRoot)
  const record = removal.readDesktopRemoval(own.root)
  if (!record || record.operation_id !== options.operationId || !['removing', 'completed'].includes(record.phase)) fail()
  const source: PreparedInstallation = { installRoot: own.root, installation_id: own.record.installation_id,
    selection: record.source_selection, ...installation.desktopProgramPaths(own.root, record.source_selection, own.record) }
  assertPairMember(prepared, own.root, own.record.installation_id)
  const assertCurrent = () => {
    const current = installation.readDesktopPairReference(own.root)
    if (current.installation_id !== own.record.installation_id
      || !samePair(current.selection, source.selection) && !samePair(current.selection, prepared.selection)
      || JSON.stringify(removal.readDesktopRemoval(own.root)) !== JSON.stringify(record)) fail()
  }
  assertCurrent()
  for (const directory of [prepared.guiRoot, prepared.coreRoot]) {
    const stat = await fs.lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink() || !identity.isOwnedDirectory(directory)) fail()
  }
  const locator = await readInstallationLocator(options.home, options.platform, options.env)
  if (locator && (locator.install_root !== own.root || locator.installation_id !== prepared.installation_id)) fail()
  const registration = integrationRoot(options.home, options.platform, options.env)
  await ownedDirectory(registration)
  await writeUnchanged(path.join(registration, 'installation.json'), JSON.stringify({ schema_version: 1,
    owner: identity.inspectProcess(process.pid).owner, install_root: own.root, installation_id: prepared.installation_id }) + '\n')
  assertCurrent()
  await replaceKnownDesktopMenu(source, prepared, options)
  if (options.platform === 'win32') registerWindowsUninstallEntry(source, prepared)
  await registerInstallationEntries(prepared, { ...options, createDesktopShortcut: false })
  assertCurrent()
}
