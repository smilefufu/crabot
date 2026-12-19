// Exact completed EXE, silent extraction only. No GUI or business Core starts.
import assert from 'node:assert/strict'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { verifyDesktopPrograms } from '../../scripts/lib/desktop-payload.mjs'
assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true'); assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
const execute = promisify(execFile), project = path.resolve(process.argv[2])
const info = JSON.parse(await fs.readFile(path.join(project, 'installer-location.json'), 'utf8'))
assert.equal(info.bootstrap, 'windows-first-launch')
const distribution = path.join(project, 'distribution'), installers = (await fs.readdir(distribution)).filter(file => file.endsWith('offline-candidate.exe'))
assert.equal(installers.length, 1)
// An ASCII target with spaces. A non-ASCII name here is not representable in
// the system code page of an en-US runner, and the shortcut API fails through
// it (probe run 49057609102: ASCII resolves, a CJK name is rejected and a
// silent write leaves question marks in the link). A Chinese-locale system
// resolves the same name; real installs there also rewrite the links on first
// launch. Non-ASCII installation paths are covered end to end by the removal
// acceptance in desktop.yml, which starts the application from one.
const root = await fs.mkdtemp(path.join(tmpdir(), 'Crabot exact EXE ')), target = path.join(root, 'chosen programs dir'), started = Date.now()
let failure
try {
  await execute(path.join(distribution, installers[0]), ['/S', '/D=' + target], { windowsVerbatimArguments: true, timeout: 600000, maxBuffer: 16 * 1024 * 1024 })
  const originalGui = path.dirname(path.resolve(project, info.executable)), gui = path.join(target, path.relative(path.resolve(project, info.programs), originalGui))
  const pin = JSON.parse(await fs.readFile(path.join(gui, 'resources/desktop-release.json'), 'utf8'))
  const record = JSON.parse(await fs.readFile(path.join(target, 'program/desktop-payload.json'), 'utf8'))
  await verifyDesktopPrograms(path.join(target, 'program/core'), gui, record)
  for (const absent of ['data', 'desktop-installation.json', 'current-release.json', 'CrabotInstaller.exe', 'resources/offline']) await assert.rejects(fs.lstat(path.join(target, absent)), { code: 'ENOENT' })
  const verifyShortcut = path.join(root, 'verify-shortcuts.ps1')
  // One line, like the comparison this replaces: that form is proven to read
  // the real target on the CI PowerShell. Both sides resolve to the canonical
  // file first, so the same path written as a short 8.3 name on one side and a
  // full name on the other no longer reads as a difference; a broken target
  // fails to resolve and is named.
  await fs.writeFile(verifyShortcut, `$s=New-Object -ComObject WScript.Shell; foreach($k in @('Programs','Desktop')){$p=Join-Path ([Environment]::GetFolderPath($k)) 'Crabot.lnk'; if(!(Test-Path -LiteralPath $p)){throw "Missing $k shortcut: $p"}; $t=$s.CreateShortcut($p).TargetPath; if([string]::IsNullOrWhiteSpace($t)){throw "Empty $k shortcut target"}; if(!(Test-Path -LiteralPath $t -PathType Leaf)){throw "Unresolvable $k shortcut target: '$t'"}; $r=(Get-Item -LiteralPath $t).FullName; $e=(Get-Item -LiteralPath $env:CRABOT_EXPECTED_GUI).FullName; if($r -ne $e){throw "Unexpected $k shortcut target: '$r' expected '$e'"}}`)

  await execute(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-File', verifyShortcut], { env: { ...process.env, CRABOT_EXPECTED_GUI: path.join(gui, 'Crabot.exe') }, timeout: process.arch === 'arm64' ? 60000 : 30000 })
  console.log('CRABOT_WINDOWS_SINGLE_LAYER ' + JSON.stringify({ exact_exe: true, full_gui_and_core_inventory: true, desktop_and_start_menu_shortcuts: true, elapsed_ms: Date.now() - started, data_initialized: false, second_installer: false, gui_or_core_started: false }))
} catch (error) { failure = error; throw error } finally {
  try {
    const cleanup = path.join(root, 'shortcut.ps1')
    await fs.writeFile(cleanup, `$s=New-Object -ComObject WScript.Shell; foreach($k in @('Programs','Desktop')){$p=Join-Path ([Environment]::GetFolderPath($k)) 'Crabot.lnk'; if(Test-Path -LiteralPath $p){$t=$s.CreateShortcut($p).TargetPath; if($t.StartsWith($env:CRABOT_PROBE_ROOT+'\\',[StringComparison]::OrdinalIgnoreCase)){Remove-Item -LiteralPath $p;}}}`)
    await execute(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-File', cleanup], { env: { ...process.env, CRABOT_PROBE_ROOT: root }, timeout: process.arch === 'arm64' ? 60000 : 30000 })
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch (error) { if (!failure) throw error; console.error('CRABOT_FIXTURE_CLEANUP_FAILED', error.message) }
}
