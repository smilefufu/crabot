import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const desktop = fileURLToPath(new URL('../', import.meta.url)), require = createRequire(new URL('../package.json', import.meta.url))
test('the GUI ships its exact fixed maintenance bootstrap and loads it independently without Core', { timeout: 90000 }, async t => {
  const { desktopGuiBootstrap } = await import('../../scripts/lib/desktop-maintenance-bootstrap.mjs')
  const root = await fs.mkdtemp(path.join(tmpdir(), 'crabot-fixed-gui-bootstrap-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const generated = path.join(desktop, 'dist/bootstrap')
  await fs.mkdir(generated, { recursive: true }); await fs.writeFile(path.join(generated, 'stale-fixture.txt'), 'not part of this build')
  await promisify(execFile)(process.execPath, ['build-preload.mjs'], { cwd: desktop, timeout: 30000, maxBuffer: 65536 })
  const files = []
  async function walk(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(path.join(directory, entry.name))
      else files.push(path.relative(generated, path.join(directory, entry.name)).split(path.sep).join('/'))
    }
  }
  await walk(generated)
  assert.deepEqual(files.sort(), [...desktopGuiBootstrap(), 'scripts/lib/desktop-first-launch.mjs', 'scripts/desktop/extract-paired-release.py', 'crabot-native/build/Release/crabot-native.node'].sort())
  const source = path.join(root, 'source'), bootstrap = path.join(source, 'dist/bootstrap')
  await fs.mkdir(source); await fs.cp(generated, bootstrap, { recursive: true })
  if (process.platform === 'darwin') {
    for (const retired of ['macos-vm-installation.mjs', 'macos-vm-release.cjs']) {
      await assert.rejects(fs.access(path.join(bootstrap, 'scripts/lib', retired)), { code: 'ENOENT' })
    }
    const native = await import(pathToFileURL(path.join(bootstrap, 'scripts/lib/macos-seatbelt-installation.mjs')).href)
    assert.equal(typeof native.prepareInstalledMacAccount, 'function')
  }
  for (const file of ['installation-entries.js', 'installation-removal.js', 'login-startup.js']) await fs.copyFile(path.join(desktop, 'dist', file), path.join(source, 'dist', file))
  await fs.writeFile(path.join(source, 'package.json'), '{"type":"module"}')
  const parser = path.join(source, 'node_modules/@electron/asar')
  await fs.mkdir(parser, { recursive: true })
  await require('esbuild').build({ entryPoints: [require.resolve('@electron/asar')], outfile: path.join(parser, 'index.cjs'), bundle: true,
    platform: 'node', format: 'cjs', external: ['original-fs'], logLevel: 'silent' })
  await fs.writeFile(path.join(parser, 'package.json'), '{"name":"@electron/asar","main":"index.cjs"}')
  const asar = require('@electron/asar'); await asar.createPackageWithOptions(source, path.join(root, 'app.asar'), { unpack: '**/*.node' })
  const env = { ...process.env, CRABOT_MAINTENANCE_PROBE_ROOT: root }
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_PATH', 'NODE_OPTIONS', 'DATA_DIR', 'CRABOT_HOME', 'CRABOT_DEV', 'CRABOT_PORT_OFFSET']) delete env[key]
  await promisify(execFile)(require('electron'), [fileURLToPath(new URL('maintenance-bootstrap-probe.cjs', import.meta.url))], { cwd: root, env, timeout: 60000, maxBuffer: 65536 })
  const report = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8'))
  assert.deepEqual(report, { fixed_gui_bootstrap_loaded: true, initial_frame_loaded: true, initial_job_loaded: true, source_exit_verifier_loaded: true, program_inventory_loaded: true, cli_entry_removal_loaded: true, native_helper_loaded: true, native_reference_query_loaded: true, core_present: false, business_mm_started: false,
    stop_called: false, host_executed: false, removal_published: false })
})

test('the packaged macOS GUI requires its native first-launch preparation and can omit the retired VM bootstrap', async () => {
  const { verifyDesktopAsar } = await import('../../scripts/lib/desktop-asar.mjs')
  const missing = new Set(['macos-vm-installation.mjs', 'macos-vm-release.cjs'])
  const withoutVm = { statFile: (_archive, entry) => {
    if (missing.has(path.basename(entry))) throw Error('unexpected retired VM dependency')
  } }
  assert.doesNotThrow(() => verifyDesktopAsar(withoutVm, 'fixture', 'darwin'))
  for (const file of ['macos-seatbelt-installation.mjs', 'cli-location.cjs', 'macos-managed-release.cjs']) {
    const reader = { statFile: (_archive, entry) => {
      if (entry === path.posix.join('dist/bootstrap/scripts/lib', file)) throw Error('missing ' + file)
    } }
    assert.throws(() => verifyDesktopAsar(reader, 'fixture', 'darwin'), { message: 'missing ' + file })
    assert.doesNotThrow(() => verifyDesktopAsar(reader, 'fixture', 'linux'))
  }
})
