import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import nativeBuild from '../native-build.cjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const require = createRequire(import.meta.url)
const options = { skip: process.platform !== 'darwin', timeout: 10_000 }
async function run(args, input) {
  const program = nativeBuild.resolveMacUserSandboxVm(root)
  const child = spawn(program, args, { env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', bytes => { stdout += bytes;assert(Buffer.byteLength(stdout) <= 16384) })
  child.stderr.on('data', bytes => { stderr += bytes })
  child.stdin.on('error', () => {})
  if (input !== undefined) child.stdin.end(input)
  const code = await new Promise((resolve, reject) => { child.once('error', reject);child.once('close', resolve) })
  assert.equal(stderr, '')
  return { code, pid: child.pid, frames: stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
}

test('fixed macOS VM probe reports the actual parent without starting a VM', options, async () => {
  const result = await run(['--probe'])
  assert.equal(result.code, 0);assert.equal(result.frames.length, 1)
  const ready = result.frames[0], parent = require('../process-identity.cjs').inspectProcess(process.pid)
  assert.deepEqual(Object.keys(ready).sort(), ['available', 'event', 'subject', 'version'])
  assert.equal(ready.event, 'ready');assert.equal(ready.version, 1);assert.equal(typeof ready.available, 'boolean')
  assert.deepEqual(Object.keys(ready.subject).sort(), ['owner_uid', 'parent_pid', 'parent_started', 'pid'])
  assert.deepEqual(ready.subject, { pid: result.pid, parent_pid: process.pid, parent_started: parent.started, owner_uid: process.getuid() })
  const entitlement = execFileSync('/usr/bin/codesign', ['-d', '--entitlements', ':-', nativeBuild.resolveMacUserSandboxVm(root)],
    { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(entitlement, /<key>com\.apple\.security\.virtualization<\/key>\s*<true\/>/)
})

for (const [name, input] of [
  ['malformed JSON', '{\n'], ['unknown shape', '{"command":"run","program":"/bin/sh"}\n'],
  ['oversize frame', ' '.repeat(8193) + '\n'], ['closed input', ''],
]) test('fixed macOS VM rejects ' + name + ' before reporting running', options, async () => {
  const result = await run([], input)
  assert.notEqual(result.code, 0)
  assert.equal(result.frames.length, 2)
  assert.deepEqual(result.frames[1], { version: 1, event: 'failed', vm_id: null,
    code: result.frames[0].available ? 'INVALID_CONFIGURATION' : 'VIRTUALIZATION_UNAVAILABLE' })
})

test('fixed macOS VM refuses missing inherited materials and a claimed parent birth', options, async () => {
  const parent = require('../process-identity.cjs').inspectProcess(process.pid)
  for (const parentStarted of [parent.started, '1:0']) {
    const result = await run([], JSON.stringify({ version: 1, command: 'configure', vm_id: '00000000-0000-0000-0000-000000000001',
      parent_started: parentStarted, cpu_count: 1, memory_bytes: 1024 * 1024 * 1024,
      kernel_sha256: 'a'.repeat(64), initrd_sha256: 'b'.repeat(64), disk: { device: '1', inode: '2', bytes: 4096 } }) + '\n')
    assert.notEqual(result.code, 0);assert.equal(result.frames.length, 2)
    assert.equal(result.frames.some(frame => frame.event === 'running' || frame.event === 'stopped'), false)
  }
})

test('fixed macOS VM rejects arguments and bounds an unclosed initial input', options, async () => {
  const extra = await run(['--network', 'host'], '')
  assert.notEqual(extra.code, 0);assert.equal(extra.frames.length, 0)
  const started = Date.now(), result = await run([])
  assert.notEqual(result.code, 0);assert.ok(Date.now() - started < 9000)
  assert.equal(result.frames.some(frame => frame.event === 'running'), false)
})
