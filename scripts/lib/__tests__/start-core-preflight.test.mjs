import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import management from '../desktop-management.cjs'
import { probeTcpListen } from '../web-port.mjs'
import { startDesktopCore } from '../../desktop/start-core.mjs'

function addFixtureFile(files, root, relative, content, mode = 0o644) {
  const full = join(root, relative)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content, { mode })
  files[relative] = {
    size: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'),
  }
}

test('startDesktopCore persists bounded preflight stderr to logs/preflight-last-error.log and exposes detail on CRABOT_PREFLIGHT_FAILED', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crabot-start-core-preflight-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const core = join(dir, 'core')
  const data = management.ensurePrivateDataRoot(join(dir, 'data'))
  management.initializeDesktopManagement(data)
  mkdirSync(join(core, 'crabot-core', 'dist'), { recursive: true })
  mkdirSync(join(core, 'runtime', 'python'), { recursive: true })
  mkdirSync(join(core, 'runtime', 'memory'), { recursive: true })

  const files = {}, executables = {}
  const nodeRel = process.platform === 'win32' ? 'runtime/bin/node.exe' : 'runtime/bin/node'
  const nodeTarget = join(core, nodeRel)
  mkdirSync(join(nodeTarget, '..'), { recursive: true })
  copyFileSync(process.execPath, nodeTarget)
  const nodeBytes = readFileSync(nodeTarget)
  executables.node = nodeRel
  files[nodeRel] = { size: nodeBytes.length, sha256: createHash('sha256').update(nodeBytes).digest('hex') }

  for (const name of ['python', 'uv', 'bash', 'git', 'rg']) {
    const rel = `runtime/bin/${name}`
    addFixtureFile(files, core, rel, `fixture-${name}`, 0o755)
    executables[name] = rel
  }

  writeFileSync(join(core, 'product-runtime.json'), JSON.stringify({
    schema_version: 1,
    version: '1.0.0-test',
    platform: process.platform,
    arch: process.arch,
    versions: { python: '3.12.12', node: '22.22.3' },
    executables,
    files,
    path_entries: ['runtime/bin'],
    python_home: 'runtime/python',
    memory_packages: 'runtime/memory',
    seed_wheels: [],
  }))

  writeFileSync(join(core, 'crabot-core', 'dist', 'main.js'), '')
  writeFileSync(
    join(core, 'crabot-core', 'dist', 'orphan-recovery-preflight.js'),
    `const prefix = 'A'.repeat(5000)\nprocess.stderr.write('\\x1b[31m' + prefix + '\\nCannot prove detached managed runtime exit for crabot-agent/runtime-1\\x1b[0m\\n')\nprocess.exit(1)\n`,
  )

  const probed = await probeTcpListen(0, '127.0.0.1')
  assert.equal(probed.ok, true)

  let caught
  try {
    await startDesktopCore({ root: core, dataDir: data, source: { CRABOT_ADMIN_WEB_PORT: String(probed.port) } })
    assert.fail('Expected CRABOT_PREFLIGHT_FAILED')
  } catch (error) {
    caught = error
  }

  assert.equal(caught.code, 'CRABOT_PREFLIGHT_FAILED')
  assert.equal(typeof caught.detail, 'string')
  assert.ok(caught.detail.length <= 512)
  assert.ok(caught.detail.includes('Cannot prove detached managed runtime exit for crabot-agent/runtime-1'))
  assert.ok(!caught.detail.includes('\x1b'))

  const logFile = join(data, 'logs', 'preflight-last-error.log')
  assert.equal(existsSync(logFile), true)
  const logged = readFileSync(logFile, 'utf8')
  assert.ok(logged.includes('Cannot prove detached managed runtime exit for crabot-agent/runtime-1'))
  assert.ok(!logged.includes('\x1b'))
  // Bounded payload (<= 4096 chars of stderr plus timestamp line and newline).
  assert.ok(logged.length < 4300)
})
