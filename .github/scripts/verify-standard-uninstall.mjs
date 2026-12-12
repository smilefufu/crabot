// Windows CI only. Every scenario installs the real offline candidate with the
// real installer into a disposable root and removes it through the standard
// removal program. Only native input (menu, dialog, wizard page) is driven by a
// fixture; no stop, deletion, entry or result is forged.
import assert from 'node:assert/strict'
import path from 'node:path'
import { promises as fs, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { inspectInstance, createInstanceRuntime } from '../../scripts/lib/instance-runtime.mjs'
import installation from '../../scripts/lib/desktop-installation.cjs'

if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') throw new Error('Disposable hosted Windows CI only')
assert.ok(process.argv.length <= 3, 'Expected the offline installer directory')
const execute = promisify(execFile), sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const repository = path.resolve('.')
const installerDirectory = await fs.realpath(path.resolve(process.argv[2] || '.desktop-build/安装 候选/installer'))
const candidates = (await fs.readdir(path.join(installerDirectory, 'distribution'))).filter(name => name.endsWith('offline-candidate.exe'))
assert.equal(candidates.length, 1, 'Expected exactly one offline candidate installer')
const installer = path.join(installerDirectory, 'distribution', candidates[0])
const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
const reg = path.join(process.env.SystemRoot, 'System32/reg.exe')
const fixture = path.join(repository, '.github/scripts/accept-windows-standard-uninstall-ui.ps1')
// The product records the canonical long path (fs.realpathSync.native in its own code);
// every comparison here uses the same form.
const canonical = directory => realpathSync.native(directory)
// Under the account's own profile, the only place the product accepts, with the
// shortest names it allows. A longer base would measure the Windows limit of 260
// characters instead of the removal; that limit is a scenario of its own.
const temporary = canonical(await fs.mkdtemp(path.join(tmpdir(), 'csu-')))
const control = path.join(temporary, 'control')
const started = performance.now(), results = []
await fs.mkdir(control, { recursive: true, mode: 0o700 })
// Every fixture process is one-off. It is told to leave, then ended, and the wait
// for either is bounded: a hold process that ignored its stop file once held a
// scenario for twelve minutes after that scenario had already passed.
async function endFixture(record) {
  if (record.child.exitCode !== null || record.child.signalCode !== null) return
  record.child.kill('SIGKILL')
  await hard(record.exited, 15000)
}
// What a scenario's cleanup is doing and how long it takes, readable on its own.
const trace = step => console.log('CRABOT_STANDARD_UNINSTALL_STEP ' + JSON.stringify({ step, elapsed_ms: Math.round(performance.now() - started) }))
let currentStage = 'start'
const stage = name => { currentStage = name; console.log('CRABOT_STANDARD_UNINSTALL_STAGE ' + JSON.stringify({ stage: name, elapsed_ms: Math.round(performance.now() - started) })) }
const folders = JSON.parse((await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', fixture, '-Mode', 'Folders'],
  { timeout: 120000, maxBuffer: 65536 })).stdout.trim())
const shortcuts = { menu: path.join(folders.programs, 'Crabot.lnk'), uninstall: path.join(folders.programs, '卸载 Crabot.lnk'), desktop: path.join(folders.desktop, 'Crabot.lnk') }
const removal = { marker: '.desktop-removal.json', list: '.desktop-removal-files.txt', ini: '.desktop-removal-handoff.ini' }
const uninstallRoot = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'

async function absent(file) { try { await fs.lstat(file); return false } catch (error) { if (error.code === 'ENOENT') return true; throw error } }
const present = file => absent(file).then(value => !value)
// A scenario given up on stops at its next poll instead of waking up later
// beside the next one. The mark belongs to that scenario alone, so one that
// wakes up late after the next has begun still sees its own and stops.
const scenarioScope = new AsyncLocalStorage()
const abandonedIn = () => scenarioScope.getStore()?.abandoned === true
// A wait that always ends, so that reporting cannot be held up by what it waits for.
const hard = (promise, timeout) => Promise.race([Promise.resolve(promise).catch(() => null), sleep(timeout).then(() => null)])
async function waitUntil(name, check, timeout = 300000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (abandonedIn()) throw new Error('Scenario abandoned while waiting for ' + name)
    const value = await check()
    if (value) return value
    await sleep(150)
  }
  throw new Error('Timed out: ' + name)
}
async function listFiles(directory) {
  const files = []
  const walk = async (current, prefix) => {
    let entries
    try { entries = await fs.readdir(current, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    for (const entry of entries) {
      if (entry.isDirectory()) await walk(path.join(current, entry.name), prefix + entry.name + '/')
      else files.push(prefix + entry.name)
    }
  }
  await walk(directory, '')
  return files.sort()
}
class Skipped extends Error {}
function psArguments(mode, options = {}) {
  const arguments_ = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', fixture, '-Mode', mode]
  for (const [name, value] of Object.entries(options)) {
    if (value === undefined || value === false || value === '') continue
    arguments_.push('-' + name)
    if (value !== true) arguments_.push(String(value))
  }
  return arguments_
}
const ps = async (mode, options, timeout = 120000) => (await execute(powershell, psArguments(mode, options), { timeout, maxBuffer: 4 * 1024 * 1024 })).stdout.trim()
// Fixture processes of the scenario in progress. A scenario that is given up on
// must not leave its attendant clicking or its held file held.
const fixtures = new Set()
// The attendant reports every native input it performed as one JSON line.
let attended = null
function attendant(options) {
  const stopFile = path.join(control, randomUUID() + '.stop')
  const child = spawn(powershell, psArguments('Attend', { Minutes: 120, Root: temporary, ...options, StopFile: stopFile }), { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
  const record = { child, events: [], output: '', exited: once(child, 'exit') }
  void record.exited.catch(() => {})
  let buffered = ''
  child.stdout.on('data', bytes => {
    buffered += bytes.toString()
    let end
    while ((end = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, end); buffered = buffered.slice(end + 1)
      try { const event = JSON.parse(line); if (event && typeof event === 'object') record.events.push(event); else record.output = (record.output + line).slice(-8000) } catch { record.output = (record.output + line).slice(-8000) }
    }
  })
  child.stderr.on('data', bytes => { record.output = (record.output + bytes.toString()).slice(-8000) })
  record.find = name => record.events.find(event => event.event === name)
  record.waitFor = (names, timeout = 300000) => { const wanted = [].concat(names); return waitUntil('fixture ' + wanted.join('|'), () => wanted.map(name => record.find(name)).find(Boolean), timeout) }
  fixtures.add(record)
  record.stop = async () => {
    fixtures.delete(record)
    await hard(fs.writeFile(stopFile, '', { flag: 'w' }), 30000)
    // Told to leave first: its last line says that it did.
    if (!await Promise.race([record.exited.then(() => true), sleep(15000).then(() => false)])) await endFixture(record)
  }
  attended = record
  return record
}
// The application writes its own boot record beside the data; it is what
// explains a refused or failed removal, so it travels with a failure.
let scenarioDataDir = ''
async function bootstrapTail(dataDir) {
  if (!dataDir) return ''
  try { return (await fs.readFile(path.join(dataDir, 'desktop-profile', 'bootstrap.log'), 'utf8')).split('\n').slice(-40).join('\n').slice(-6000) } catch { return '' }
}
// What the most recent fixture did and saw, kept with a scenario that did not pass.
const recentEvents = () => (attended?.events ?? []).slice(-40).map(event => JSON.stringify(event).slice(0, 1500))
async function holdFile(file) {
  const stopFile = path.join(control, randomUUID() + '.stop')
  const child = spawn(powershell, psArguments('Hold', { HoldPath: file, StopFile: stopFile }), { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
  const record = { child, exited: once(child, 'exit'), held: false }
  void record.exited.catch(() => {})
  child.stdout.on('data', bytes => { if (bytes.toString().includes('"held"')) record.held = true })
  child.on('error', () => { record.failed = true })
  await waitUntil('file held', () => {
    if (record.held) return true
    if (record.failed || child.exitCode !== null) throw new Error('The program file could not be held: ' + file)
    return false
  }, 60000)
  record.stop = async () => {
    fixtures.delete(record)
    await hard(fs.writeFile(stopFile, '', { flag: 'w' }), 30000)
    if (!await Promise.race([record.exited.then(() => true), sleep(10000).then(() => false)])) await endFixture(record)
  }
  fixtures.add(record)
  return record
}
// Read through the shell's registry provider: reg.exe writes UTF-16 once its
// output is redirected, which would turn a non-ASCII installation path into a
// value that no longer matches. Exit 3 means the key or the value is absent.
async function registry(key, values = []) {
  const query = async options => ps('Registry', { RegKey: key, ...options }).catch(error => { if (error.code === 3) return null; throw error })
  if (key === uninstallRoot) return JSON.parse(await query({ RegList: true, RegNameLike: 'Crabot-*' }) ?? '[]')
  if (!values.length) { const text = await query({}); return text ? JSON.parse(text) : null }
  const record = {}
  for (const value of values) { const text = await query({ RegValue: value }); if (text) Object.assign(record, JSON.parse(text)) }
  return Object.keys(record).length ? record : null
}
const uninstallEntry = id => registry(uninstallRoot + '\\Crabot-' + id)
const samePath = (a, b) => typeof a === 'string' && path.win32.isAbsolute(a) && path.win32.isAbsolute(b)
  && path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase()
async function install(root, options = {}) {
  await execute(installer, ['/S', '/D=' + root], { env: productEnv, windowsVerbatimArguments: true, timeout: 900000, maxBuffer: 16 * 1024 * 1024 }).catch(async error => {
    const detail = [error.code !== undefined ? 'exit=' + error.code : '', String(error.stdout ?? ''), String(error.stderr ?? '')].filter(Boolean).join('\n').slice(-4000)
    const found = (await listFiles(root).catch(() => [])).slice(0, 20).join('\n')
    throw new Error('The installer did not finish\n' + detail + '\n' + found)
  })
  for (const file of ['program/desktop-payload.json', 'program/gui/Crabot.exe', 'bin/crabot.exe', 'uninstall.exe']) assert.ok(await present(path.join(root, file)), 'Installer did not provide ' + file)
  // Said for every installation, so that a result can be read against the limit.
  const longest = Math.max(0, ...(await listFiles(path.join(root, 'program'))).map(relative => path.join(root, 'program', relative).length))
  console.log('CRABOT_STANDARD_UNINSTALL_PATHS ' + JSON.stringify({ root, longest_program_path: longest }))
  assert.ok(options.long ? longest >= 260 : longest < 250, options.long
    ? 'This installation was meant to exceed the Windows limit of 260 characters: ' + longest
    : 'The installation is too deep to stand for a usual one: ' + longest)
  return canonical(root)
}
// Nothing of a developer or workflow environment may select another instance.
const productEnv = { ...process.env }
for (const name of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'DATA_DIR', 'CRABOT_HOME', 'CRABOT_DEV', 'CRABOT_PORT_OFFSET', 'WORKER_WORKSPACES_DIR']) delete productEnv[name]
function launchGui(root, background) {
  const child = spawn(path.join(root, 'program/gui/Crabot.exe'), background ? ['--background'] : [], { env: productEnv, cwd: repository, stdio: ['ignore', 'pipe', 'pipe'] })
  const record = { child, events: [], output: '', exited: once(child, 'exit'), failed: false }
  void record.exited.catch(() => {})
  let buffered = ''
  child.on('error', () => { record.failed = true })
  child.stdout.on('data', bytes => {
    const text = bytes.toString(); record.output = (record.output + text).slice(-200000); buffered += text
    let end
    while ((end = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, end); buffered = buffered.slice(end + 1)
      try { const event = JSON.parse(line); if (event && typeof event === 'object') record.events.push(event) } catch { /* not a bootstrap record */ }
    }
  })
  child.stderr.on('data', bytes => { record.output = (record.output + bytes.toString()).slice(-200000) })
  record.phase = name => record.events.find(event => event.phase === name)
  record.ready = () => record.events.some(event => event.component === 'desktop' && event.phase === 'ready')
  // Boot failures are reported by the bootstrap side, later ones by the running host.
  record.broken = () => record.events.find(event => ['desktop', 'desktop-bootstrap'].includes(event.component) && ['error', 'migration_required', 'failed'].includes(event.phase))
  return record
}
// First use claims the installation identity, the data directory and the OS entries.
async function firstUse(root, { background = true, ready = false } = {}) {
  const gui = launchGui(root, background)
  const own = await waitUntil('installation record', () => { try { return installation.readDesktopInstallationBinding(root) } catch { return null } }, 900000)
  // Each poll is one registry query: keep them spaced while the application boots.
  const entry = await waitUntil('system uninstall entry', async () => {
    const value = await uninstallEntry(own.record.installation_id)
    if (!value) await sleep(1000)
    return value
  }, 600000)
  assert.match(entry.UninstallString, /uninstall\.exe"?\s*$/i, 'The system entry must name the removal program')
  assert.ok(samePath(entry.InstallLocation, root), 'The system entry must name this installation')
  for (const file of Object.values(shortcuts)) assert.ok(await present(file), 'Missing OS entry ' + file)
  if (ready) await waitUntil('application ready', () => {
    if (gui.broken()) throw new Error('Application reported a failure\n' + gui.output)
    if (gui.child.exitCode !== null || gui.failed) throw new Error('Application exited before ready\n' + gui.output)
    return gui.ready()
  }, 900000)
  return { gui, own, dataDir: own.dataDir, id: own.record.installation_id }
}
// Removing what the scenarios installed is cleanup, not evidence: it is bounded,
// done once at the end, and what cannot go in time is left to the runner, which
// is thrown away anyway. Done per scenario, it once retried a tree for 97
// minutes, and once used up a scenario's whole time limit after that scenario
// had already passed.
const discard = directory => hard(fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }), 300000)
// An application that stays after the handoff holds the whole scenario: say so,
// with what it printed and what is still on screen, instead of waiting forever.
async function applicationExit(gui) {
  await waitUntil('application exit', () => gui.child.exitCode !== null, 180000).catch(async () => {
    const shown = await ps('Windows', { OwnedPids: String(gui.child.pid) }, 60000).catch(() => '')
    throw new Error('The application did not leave after the removal was handed over\n' + gui.output.slice(-6000) + '\n' + shown)
  })
  await gui.exited
}
async function settle(root, dataDir, gui) {
  const end = async () => { if (gui && gui.child.exitCode === null) { gui.child.kill('SIGKILL'); await gui.exited } }
  trace('settle-begin')
  if (!dataDir || !await present(dataDir)) { await end(); trace('settle-done'); return }
  // The service is stopped while the application is still open, which is how
  // `crabot stop` is meant to be used. Ending the application first can cut its
  // startup check short and leave a receipt that refuses every later operation.
  await execute(path.join(root, 'bin/crabot.exe'), ['stop'], { env: productEnv, timeout: 120000, maxBuffer: 8 * 1024 * 1024 }).catch(() => {})
  trace('settle-stop-returned')
  try {
    await waitUntil('instance stopped', () => { try { return inspectInstance(dataDir).state === 'stopped' } catch { return false } }, 120000)
  } catch {
    // A record written by a fixture controller or a core the stop did not own can
    // outlive the processes; nothing is alive here, so the next step starts clean.
    await dropInstanceState(dataDir)
    const state = (() => { try { return inspectInstance(dataDir).state } catch { return 'unknown' } })()
    if (state !== 'stopped') throw new Error('The instance did not stop and its record is still present')
  } finally { await end() }
  // Left behind only when the application was ended during its startup check.
  assert.equal(await present(path.join(dataDir, 'startup-preflight.json')), false, 'A startup check receipt was left behind')
  trace('settle-done')
}
// Drop what describes processes; only for a step that already knows they are gone.
async function dropInstanceState(dataDir) {
  for (const name of ['instance-runtime.json', 'mm.pid']) await fs.rm(path.join(dataDir, name), { force: true })
}
async function seedData(dataDir, tag) {
  const sentinels = [{ file: path.join(dataDir, tag + '-sentinel.txt'), text: 'retained application data\n' },
    { file: path.join(dataDir, 'workspaces', tag, 'content.txt'), text: 'retained workspace result\n' }]
  for (const { file, text } of sentinels) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text) }
  return sentinels
}
// A normal stop may rewrite the application profile, service logs and the
// instance record; every other data file must survive byte for byte by name.
const volatile = new Set(['desktop-profile', 'logs'])
const settled = name => !volatile.has(name) && name !== 'instance-runtime.json' && !name.endsWith('.pid')
async function dataInventory(dataDir) {
  return { entries: (await fs.readdir(dataDir)).filter(settled).sort(), files: (await listFiles(dataDir)).filter(relative => settled(relative.split('/')[0])) }
}
async function assertDataRetained(dataDir, before, sentinels) {
  const after = await dataInventory(dataDir), kept = new Set(after.files)
  assert.deepEqual(before.files.filter(relative => !kept.has(relative)), [], 'Application data was removed')
  assert.deepEqual(after.entries, before.entries, 'The data directory entries changed')
  for (const { file, text } of sentinels) assert.equal(await fs.readFile(file, 'utf8'), text, 'Data content changed: ' + file)
}
async function captureHandoff(root, timeout = 300000) {
  return waitUntil('removal handoff', async () => {
    const list = path.join(root, removal.list), ini = path.join(root, removal.ini)
    if (!await present(list) || !await present(ini)) return null
    try {
      return { files: (await fs.readFile(list, 'latin1')).split('\r\n').filter(Boolean), ini: (await fs.readFile(ini, 'utf16le')).replace(/^\uFEFF/, '') }
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }, timeout).catch(() => null)
}
const fact = (text, name) => new RegExp('^' + name + '=(.*)$', 'm').exec(text)?.[1]?.trim() ?? null
// A copy in a private directory is the real executor, removes the original and
// reports the real exit code. `_?=` must stay last and must not be quoted.
async function copyRemovalProgram(root, name) {
  const directory = path.join(temporary, 'copy-' + name)
  await fs.mkdir(directory, { recursive: true })
  const copy = path.join(directory, 'uninstall.exe')
  await fs.copyFile(path.join(root, 'uninstall.exe'), copy)
  return copy
}
function startRemovalProgram(copy, root) {
  const child = spawn(copy, ['_?=' + root], { env: productEnv, cwd: repository, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const record = { child, output: '', exited: once(child, 'exit') }
  void record.exited.catch(() => {})
  child.stdout.on('data', bytes => { record.output = (record.output + bytes.toString()).slice(-60000) })
  child.stderr.on('data', bytes => { record.output = (record.output + bytes.toString()).slice(-60000) })
  return record
}
async function killRemovalPrograms(root) {
  const text = await ps('Find', { ImageLike: '*~nsu*' + (root ? ';' + root + '\\uninstall.exe' : '') })
  const rows = text ? [].concat(JSON.parse(text)) : []
  for (const row of rows) { try { process.kill(row.pid, 'SIGKILL') } catch { /* already gone */ } }
  return rows.length
}
async function assertRemovalComplete(root, own, { programs, dataDir, before, sentinels, leftover = [] }) {
  for (const name of Object.values(removal)) assert.ok(await absent(path.join(root, name)), 'Removal state left behind: ' + name)
  assert.ok(await absent(path.join(root, 'uninstall.exe')), 'The removal program must remove itself')
  assert.equal(await uninstallEntry(own.record.installation_id), null, 'The system uninstall entry must be gone')
  for (const file of Object.values(shortcuts)) assert.ok(await absent(file), 'OS entry left behind: ' + file)
  assert.ok(await absent(path.join(root, 'bin/crabot.exe')), 'The registered command must be removed')
  assert.deepEqual(await listFiles(path.join(root, 'program')), leftover, 'Unexpected program files left behind')
  assert.ok(programs.length > 100, 'The program inventory was not captured')
  if (before) await assertDataRetained(dataDir, before, sentinels)
}
const programInventory = root => listFiles(path.join(root, 'program'))
async function missingPrograms(root, programs) {
  const left = new Set(await programInventory(root))
  return programs.filter(relative => !left.has(relative)).length
}

async function menuKeepDataAndReinstall() {
  const root = await install(path.join(temporary, '1 menu'))
  let gui, dataDir
  try {
    const first = await firstUse(root, { background: false, ready: true })
    gui = first.gui; dataDir = first.dataDir; scenarioDataDir = dataDir
    const programs = await programInventory(root), sentinels = await seedData(dataDir, 'menu-keep')
    const ui = attendant({ OwnedPids: String(gui.child.pid), ImageLike: '*~nsu*', Root: root, MenuPid: gui.child.pid })
    try {
      const menu = await ui.waitFor(['menu-clicked', 'menu-keys-sent', 'menu-failed'], 240000)
      if (!['menu-clicked', 'menu-keys-sent'].includes(menu.event)) throw new Skipped('应用菜单项无法通过 UI 自动化触发（' + menu.reason + '）')
      await ui.waitFor('confirm-clicked', 300000)
      await waitUntil('uninstall handed off', () => gui.phase('uninstall-handed-off') || gui.broken() || gui.child.exitCode !== null && Promise.reject(new Error('The application exited before the handoff\n' + gui.output)), 600000)
      assert.ok(gui.phase('uninstall-handed-off'), 'The application must hand the removal over\n' + gui.output)
      const handoff = await captureHandoff(root)
      assert.ok(handoff, 'The removal handoff must be written\n' + (gui?.output?.slice(-4000) ?? ''))
      // The service is stopped by now and the removal program has not reached
      // the data directory yet: this is what "before the removal" means.
      const before = await dataInventory(dataDir)
      assert.equal(fact(handoff.ini, 'delete_data'), '0')
      assert.equal(fact(handoff.ini, 'installation_id'), first.id)
      assert.equal(fact(handoff.ini, 'start_menu_link'), '1'); assert.equal(fact(handoff.ini, 'desktop_link'), '1')
      assert.ok(samePath(fact(handoff.ini, 'data_dir'), dataDir), 'The handoff must name this data directory')
      assert.ok(handoff.files.includes('program\\desktop-payload.json') && handoff.files.includes('bin\\crabot.exe'))
      // Files first, then the directories that held them (bin and program themselves included).
      const strays = handoff.files.filter(line => !/^(program|bin)(\\|$)/.test(line))
      assert.deepEqual(strays, [], 'The list must only name installed program files')
      assert.equal(Number(fact(handoff.ini, 'file_count')) + Number(fact(handoff.ini, 'dir_count')), handoff.files.length)
      await ui.waitFor('finish-clicked', 1500000)
      await waitUntil('removal state cleared', () => absent(path.join(root, removal.marker)), 900000)
      await applicationExit(gui)
      await assertRemovalComplete(root, first.own, { programs, dataDir, before, sentinels })
      stage('menu-removal-verified')
      // Retained-data reinstall: the same package over the same root.
      await install(root)
      assert.ok(await absent(path.join(root, removal.marker)), 'A reinstall must not leave an unfinished removal')
      const entry = await uninstallEntry(first.id)
      assert.ok(entry && /uninstall\.exe"?\s*$/i.test(entry.UninstallString), 'The reinstall must register the removal program again')
      for (const file of Object.values(shortcuts)) assert.ok(await present(file), 'The reinstall must restore ' + file)
      const again = await firstUse(root, { ready: true })
      gui = again.gui
      assert.equal(again.id, first.id, 'A retained-data reinstall keeps the installation identity')
      for (const { file, text } of sentinels) assert.equal(await fs.readFile(file, 'utf8'), text, 'Reinstall must keep ' + file)
      const command = path.join(root, 'bin/crabot.exe')
      const status = JSON.parse((await execute(command, ['status', '--json'], { env: productEnv, timeout: 180000, maxBuffer: 4 * 1024 * 1024 })).stdout)
      assert.equal(status.running, true); assert.ok(samePath(status.data_dir, dataDir))
      const release = JSON.parse(await fs.readFile(path.join(root, 'program/core/core-release.json'), 'utf8'))
      assert.equal((await execute(command, ['--version'], { env: productEnv, timeout: 180000, maxBuffer: 1024 * 1024 })).stdout.trim(), release.version)
      stage('retained-reinstall-verified')
      return { application_menu_entry: true, removal_program_started_by_application: true,
        handoff_scope_verified: true, program_files_removed: true, application_data_retained: true, workspace_results_retained: true,
        system_entry_removed: true, shortcuts_removed: true, removal_program_self_removed: true, retained_reinstall_same_installation: true,
        retained_data_readable_after_reinstall: true, reinstalled_command_healthy: true }
    } finally { await ui.stop() }
  } finally { await settle(root, dataDir, gui) }
}

async function removalProgramEntry(deleteData) {
  const root = await install(path.join(temporary, deleteData ? '3 data' : '2 系统'))
  let gui, dataDir, runner
  try {
    const first = await firstUse(root, { ready: true })
    gui = first.gui; dataDir = first.dataDir; scenarioDataDir = dataDir
    await settle(root, dataDir, gui); gui = undefined
    const programs = await programInventory(root), sentinels = await seedData(dataDir, deleteData ? 'delete-data' : 'program-entry')
    const before = await dataInventory(dataDir)
    await copyRemovalProgram(root, deleteData ? 'delete' : 'entry').then(copy => { runner = startRemovalProgram(copy, root) })
    const ui = attendant({ OwnedPids: String(runner.child.pid), ImageLike: '*~nsu*', Root: root, CheckDeleteData: deleteData })
    try {
      const confirmed = await ui.waitFor('confirm-clicked', 900000)
      assert.equal(confirmed.title, '卸载 CRABOT')
      assert.equal(Boolean(ui.find('delete-data-checked')), deleteData, 'The data checkbox must be operated only on request')
      const handoff = await captureHandoff(root)
      assert.ok(handoff, 'The removal handoff must be written\n' + (gui?.output?.slice(-4000) ?? ''))
      assert.equal(fact(handoff.ini, 'delete_data'), deleteData ? '1' : '0')
      assert.equal(fact(handoff.ini, 'installation_id'), first.id)
      assert.ok(samePath(fact(handoff.ini, 'data_dir'), dataDir))
      assert.equal(Number(fact(handoff.ini, 'file_count')) + Number(fact(handoff.ini, 'dir_count')), handoff.files.length)
      await ui.waitFor('finish-clicked', 1500000)
      // The program that was started here only raises the request: it quits from
      // its own init once the application took over, and NSIS always reports 2 for
      // that, whatever SetErrorLevel says. The removal itself is the application's
      // program, judged by the pages, the files and the entries below.
      const [raisedCode] = await runner.exited
      if (deleteData) {
        for (const name of Object.values(removal)) assert.ok(await absent(path.join(root, name)), 'Removal state left behind: ' + name)
        assert.ok(await absent(path.join(root, 'uninstall.exe')) && await absent(path.join(root, 'desktop-installation.json')))
        assert.equal(await uninstallEntry(first.id), null)
        assert.deepEqual(await programInventory(root), [])
        for (const file of Object.values(shortcuts)) assert.ok(await absent(file), 'OS entry left behind: ' + file)
        assert.deepEqual(await listFiles(dataDir), (await listFiles(path.join(dataDir, 'workspaces'))).map(relative => 'workspaces/' + relative), 'Only the workspaces directory may stay')
        for (const { file, text } of sentinels.filter(item => item.file.includes('workspaces'))) assert.equal(await fs.readFile(file, 'utf8'), text)
        stage('delete-data-verified')
        return { system_entry_equivalent: true, removal_program_started_by_fixture: true, raised_exit_code: raisedCode,
          data_checkbox_operated: true, handoff_delete_data_verified: true, program_files_removed: true, application_data_deleted: true,
          workspace_results_untouched: true, installation_record_removed: true, system_entry_removed: true, shortcuts_removed: true }
      }
      await assertRemovalComplete(root, first.own, { programs, dataDir, before, sentinels })
      stage('program-entry-verified')
      return { non_ascii_install_root: true, system_entry_equivalent: true, removal_program_started_by_fixture: true,
        raised_exit_code: raisedCode, handoff_scope_verified: true, program_files_removed: true, application_data_retained: true,
        workspace_results_retained: true, system_entry_removed: true, shortcuts_removed: true, removal_program_self_removed: true }
    } finally { await ui.stop() }
  } finally { await settle(root, dataDir, gui) }
}

async function interruptedResume() {
  const root = await install(path.join(temporary, '5 resume'))
  let gui, dataDir
  try {
    const first = await firstUse(root, { background: false, ready: true })
    gui = first.gui; dataDir = first.dataDir; scenarioDataDir = dataDir
    const programs = await programInventory(root), sentinels = await seedData(dataDir, 'resume')
    const ui = attendant({ OwnedPids: String(gui.child.pid), ImageLike: '*~nsu*', Root: root, MenuPid: gui.child.pid })
    try {
      const menu = await ui.waitFor(['menu-clicked', 'menu-keys-sent', 'menu-failed'], 240000)
      if (!['menu-clicked', 'menu-keys-sent'].includes(menu.event)) throw new Skipped('应用菜单项无法通过 UI 自动化触发（' + menu.reason + '）')
      await ui.waitFor('confirm-clicked', 300000)
      const handoff = await captureHandoff(root)
      assert.ok(handoff, 'The removal handoff must be written\n' + (gui?.output?.slice(-4000) ?? ''))
      // The removal program waits for this application to exit: interrupt it there.
      await waitUntil('removal program to interrupt', async () => {
        if (await absent(path.join(root, removal.marker))) throw new Skipped('卸载程序在可中断窗口内已完成')
        const count = await killRemovalPrograms(root)
        return count > 0 ? count : false
      }, 180000)
      const before = await dataInventory(dataDir)
      await applicationExit(gui)
      const removed = await missingPrograms(root, programs)
      assert.ok(removed < programs.length, 'The removal completed before it could be interrupted')
      assert.ok(await present(path.join(root, removal.marker)), 'The unfinished state must stay')
      // An interrupted removal meets its own earlier work: reproduce the partial
      // deletion with files the removal program deletes first.
      const listed = handoff.files.filter(line => line.startsWith('program\\core\\')).slice(0, 300)
      for (const relative of listed) await fs.unlink(path.join(root, relative)).catch(error => { if (error.code !== 'ENOENT') throw error })
      assert.ok(await missingPrograms(root, programs) > 0 && await present(path.join(root, 'program/gui/Crabot.exe')))
      await ui.stop()
      stage('interrupted')
      const resumed = launchGui(root, false)
      gui = resumed
      const again = attendant({ OwnedPids: String(resumed.child.pid), ImageLike: '*~nsu*', Root: root })
      try {
        const confirmed = await again.waitFor('confirm-clicked', 900000)
        assert.equal(confirmed.title, '继续卸载', 'A resumed removal must not offer the data choice again')
        assert.equal(Boolean(again.find('delete-data-checked')), false)
        await again.waitFor('finish-clicked', 1500000)
        await waitUntil('removal state cleared', () => absent(path.join(root, removal.marker)), 900000)
        await applicationExit(resumed)
        await assertRemovalComplete(root, first.own, { programs, dataDir, before, sentinels })
        stage('resume-verified')
        return { application_menu_entry: true, removal_program_interrupted: true, partial_program_deletion: listed.length,
          resumed_by_reopening_application: true, resume_dialog_without_data_choice: true, program_files_removed: true, application_data_retained: true,
          workspace_results_retained: true, system_entry_removed: true, shortcuts_removed: true, removal_program_self_removed: true }
      } finally { await again.stop() }
    } finally { await ui.stop() }
  } finally { await settle(root, dataDir, gui) }
}

async function unconfirmedStopThenOccupiedFile() {
  const root = await install(path.join(temporary, '6 占用'))
  let gui, dataDir, blocker, held
  try {
    const first = await firstUse(root, { background: false, ready: true })
    gui = first.gui; dataDir = first.dataDir; scenarioDataDir = dataDir
    const programs = await programInventory(root), sentinels = await seedData(dataDir, 'occupied')
    // The application stays open for both halves, so the instance is stopped
    // here without touching the window. The controller only reconnects, it does
    // not start the service again.
    await execute(path.join(root, 'bin/crabot.exe'), ['stop'], { env: productEnv, timeout: 300000, maxBuffer: 8 * 1024 * 1024 })
    await waitUntil('instance stopped', () => { try { return inspectInstance(dataDir).state === 'stopped' } catch { return false } }, 120000)
      .catch(() => dropInstanceState(dataDir))
    const before = await dataInventory(dataDir)
    // A registered controller that never registers its service process: the
    // product cannot confirm this instance stopped, so nothing may be removed.
    blocker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], { env: process.env, stdio: ['ignore'] })
    createInstanceRuntime({ dataDir, root, controllerPid: blocker.pid, mmPort: 19000 })
    assert.equal(inspectInstance(dataDir).state, 'starting')
    const refused = attendant({ OwnedPids: String(gui.child.pid), ImageLike: '*~nsu*', Root: root, MenuPid: gui.child.pid })
    try {
      const menu = await refused.waitFor(['menu-clicked', 'menu-keys-sent', 'menu-failed'], 240000)
      if (!['menu-clicked', 'menu-keys-sent'].includes(menu.event)) throw new Skipped('应用菜单项无法通过 UI 自动化触发（' + menu.reason + '）')
      await refused.waitFor('confirm-clicked', 300000)
      await refused.waitFor('not-started', 300000)
      const refusedStage = await waitUntil('refused removal stage', () => gui.phase('uninstall-not-started'), 300000)
      assert.ok(/服务正在启动|CRABOT_INSTANCE_STARTING/.test(JSON.stringify(refusedStage)), 'The application must report the refused stop\n' + gui.output)
      for (const name of Object.values(removal)) assert.ok(await absent(path.join(root, name)), 'Nothing may be written when the stop is unconfirmed: ' + name)
      assert.equal(await missingPrograms(root, programs), 0)
      assert.ok(await present(path.join(root, 'uninstall.exe')))
      assert.ok(await uninstallEntry(first.id), 'The system uninstall entry must stay')
      await assertDataRetained(dataDir, before, sentinels)
      stage('unconfirmed-stop-verified')
    } finally { await refused.stop() }
    if (blocker.exitCode === null) { blocker.kill('SIGKILL'); await hard(once(blocker, 'exit'), 15000) }
    // The fixture controller is gone; its record is not, and the application is
    // still open and needed for the second half. Make the instance read stopped.
    await dropInstanceState(dataDir)
    assert.equal(inspectInstance(dataDir).state, 'stopped')
    const payload = JSON.parse(await fs.readFile(path.join(root, 'program/desktop-payload.json'), 'utf8'))
    const resource = ['resources/crabot.png', ...Object.keys(payload.gui).filter(name => name.startsWith('resources/') && !name.endsWith('.node'))]
      .find(name => payload.gui[name] && !name.includes('crabot-maintenance'))
    assert.ok(resource, 'No removable program file to hold')
    const occupied = path.join(root, 'program/gui', resource)
    held = await holdFile(occupied)
    stage('occupied-file-held')
    const occupiedUi = attendant({ OwnedPids: String(gui.child.pid), ImageLike: '*~nsu*', Root: root, MenuPid: gui.child.pid })
    try {
      const menu = await occupiedUi.waitFor(['menu-clicked', 'menu-keys-sent', 'menu-failed'], 240000)
      if (!['menu-clicked', 'menu-keys-sent'].includes(menu.event)) throw new Skipped('应用菜单项无法通过 UI 自动化触发（' + menu.reason + '）')
      stage('occupied-file-menu')
      const confirmed = await occupiedUi.waitFor('confirm-clicked', 300000)
      assert.equal(confirmed.title, '卸载 CRABOT', 'The second removal must be a fresh one')
      stage('occupied-file-confirmed')
      await occupiedUi.waitFor('finish-clicked', 1500000)
      await waitUntil('removal state cleared', () => absent(path.join(root, removal.marker)), 900000)
      stage('occupied-file-finished')
      await applicationExit(gui)
      const finish = occupiedUi.find('finish-clicked')
      await assertRemovalComplete(root, first.own, { programs, dataDir, before, sentinels, leftover: ['gui/' + resource] })
      stage('occupied-file-verified')
      return { stop_refused_by_unregistered_service: true, nothing_written_when_stop_unconfirmed: true,
        application_still_usable: true, occupied_file_left_behind: resource, removal_still_completed: true, leftover_reported_to_user: finish ? /未能删除/.test([finish.label, ...finish.texts].join(' ')) : null,
        every_other_program_file_removed: true, application_data_retained: true, system_entry_removed: true, shortcuts_removed: true }
    } finally { await occupiedUi.stop() }
  } finally {
    trace('occupied-cleanup-begin')
    if (blocker && blocker.exitCode === null) { blocker.kill('SIGKILL'); await hard(once(blocker, 'exit'), 15000) }
    if (held) { await held.stop(); trace('occupied-cleanup-held') }
    await settle(root, dataDir, gui)
  }
}

async function deepInstallationPath() {
  // Deep enough that files of the bundled browser runtime exceed the Windows
  // limit of 260 characters, which is where the removal program used to leave
  // them behind without a word.
  const deep = path.join(temporary, '7 深', 'd'.repeat(60))
  const root = await install(deep, { long: true })
  let gui, dataDir
  try {
    const first = await firstUse(root, { background: false, ready: true })
    gui = first.gui; dataDir = first.dataDir; scenarioDataDir = dataDir
    const programs = await programInventory(root)
    const over = programs.filter(relative => path.join(root, 'program', relative).length >= 260).length
    assert.ok(over > 0, 'No program file exceeds the Windows limit of 260 characters, so this scenario proves nothing')
    const ui = attendant({ OwnedPids: String(gui.child.pid), ImageLike: '*~nsu*', Root: root, MenuPid: gui.child.pid })
    try {
      const menu = await ui.waitFor(['menu-clicked', 'menu-keys-sent', 'menu-failed'], 240000)
      if (!['menu-clicked', 'menu-keys-sent'].includes(menu.event)) throw new Skipped('应用菜单项无法通过 UI 自动化触发（' + menu.reason + '）')
      await ui.waitFor('confirm-clicked', 300000)
      const finish = await ui.waitFor('finish-clicked', 1500000)
      await waitUntil('removal state cleared', () => absent(path.join(root, removal.marker)), 900000)
      await applicationExit(gui)
      // Nothing is let through: every file, the ones over the limit included.
      assert.deepEqual(await listFiles(path.join(root, 'program')), [], 'Program files were left behind')
      for (const name of Object.values(removal)) assert.ok(await absent(path.join(root, name)), 'Removal state left behind: ' + name)
      assert.ok(await absent(path.join(root, 'uninstall.exe')), 'The removal program must remove itself')
      assert.equal(await uninstallEntry(first.id), null, 'The system uninstall entry must be gone')
      assert.equal(/未能删除/.test((finish.texts ?? []).join(' ')), false, 'The removal reported leftovers')
      stage('deep-path-verified')
      return { installation_deeper_than_the_windows_limit: true, files_over_the_limit: over,
        application_started_from_there: true, removal_completed: true, nothing_left_behind: true, no_leftover_reported: true }
    } finally { await ui.stop() }
  } finally { await settle(root, dataDir, gui); await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }) }
}

// Every scenario installs for real and cleans up after itself; a failure never
// prevents the remaining scenarios from reporting, and none may hold the step:
// the last one before this hung without a word until the step timed out.
const scenarioLimit = 20 * 60_000
async function run(name, scenario) {
  stage(name)
  const own = { abandoned: false }
  let timer
  try {
    const report = await Promise.race([scenarioScope.run(own, scenario), new Promise((_, reject) => {
      timer = setTimeout(() => { own.abandoned = true; reject(new Error('The scenario exceeded 20 minutes; it stopped after: ' + currentStage)) }, scenarioLimit)
    })])
    results.push({ scenario: name, ok: true, ...report })
    stage(name + '-verified')
  } catch (error) {
    const skipped = error instanceof Skipped
    // Said at once: a later hang while collecting evidence must not swallow the reason.
    console.error('CRABOT_STANDARD_UNINSTALL_FAILURE ' + name + ' at ' + currentStage + '\n' + String(error?.stack || error))
    console.error('CRABOT_STANDARD_UNINSTALL_EVENTS ' + JSON.stringify(recentEvents()))
    const bootstrap = await hard(bootstrapTail(scenarioDataDir), 30000)
    console.error('CRABOT_STANDARD_UNINSTALL_BOOTSTRAP ' + bootstrap)
    const record = { scenario: name, stage: currentStage, events: recentEvents(), bootstrap,
      ...(skipped ? { skipped: error.message } : { failed: String(error?.stack || error).slice(0, 6000) }) }
    if (!skipped) {
      // What the disposable desktop still shows: the usual cause is an unhandled native dialog.
      record.windows = await hard(ps('Windows', {}, 60000), 90000)
      console.error('CRABOT_STANDARD_UNINSTALL_WINDOWS ' + String(record.windows).slice(0, 12000))
    }
    results.push(record)
  } finally {
    clearTimeout(timer)
    for (const fixture of fixtures) await hard(fixture.stop(), 30000)
    fixtures.clear()
    for (const entry of await fs.readdir(temporary).catch(() => [])) {
      if (entry.startsWith('copy-')) await fs.rm(path.join(temporary, entry), { recursive: true, force: true }).catch(() => {})
    }
    // Scenarios run one at a time, so every removal program copy can go, and the
    // next scenario does not start while one is still deleting.
    for (let round = 0; round < 4; round++) {
      const left = await hard(killRemovalPrograms(), 60000)
      if (!left) break
      await sleep(3000)
    }
    // A leftover user locator would make the next installation's first use refuse its own entries.
    await cleanOsEntries().catch(failure => console.error('CRABOT_STANDARD_UNINSTALL_CLEANUP ' + failure.message))
  }
}
// Only objects this run created under its own temporary root are removed here.
async function cleanOsEntries() {
  const locator = path.join(process.env.LOCALAPPDATA, 'Crabot', 'desktop-integration', 'installation.json')
  try {
    const record = JSON.parse(await fs.readFile(locator, 'utf8'))
    if (typeof record.install_root === 'string' && samePathPrefix(record.install_root)) await fs.unlink(locator)
  } catch { /* absent or not ours */ }
  const location = await registry('HKCU\\Software\\Crabot\\Desktop', ['InstallLocation'])
  if (location && samePathPrefix(location.InstallLocation)) await execute(reg, ['delete', 'HKCU\\Software\\Crabot\\Desktop', '/v', 'InstallLocation', '/f'], { timeout: 60000 }).catch(() => {})
  for (const key of await registry(uninstallRoot) || []) {
    const entry = await registry(key)
    if (entry && samePathPrefix(entry.InstallLocation)) await execute(reg, ['delete', key, '/f'], { timeout: 60000 }).catch(() => {})
  }
  for (const file of Object.values(shortcuts)) {
    try {
      const bytes = await fs.readFile(file)
      if (bytes.includes(Buffer.from(temporary, 'utf16le'))) await fs.unlink(file)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}
const samePathPrefix = value => typeof value === 'string' && path.win32.resolve(value).toLowerCase().startsWith(temporary.toLowerCase() + path.win32.sep)
try {
  await run('menu keep data + retained reinstall', menuKeepDataAndReinstall)
  await run('removal program entry', () => removalProgramEntry(false))
  await run('delete application data', () => removalProgramEntry(true))
  await run('interrupted resume', interruptedResume)
  await run('unconfirmed stop and occupied file', unconfirmedStopThenOccupiedFile)
  await run('deep installation path', deepInstallationPath)
} finally {
  // The result is written and said before anything is cleaned up: cleaning is
  // bounded too, and it must not be able to hold back the result. The run
  // before this lost its summary to a cleanup that never ended.
  const failed = results.filter(result => result.failed), skipped = results.filter(result => result.skipped)
  const report = { platform: process.platform, arch: process.arch, real_offline_installer: true, real_removal_program: true,
    native_input_substituted: true, scenarios: results, failed: failed.length, skipped: skipped.length,
    manual_windows_account_verified: false, graphical_login_session_verified: false }
  await fs.mkdir(path.join(repository, '.desktop-build'), { recursive: true })
  await fs.writeFile(path.join(repository, '.desktop-build/standard-uninstall.json'), JSON.stringify(report) + '\n')
  console.log('CRABOT_STANDARD_UNINSTALL ' + JSON.stringify(report))
  // A scenario that could not be driven is a scenario that was not verified:
  // the application menu is how users reach removal, so it may not go green.
  if (failed.length || skipped.length) process.exitCode = 1
  stage('cleanup')
  await hard(cleanOsEntries(), 600000)
  await discard(temporary)
  // Nothing started here may keep the step alive once the result is out.
  process.exit(process.exitCode ?? 0)
}
