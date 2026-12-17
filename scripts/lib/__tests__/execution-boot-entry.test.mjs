import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const scripts = fileURLToPath(new URL('../../', import.meta.url))

test('the fixed boot entry cold-loads its real compiled dependencies before calling recovery', () => {
  const entry = fs.readFileSync(path.join(scripts, 'execution-boot.mjs'), 'utf8')
  const interpreterCheck = "  if (process.execPath !== installed.programs.node) throw new Error('unverified interpreter')"
  const check = entry.indexOf(interpreterCheck)
  const start = entry.indexOf('\n', check) + 1
  const end = entry.indexOf('\n  await recoverExecutionPlatformForInstallation(')
  assert.ok(check >= 0 && start > check && end > start, 'the fixed boot dependency boundary must be explicit')

  // Use the actual entry's loading statements and a fresh Node module cache. The
  // compiled Core requires an ESM dependency also imported by the preparation script.
  const program = "const installed={deployment_mode:'system'};\n" + entry.slice(start, end) + `
    if (typeof recoverExecutionPlatformForInstallation !== 'function'
      || installedBootPools.kind !== 'pool' || !['restore', 'verify', 'armAutostart'].every(name => typeof installedBootPools[name] === 'function')) {
      throw new Error('The fixed boot dependencies were not ready')
    }
    console.log('COLD_BOOT_DEPENDENCIES_READY')
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: scripts, encoding: 'utf8', timeout: 20000, maxBuffer: 65536,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'COLD_BOOT_DEPENDENCIES_READY')
})
