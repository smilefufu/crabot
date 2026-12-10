// Pure facts for the removal program. No file system, OS or Electron access
// happens here: the GUI writes these down, the standard uninstaller reads them
// back after the GUI is gone.
import path from 'node:path'

export const removalHandoffName = '.desktop-removal-handoff.ini'

const fail = (message: string): never => { throw Object.assign(new Error(message), { code: 'CRABOT_DESKTOP_INSTALLATION' }) }

// Only what the installer itself wrote, by path relative to the installation
// root. Whether a listed file was changed later does not matter, and anything
// added later is not listed and therefore stays.
export function removalProgramFiles(payload: { gui: Record<string, unknown> }, core: { files: Record<string, unknown> }, extra: readonly string[] = []) {
  const files = new Set<string>(), directories = new Set<string>()
  const add = (relative: string) => {
    const parts = relative.split('/')
    // A path that could leave the installation root or name a stream is never
    // handed to the uninstaller, which deletes each line as written.
    if (!relative || parts.some(part => !part || part === '.' || part === '..' || /[\\"<>|?*:\u0000-\u001f]/.test(part))) fail('程序清单包含无法核对的路径，未开始卸载。')
    files.add(parts.join('\\'))
    for (let depth = 1; depth < parts.length; depth++) directories.add(parts.slice(0, depth).join('\\'))
  }
  for (const name of Object.keys(core.files)) add('program/core/' + name)
  // The core inventory leaves its own three records out; the installer writes them beside it.
  for (const name of ['core-files.json', 'core-release.json', 'desktop-host.json']) add('program/core/' + name)
  for (const name of Object.keys(payload.gui)) add('program/gui/' + name)
  for (const name of ['program/desktop-payload.json', 'bin/crabot.exe', ...extra]) add(name)
  const depth = (value: string) => value.split('\\').length
  // Deepest first: a directory is only tried once everything below it is gone.
  return { files: [...files].sort(), directories: [...directories].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1)) }
}

// The data directory comes from the installation's own binding. It is never the
// installation root, any of its ancestors, a filesystem root, the home directory
// or any of the home directory's ancestors.
export function assertRemovalDataTarget(dataDir: string, installRoot: string, home: string) {
  const within = (parent: string, child: string) => { const relative = path.relative(parent, child); return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative) }
  const target = path.resolve(dataDir), root = path.resolve(installRoot)
  if (!dataDir || !path.isAbsolute(dataDir) || target === root || within(target, root)
    || path.dirname(target) === target || target === path.resolve(home) || within(target, path.resolve(home))) fail('数据目录位置无法核对，未删除应用数据。')
}

export interface RemovalHandoffFacts {
  installationId: string; guiPid: number; deleteData: boolean; dataDir: string; startMenuLink: boolean; desktopLink: boolean
}

// UTF-16LE with a BOM, so the Windows profile API keeps a non-ASCII data path
// intact. The file list itself consists of program paths only.
export function removalHandoffText(facts: RemovalHandoffFacts, programs: { files: string[]; directories: string[] }): Buffer {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(facts.installationId) || !Number.isSafeInteger(facts.guiPid) || facts.guiPid < 0) fail('卸载交接信息无法核对，未开始卸载。')
  const line = (value: string | number) => {
    const text = String(value)
    if (/[\r\n\0]/.test(text) || /^\s|\s$/.test(text)) fail('卸载交接信息无法核对，未开始卸载。')
    return text
  }
  const lines = ['[removal]', `installation_id=${line(facts.installationId)}`, `gui_pid=${line(facts.guiPid)}`, `delete_data=${facts.deleteData ? 1 : 0}`,
    `data_dir=${line(facts.dataDir)}`, `start_menu_link=${facts.startMenuLink ? 1 : 0}`, `desktop_link=${facts.desktopLink ? 1 : 0}`,
    `file_count=${line(programs.files.length)}`, `dir_count=${line(programs.directories.length)}`, '[files]',
    ...programs.files.map((file, index) => `${index}=${line(file)}`), '[dirs]', ...programs.directories.map((directory, index) => `${index}=${line(directory)}`)]
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lines.join('\r\n') + '\r\n', 'utf16le')])
}
