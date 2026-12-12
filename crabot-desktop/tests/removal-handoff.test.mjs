import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import identity from '../../scripts/lib/process-identity.cjs'
import management from '../../scripts/lib/desktop-management.cjs'
import installation from '../../scripts/lib/desktop-installation.cjs'
import { removalProgramFiles, removalFileListText, removalHandoffText, assertRemovalDataTarget, removalHandoffName, removalListName } from '../dist/removal-plan.js'
import { runRemovalFromGui, stopForRemoval } from '../dist/removal-handoff.js'

const load = name => import(new URL('../../scripts/lib/' + name, import.meta.url).href)
const windows = process.platform === 'win32'
const privateJson = (file, value) => fs.writeFile(file, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 })
const parseHandoff = async file => {
  const bytes = await fs.readFile(file)
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe], 'UTF-16LE with a byte order mark')
  const sections = {}
  let section
  for (const line of bytes.subarray(2).toString('utf16le').split('\r\n')) {
    if (!line) continue
    if (line.startsWith('[')) { section = line.slice(1, -1); sections[section] = {}; continue }
    const equal = line.indexOf('=')
    sections[section][line.slice(0, equal)] = line.slice(equal + 1)
  }
  return sections
}
// An in-memory stand-in for the two native PATH calls of Windows.
function userPath(initial) {
  const state = { value: initial, calls: [] }
  return {
    state,
    readUserPath: () => state.value,
    removeUserPathDirectory(directory, prior) {
      state.calls.push([directory, prior])
      if (state.value !== prior) throw Object.assign(new Error('Current user PATH changed; retry removal'), { code: 'CRABOT_CLI_PATH' })
      const parts = state.value.split(';'), kept = parts.filter(part => part.replace(/^"|"$/g, '') !== directory)
      if (kept.length === parts.length) return false
      state.value = kept.join(';'); return true
    },
  }
}

const guiFiles = ['Crabot.exe', 'locales/en-US.pak', 'resources/desktop-release.json'], coreFiles = ['bin/crabot.exe', 'node.exe', 'python/python.exe']
// Everything the installer wrote, as `removalProgramFiles` lists it.
const installedFiles = deleteData => ['bin\\crabot.exe', 'program\\core\\bin\\crabot.exe', 'program\\core\\core-files.json', 'program\\core\\core-release.json',
  'program\\core\\desktop-host.json', 'program\\core\\node.exe', 'program\\core\\python\\python.exe', 'program\\desktop-payload.json',
  'program\\gui\\Crabot.exe', 'program\\gui\\locales\\en-US.pak', 'program\\gui\\resources\\desktop-release.json', ...(deleteData ? ['desktop-installation.json'] : [])].sort()
const installedDirectories = ['program\\core\\bin', 'program\\core\\python', 'program\\gui\\locales', 'program\\gui\\resources', 'program\\core', 'program\\gui', 'bin', 'program']

// A fixed-layout installation as the installer and first use leave it.
async function installed(t) {
  const parent = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'Crabot 卸载交接 ')))
  t.after(() => fs.rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const root = management.ensurePrivateDataRoot(path.join(parent, '安装 目录')), data = management.ensurePrivateDataRoot(path.join(root, 'data'))
  const stat = await fs.stat(root, { bigint: true })
  const record = { schema_version: 1, installation_id: randomUUID(), owner: identity.inspectProcess(process.pid).owner, install_root: root,
    root_identity: { dev: String(stat.dev), ino: String(stat.ino) }, paths: { app: 'program/gui', core: 'program/core', data: 'data', bin: 'bin' } }
  await privateJson(path.join(root, 'desktop-installation.json'), record)
  const put = async name => { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, 'program file; never run') }
  for (const name of [...guiFiles.map(name => 'program/gui/' + name), ...coreFiles.map(name => 'program/core/' + name),
    'program/core/core-release.json', 'program/core/desktop-host.json', 'bin/crabot.exe', 'uninstall.exe']) await put(name)
  await fs.writeFile(path.join(root, 'program/desktop-payload.json'), JSON.stringify({ selection: { version: '1.2.3' }, gui: Object.fromEntries(guiFiles.map(name => [name, { type: 'file' }])) }))
  await fs.writeFile(path.join(root, 'program/core/core-files.json'), JSON.stringify({ files: Object.fromEntries(coreFiles.map(name => [name, { type: 'file' }])) }))
  // Mixed in after installation: outside every list, so it must stay.
  await put('program/core/crabot-agent/__pycache__/x.pyc'); await put('notes.txt')
  await fs.writeFile(path.join(data, 'user-sentinel'), 'kept data')
  await fs.mkdir(path.join(data, 'workspaces/default'), { recursive: true }); await fs.writeFile(path.join(data, 'workspaces/default/report.md'), 'work product')
  // The `crabot` command as the application registers it for this installation.
  const local = management.ensurePrivateDataRoot(path.join(parent, 'AppData/Local')), prefix = path.join(local, 'Crabot', 'cli')
  await fs.mkdir(path.join(local, 'Crabot', 'desktop-integration'), { recursive: true }); await fs.mkdir(prefix, { recursive: true })
  const command = path.join(prefix, 'crabot.cmd'), pointer = path.join(prefix, '.crabot-desktop-core'), metadata = path.join(prefix, '.crabot-desktop-cli.json')
  const locator = path.join(local, 'Crabot', 'desktop-integration', 'installation.json')
  const text = await load('desktop-cli-text.mjs')
  await fs.writeFile(command, text.windowsPairedCommand)
  await fs.symlink(root, pointer, windows ? 'junction' : 'dir')
  await fs.writeFile(metadata, JSON.stringify({ schema_version: 2, install_root: root }) + '\n')
  await fs.writeFile(locator, JSON.stringify({ schema_version: 1, owner: record.owner, install_root: root, installation_id: record.installation_id }) + '\n')
  const handoff = path.join(root, removalHandoffName), fence = path.join(root, '.desktop-removal.json')
  const pathState = userPath('C:\\Windows;' + prefix), events = []
  const desktop = path.join(parent, 'Desktop/Crabot.lnk')
  const options = { installRoot: root, home: parent, env: { LOCALAPPDATA: local }, guiPid: 4242, programsMenu: path.join(parent, 'Start Menu/Crabot.lnk'), desktop, load,
    identity: { inspectProcess: identity.inspectProcess, readUserPath: pathState.readUserPath, removeUserPathDirectory: pathState.removeUserPathDirectory },
    unregisterLoginItem: async () => { events.push('login-item') }, notifyPathChange: async () => { events.push('path-notified') },
    uninstallerExists: existsSync, shortcutOwned: file => file === desktop, startUninstaller: async uninstaller => { events.push(['start', uninstaller]) } }
  const run = async (confirmed = true, deleteData = false) => {
    options.confirm = async facts => { events.push(['confirm', facts.continuing, facts.resuming]); return { confirmed, deleteData } }
    return runRemovalFromGui(options)
  }
  return { parent, root, data, record, prefix, command, pointer, metadata, locator, handoff, list: path.join(root, removalListName), fence, pathState, events, options, run }
}

test('the removal list is exactly what the installer wrote, deepest directory first', () => {
  const entry = { type: 'file' }
  const plan = removalProgramFiles({ gui: Object.fromEntries(guiFiles.map(name => [name, entry])) }, { files: Object.fromEntries(coreFiles.map(name => [name, entry])) }, ['desktop-installation.json'])
  assert.deepEqual(plan.files, installedFiles(true))
  assert.deepEqual(plan.directories, installedDirectories)
  assert.ok(plan.directories.indexOf('program\\gui\\locales') < plan.directories.indexOf('program\\gui'), 'a directory follows its contents')
  // The records the installer always writes are listed even with empty inventories.
  assert.deepEqual(removalProgramFiles({ gui: {} }, { files: {} }).directories, ['program\\core', 'bin', 'program'])
})
for (const name of ['../outside.exe', '/absolute.exe', 'a\\stream.exe', 'a:b', 'a//b', './a', 'a/./b']) test('a path that could leave the installation root is never handed over: ' + name, () => {
  assert.throws(() => removalProgramFiles({ gui: { [name]: {} } }, { files: {} }), { code: 'CRABOT_DESKTOP_INSTALLATION' })
  assert.throws(() => removalProgramFiles({ gui: {} }, { files: { [name]: {} } }), { code: 'CRABOT_DESKTOP_INSTALLATION' })
})
test('the handoff is UTF-16LE with a byte order mark and carries every fact the removal program needs', () => {
  const id = randomUUID()
  const bytes = removalHandoffText({ installationId: id, guiPid: 7, deleteData: true, dataDir: 'D:\\数据 目录', startMenuLink: true, desktopLink: false },
    { files: ['bin\\crabot.exe', 'program\\gui\\Crabot.exe'], directories: ['program\\gui', 'bin'] })
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe])
  assert.equal(bytes.subarray(2).toString('utf16le'), '[removal]\r\ninstallation_id=' + id + '\r\ngui_pid=7\r\ndelete_data=1\r\ndata_dir=D:\\数据 目录\r\nstart_menu_link=1\r\ndesktop_link=0\r\n'
    + 'file_count=2\r\ndir_count=2\r\n')
})
test('the removal list is printable ASCII text, files then directories, every line ending with CRLF', () => {
  const bytes = removalFileListText({ files: ['bin\\crabot.exe', 'program\\gui\\Crabot.exe'], directories: ['program\\gui', 'bin'] })
  assert.equal(bytes.toString('ascii'), 'bin\\crabot.exe\r\nprogram\\gui\\Crabot.exe\r\nprogram\\gui\r\nbin\r\n')
  assert.deepEqual([...bytes.subarray(0, 3)], [0x62, 0x69, 0x6e], 'no byte order mark')
  for (const files of [['说明.exe'], [''], ['tab' + String.fromCharCode(9) + 'name']])
    assert.throws(() => removalFileListText({ files, directories: [] }), { code: 'CRABOT_DESKTOP_INSTALLATION' }, files.join())
  assert.equal(removalFileListText({ files: [], directories: [] }).length, 0)
})
test('a name outside printable ASCII is kept and reported instead of being listed', () => {
  const plan = removalProgramFiles({ gui: { '说明.txt': {} } }, { files: {} })
  assert.deepEqual(plan.unlisted, ['program\\gui\\说明.txt'], 'the reported name is relative to the installation root')
  assert.equal(plan.files.includes('说明.txt'), false); assert.equal(plan.directories.includes('program\\gui'), false)
})
for (const [changed, facts] of [
  ['id', { installationId: '../another' }], ['pid', { guiPid: -1 }], ['newline', { dataDir: 'D:\\data\r\n[files]\r\n0=..\\x' }],
  ['leading space', { dataDir: ' D:\\data' }], ['trailing space', { dataDir: 'D:\\data ' }],
]) test('a handoff with a fact that cannot be written down is refused: ' + changed, () => {
  const base = { installationId: randomUUID(), guiPid: 7, deleteData: false, dataDir: 'D:\\data', startMenuLink: false, desktopLink: false, ...facts }
  assert.throws(() => removalHandoffText(base, { files: [], directories: [] }), { code: 'CRABOT_DESKTOP_INSTALLATION' })
})
test('the data directory may be inside or beside the installation, but never the root, an ancestor, a filesystem root or the home directory', () => {
  const root = path.resolve(tmpdir(), 'Crabot 安装'), home = path.resolve(tmpdir(), 'home')
  assert.doesNotThrow(() => assertRemovalDataTarget(path.join(root, 'data'), root, home))
  assert.doesNotThrow(() => assertRemovalDataTarget(path.resolve(tmpdir(), 'elsewhere', 'data'), root, home))
  for (const target of [root, path.dirname(root), tmpdir(), path.parse(root).root, home, path.dirname(home), 'relative/data'])
    assert.throws(() => assertRemovalDataTarget(target, root, home), { code: 'CRABOT_DESKTOP_INSTALLATION' }, target)
})

test('stopping for removal is the normal stop and simply returns when nothing runs', async t => {
  const f = await installed(t)
  await stopForRemoval({ dataDir: f.data, load })
  assert.deepEqual((await fs.readdir(f.data)).sort(), ['cli.lock', 'user-sentinel', 'workspaces'], 'the lifecycle lock is the only thing the stop leaves behind')
})

test('a missing removal program fails before anything is confirmed, stopped or written', async t => {
  const f = await installed(t)
  await fs.rm(path.join(f.root, 'uninstall.exe'))
  const result = await f.run()
  assert.equal(result.outcome, 'failed'); assert.equal(result.stage, 'checked')
  assert.match(result.error.message, /缺少卸载程序/)
  assert.deepEqual(f.events, [])
  assert.equal(existsSync(f.fence), false); assert.equal(existsSync(f.handoff), false)
})
test('cancelling at the confirmation changes nothing', async t => {
  const f = await installed(t)
  assert.deepEqual(await f.run(false), { outcome: 'cancelled' })
  assert.deepEqual(f.events, [['confirm', false, false]])
  assert.equal(existsSync(f.fence), false); assert.equal(existsSync(f.handoff), false)
  assert.equal(existsSync(f.command), true); assert.deepEqual(f.pathState.state.calls, [])
})
test('a stop that cannot be confirmed leaves the installation untouched', async t => {
  const f = await installed(t)
  const stopped = Object.assign(new Error('停止进程失败（PID 1：终止后仍未退出）；运行记录已保留。'), { code: 'CRABOT_STOP_INCOMPLETE' })
  const options = { ...f.options, load: name => name === 'instance-controller.mjs' ? Promise.resolve({ stopInstance: async () => { throw stopped } }) : load(name) }
  options.confirm = async () => ({ confirmed: true, deleteData: false })
  assert.deepEqual(await runRemovalFromGui(options), { outcome: 'failed', stage: 'checked', error: stopped })
  assert.equal(existsSync(f.fence), false); assert.equal(existsSync(f.handoff), false)
  assert.equal(existsSync(f.command), true); assert.deepEqual(f.pathState.state.calls, [])
})
for (const deleteData of [false, true]) test('a confirmed removal stops, releases the OS entries, writes the handoff and starts the removal program: deleteData=' + deleteData, async t => {
  const f = await installed(t)
  const result = await f.run(true, deleteData)
  assert.equal(result.outcome, 'handed-off'); assert.deepEqual(result.retained, [])
  assert.deepEqual(f.events.filter(event => !['login-item', 'path-notified'].includes(event)), [['confirm', false, false], ['start', path.join(f.root, 'uninstall.exe')]])
  assert.equal(f.events.filter(event => event === 'login-item').length, 1)
  assert.equal(f.events.filter(event => event === 'path-notified').length, 1)
  // The unfinished state carries only the installation identity.
  assert.deepEqual(JSON.parse(readFileSync(f.fence, 'utf8')), { schema_version: 2, installation_id: f.record.installation_id })
  const handoff = await parseHandoff(f.handoff)
  assert.deepEqual(handoff.removal, { installation_id: f.record.installation_id, gui_pid: '4242', delete_data: deleteData ? '1' : '0', data_dir: f.data,
    start_menu_link: '0', desktop_link: '1', file_count: String(installedFiles(deleteData).length), dir_count: String(installedDirectories.length) })
  assert.deepEqual(Object.keys(handoff), ['removal'], 'only the facts live in the profile file')
  assert.equal(await fs.readFile(f.list, 'ascii'), [...installedFiles(deleteData), ...installedDirectories].map(line => line + '\r\n').join(''))
  // OS entries of this installation are gone; the data is not touched by the GUI.
  for (const file of [f.command, f.pointer, f.metadata, f.locator]) assert.equal(existsSync(file), false, file)
  assert.deepEqual(f.pathState.state.calls, [[f.prefix, 'C:\\Windows;' + f.prefix]])
  assert.equal(f.pathState.state.value, 'C:\\Windows')
  assert.equal(await fs.readFile(path.join(f.data, 'user-sentinel'), 'utf8'), 'kept data')
  assert.equal(await fs.readFile(path.join(f.data, 'workspaces/default/report.md'), 'utf8'), 'work product')
  // Nothing of this installation starts from now on.
  assert.throws(() => installation.readDesktopSelection(f.root), { code: 'CRABOT_DESKTOP_REMOVAL_PENDING' })
})
test('whole folders are named in the handoff and in the list only when there are any, and then before the directories', () => {
  const facts = { installationId: randomUUID(), guiPid: 7, deleteData: false, dataDir: 'D:\\data', startMenuLink: false, desktopLink: false }
  // A handoff without one reads exactly as a published version wrote it.
  assert.equal(removalHandoffText(facts, { files: [], directories: [] }).toString('utf16le').includes('tree_count'), false)
  assert.ok(removalHandoffText(facts, { files: [], directories: [], trees: ['program\\core\\.scrapling-runtime-a'] }).toString('utf16le').endsWith('dir_count=0\r\ntree_count=1\r\n'))
  assert.equal(removalFileListText({ files: ['a.exe'], trees: ['program\\core\\.scrapling-runtime-a'], directories: ['program'] }).toString('ascii'),
    'a.exe\r\nprogram\\core\\.scrapling-runtime-a\r\nprogram\r\n')
})
test('folders the product prepared inside the core programs are handed over whole, upgrades included; look-alikes stay and are named', async t => {
  const f = await installed(t)
  const core = path.join(f.root, 'program/core')
  // Two versions: the one in use and the one an upgrade left behind.
  for (const name of ['.scrapling-runtime-new', '.scrapling-runtime-old']) {
    await fs.mkdir(path.join(core, name, 'browsers'), { recursive: true }); await fs.writeFile(path.join(core, name, 'browsers', 'chrome.exe'), 'runtime; never run')
  }
  await fs.mkdir(path.join(core, '.scrapling-runtime-说明'), { recursive: true })
  // A file and a link of that naming may lead somewhere else, and a folder of
  // another naming is not the product's: none of them is handed over.
  await fs.writeFile(path.join(core, '.scrapling-runtime-note.txt'), 'user file')
  await fs.mkdir(path.join(f.parent, 'elsewhere'), { recursive: true })
  await fs.symlink(path.join(f.parent, 'elsewhere'), path.join(core, '.scrapling-runtime-link'), windows ? 'junction' : 'dir')
  await fs.mkdir(path.join(core, '.other-runtime'), { recursive: true })
  const result = await f.run(true, false)
  assert.equal(result.outcome, 'handed-off')
  assert.deepEqual([...result.retained].sort(), [
    '名称像运行时文件夹，但不是普通文件夹，已保留：program/core/.scrapling-runtime-link',
    '名称像运行时文件夹，但不是普通文件夹，已保留：program/core/.scrapling-runtime-note.txt',
    '名称含非英文字符，未列入卸载清单：program\\core\\.scrapling-runtime-说明'].sort())
  const handoff = await parseHandoff(f.handoff)
  assert.equal(handoff.removal.tree_count, '2')
  assert.equal(handoff.removal.dir_count, String(installedDirectories.length))
  // The folders go once the files are gone and before the directories that hold them.
  assert.equal(await fs.readFile(f.list, 'ascii'), [...installedFiles(false), 'program\\core\\.scrapling-runtime-new', 'program\\core\\.scrapling-runtime-old', ...installedDirectories]
    .map(line => line + '\r\n').join(''))
  // The application itself deletes nothing.
  for (const name of ['.scrapling-runtime-new/browsers/chrome.exe', '.scrapling-runtime-说明', '.scrapling-runtime-note.txt', '.other-runtime']) {
    assert.equal(existsSync(path.join(core, name)), true, name)
  }
})
test('when the unfinished state cannot be written, the handoff is taken back', async t => {
  const f = await installed(t)
  const refusal = Object.assign(new Error('private state unavailable'), { code: 'EACCES' })
  const options = { ...f.options, load: name => name === 'desktop-removal-pending.mjs'
    ? Promise.resolve({ writeDesktopRemovalPending: async () => { throw refusal } }) : load(name) }
  options.confirm = async () => ({ confirmed: true, deleteData: false })
  assert.deepEqual(await runRemovalFromGui(options), { outcome: 'failed', stage: 'stopped', error: refusal })
  // Left alone, the handoff would let the removal program delete later without anyone confirming.
  assert.equal(existsSync(f.handoff), false); assert.equal(existsSync(f.list), false); assert.equal(existsSync(f.fence), false)
})
test('a removal program that cannot be started leaves a resumable state and reports how far it got', async t => {
  const f = await installed(t)
  const failure = new Error('spawn EACCES')
  const options = { ...f.options, startUninstaller: async () => { throw failure } }
  options.confirm = async () => ({ confirmed: true, deleteData: false })
  assert.deepEqual(await runRemovalFromGui(options), { outcome: 'failed', stage: 'prepared', error: failure })
  assert.equal(existsSync(f.fence), true); assert.equal(existsSync(f.handoff), true)
})
test('entries that belong to another installation are kept and reported', async t => {
  const f = await installed(t)
  await fs.writeFile(f.metadata, JSON.stringify({ schema_version: 2, install_root: path.join(f.parent, 'another-install') }) + '\n')
  await fs.writeFile(f.locator, JSON.stringify({ schema_version: 1, owner: f.record.owner, install_root: path.join(f.parent, 'another-install'), installation_id: randomUUID() }) + '\n')
  const result = await f.run()
  assert.equal(result.outcome, 'handed-off')
  assert.deepEqual(result.retained, ['另一份安装的 crabot 命令已保留：' + f.command, '另一份安装的入口定位已保留：' + f.locator])
  for (const file of [f.command, f.pointer, f.metadata, f.locator]) assert.equal(existsSync(file), true, file)
  assert.deepEqual(f.pathState.state.calls, [], 'the PATH of another installation is never touched')
  assert.equal(existsSync(f.fence), true)
})
test('a customized command file is kept while the PATH entry of this installation is still removed', async t => {
  const f = await installed(t)
  await fs.writeFile(f.command, '@echo off\r\necho custom\r\n')
  const result = await f.run()
  assert.equal(result.outcome, 'handed-off')
  assert.deepEqual(result.retained, ['已保留自定义的 crabot 命令：' + f.command])
  assert.equal(existsSync(f.command), true); assert.equal(existsSync(f.pointer), false); assert.equal(existsSync(f.metadata), false)
  assert.equal(f.pathState.state.value, 'C:\\Windows')
})
test('a failed PATH removal is reported and never stops the removal', async t => {
  const f = await installed(t)
  const refusal = Object.assign(new Error('Cannot remove CLI from current user PATH'), { code: 'CRABOT_CLI_PATH' })
  const options = { ...f.options, identity: { ...f.options.identity, removeUserPathDirectory: () => { throw refusal } } }
  options.confirm = async () => ({ confirmed: true, deleteData: false })
  const result = await runRemovalFromGui(options)
  assert.equal(result.outcome, 'handed-off')
  assert.deepEqual(result.retained, ['用户 PATH 中的命令目录未能移除：' + refusal.message])
  assert.equal(existsSync(f.command), false, 'the registered command file still goes')
  assert.equal(existsSync(f.fence), true)
})
test('an installation without the crabot command leaves the PATH and the command directory alone', async t => {
  const f = await installed(t)
  for (const file of [f.command, f.metadata]) await fs.rm(file)
  await fs.unlink(f.pointer)
  const result = await f.run()
  assert.equal(result.outcome, 'handed-off'); assert.deepEqual(result.retained, [])
  assert.deepEqual(f.pathState.state.calls, [])
  assert.equal(existsSync(f.locator), false, 'the locator still names this installation and is removed')
})
test('an unfinished removal left by a released version is continued without rewriting its record', async t => {
  const f = await installed(t)
  const legacy = { schema_version: 1, installation_id: f.record.installation_id, operation_id: randomUUID(), phase: 'stopping',
    source_selection: { schema_version: 1, version: '1.2.3', gui_id: randomUUID(), core_id: 'a'.repeat(64) }, proof_sha256: 'b'.repeat(64) }
  await privateJson(f.fence, legacy)
  const result = await f.run()
  assert.equal(result.outcome, 'handed-off')
  assert.deepEqual(f.events[0], ['confirm', true, false], 'the user is told that this continues an earlier removal')
  assert.equal(await fs.readFile(f.fence, 'utf8'), JSON.stringify(legacy) + '\n')
  assert.equal(existsSync(f.handoff), true)
})
test('an interrupted removal is continued from the handoff it already wrote, even with the programs half gone', async t => {
  const f = await installed(t)
  assert.equal((await f.run()).outcome, 'handed-off')
  const handoff = await fs.readFile(f.handoff), list = await fs.readFile(f.list)
  // What the removal program may leave behind when it is stopped halfway: part
  // of the programs is gone, the lists are made from included.
  for (const name of ['core-files.json', 'core-release.json', 'node.exe']) await fs.rm(path.join(f.root, 'program/core', name))
  await fs.rm(path.join(f.root, 'program/desktop-payload.json'))
  f.events.length = 0
  // The box is not offered again, and a request to delete data changes nothing now.
  const result = await f.run(true, true)
  assert.equal(result.outcome, 'handed-off')
  assert.deepEqual(f.events.filter(event => Array.isArray(event)), [['confirm', true, true], ['start', path.join(f.root, 'uninstall.exe')]])
  assert.deepEqual(await fs.readFile(f.handoff), handoff, 'the earlier handoff is used as it is')
  assert.deepEqual(await fs.readFile(f.list), list, 'the earlier list is used as it is')
  assert.equal(await fs.readFile(path.join(f.data, 'user-sentinel'), 'utf8'), 'kept data')
})
test('deleting the data is refused when its location cannot be verified, before any handoff is written', async t => {
  const f = await installed(t)
  // The binding names the parent of the installation root: never a data target.
  const above = path.dirname(f.root), identity_ = await fs.stat(above, { bigint: true })
  await fs.rm(path.join(f.root, 'desktop-installation.json'))
  await privateJson(path.join(f.root, 'desktop-installation.json'), { ...f.record, schema_version: 2, paths: { app: 'program/gui', core: 'program/core', bin: 'bin' },
    data_dir: above, data_identity: { dev: String(identity_.dev), ino: String(identity_.ino) } })
  const result = await f.run(true, true)
  assert.equal(result.outcome, 'failed')
  assert.equal(result.stage, 'stopped', 'the service was already stopped; no program was touched')
  assert.match(result.error.message, /数据目录位置无法核对/)
  assert.equal(existsSync(f.fence), false); assert.equal(existsSync(f.handoff), false)
  assert.deepEqual(f.events.filter(event => Array.isArray(event) && event[0] === 'start'), [])
  assert.equal(await fs.readFile(path.join(f.root, 'notes.txt'), 'utf8'), 'program file; never run')
})
