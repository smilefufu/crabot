// Disposable CI user only: writes the real current-user PATH value and restores
// its original text and registry type at the end. No program is started.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('Disposable Windows CI only')
const { default: identity } = await import('../../scripts/lib/process-identity.cjs')
assert.equal(typeof identity.removeUserPathDirectory, 'function')
const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
// Reads the Path value as written, or replaces its text and type together.
const registry = (action, text = '', kind = 'ExpandString') => JSON.parse(execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', String.raw`$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
try {
 if($env:CRABOT_PATH_PROBE_ACTION -eq 'set'){$key.SetValue('Path',$env:CRABOT_PATH_PROBE_TEXT,[Microsoft.Win32.RegistryValueKind]::$env:CRABOT_PATH_PROBE_KIND)}
 elseif($env:CRABOT_PATH_PROBE_ACTION -eq 'delete'){$key.DeleteValue('Path',$false)}
 if($key.GetValueNames() -contains 'Path'){[Console]::Out.Write((ConvertTo-Json -Compress -InputObject @{kind=$key.GetValueKind('Path').ToString();value=$key.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}))}
 else{[Console]::Out.Write('null')}
}finally{$key.Dispose()}`], {
  env: { ...process.env, CRABOT_PATH_PROBE_ACTION: action, CRABOT_PATH_PROBE_TEXT: text, CRABOT_PATH_PROBE_KIND: kind },
  encoding: 'utf8', timeout: 15000, windowsHide: true }).trim() || 'null')
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'Crabot PATH 移除 & [] '))
// The same directory written the way a user or an installer may write it.
const expanded = path.join(process.env.LOCALAPPDATA, 'Crabot', 'cli-probe-' + randomUUID())
fs.mkdirSync(expanded, { recursive: true })
const variable = `%LOCALAPPDATA%\\Crabot\\${path.basename(expanded)}`
const original = registry()
let changed = false
try {
  // Against the runner's real value: append, then remove exactly what was added.
  const before = identity.readUserPath()
  assert.equal(identity.appendUserPathDirectory(directory, before), true)
  changed = true
  const appended = identity.readUserPath()
  assert.notEqual(appended, before)
  assert.equal(identity.removeUserPathDirectory(directory + '-other', appended), false, 'an entry that is not there removes nothing')
  assert.equal(identity.readUserPath(), appended)
  assert.throws(() => identity.removeUserPathDirectory(directory, before), /PATH changed/, 'a value changed since it was read is refused')
  assert.equal(identity.readUserPath(), appended)
  assert.equal(identity.removeUserPathDirectory(directory, appended), true)
  assert.equal(identity.readUserPath(), before, 'the original text comes back byte for byte')

  // Controlled values: only the named entry leaves; text, order, empty entries,
  // trailing separators, quotes and the registry type stay as they were written.
  const cases = [
    [`A;B;"${directory}";C`, 'A;B;C', 'ExpandString', directory],
    [`${directory};A`, 'A', 'ExpandString', directory],
    [`A;${directory}`, 'A', 'ExpandString', directory],
    ['A;;' + directory + ';B;', 'A;;B;', 'ExpandString', directory],
    [';' + directory + ';A', ';A', 'ExpandString', directory],
    [directory, '', 'ExpandString', directory],
    [`A;"${directory}"`, 'A', 'String', directory],
    [`A;${variable};B`, 'A;B', 'ExpandString', expanded],
    [`"${variable}";A`, 'A', 'ExpandString', expanded],
  ]
  for (const [written, expected, kind, removed] of cases) {
    registry('set', written, kind)
    assert.deepEqual(registry(), { kind, value: written })
    const prior = identity.readUserPath()
    assert.equal(identity.removeUserPathDirectory(removed, prior), true, written)
    assert.deepEqual(registry(), { kind, value: expected }, written)
    assert.equal(identity.removeUserPathDirectory(removed, expected), false, written)
  }
  // An absent value is reported, never created.
  registry('delete')
  assert.equal(identity.readUserPath(), null)
  assert.equal(identity.removeUserPathDirectory(directory, null), false)
  assert.equal(registry(), null)
  console.log('CRABOT_WINDOWS_USER_PATH_REMOVAL ' + JSON.stringify({ actual_hkcu_environment: true, exact_entry_only: true, original_restored: true,
    quotes_and_variables: true, empty_entries_and_separators_kept: true, value_type_kept: true, changed_value_refused: true, absent_value_left_absent: true }))
} finally {
  if (changed || !original) {
    if (original) registry('set', original.value, original.kind)
    else registry('delete')
  }
  // Only the directories this probe created are removed; the product's own
  // %LOCALAPPDATA%\Crabot may exist on the runner and is never touched.
  fs.rmSync(directory, { recursive: true, force: true }); fs.rmSync(expanded, { recursive: true, force: true })
  assert.deepEqual(registry(), original)
}
