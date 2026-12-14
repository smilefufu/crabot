import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import nativeBuild from '../native-build.cjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const require = createRequire(import.meta.url)
const options = { skip: process.platform !== 'darwin', timeout: 10_000 }
async function run(args, input, mutation) {
  const program = nativeBuild.resolveMacUserSandboxVm(root)
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'crabot-vm-terminal-')), file = path.join(directory, 'terminal')
  let fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL
    | (mutation === 'append' ? fs.constants.O_APPEND : 0), 0o600)
  if (mutation === 'readonly') { fs.closeSync(fd);fd = fs.openSync(file, fs.constants.O_RDONLY) }
  if (mutation === 'mode') fs.fchmodSync(fd, 0o644)
  if (mutation === 'nonempty') fs.writeSync(fd, 'old')
  if (mutation === 'hardlink') fs.linkSync(file, file + '.link')
  const child = spawn(program, args, { env: { PATH: '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'pipe', mutation === 'alias' ? fd : 'ignore', 'ignore', 'ignore', 'pipe', fd] })
  let stdout = '', stderr = ''
  let deferred = mutation === 'changed'
  child.stdout.on('data', bytes => {
    stdout += bytes;assert(Buffer.byteLength(stdout) <= 16384)
    if (deferred && stdout.includes('\n')) { deferred = false;fs.writeSync(fd, 'changed');child.stdin.end(input) }
  })
  child.stderr.on('data', bytes => { stderr += bytes })
  child.stdin.on('error', () => {})
  if (input !== undefined && !deferred) child.stdin.end(input)
  try {
    const code = await new Promise((resolve, reject) => { child.once('error', reject);child.once('close', resolve) })
    assert.equal(stderr, '')
    const terminal = fs.readFileSync(file, 'utf8')
    return { code, pid: child.pid, terminal, frames: stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
  } finally { fs.closeSync(fd);fs.rmSync(directory, { recursive: true, force: true }) }
}

test('fixed macOS VM probe reports the actual parent without starting a VM', options, async () => {
  const result = await run(['--probe'])
  assert.equal(result.code, 0);assert.equal(result.frames.length, 1)
  const ready = result.frames[0], parent = require('../process-identity.cjs').inspectProcess(process.pid)
  assert.deepEqual(Object.keys(ready).sort(), ['available', 'event', 'subject', 'version'])
  assert.equal(ready.event, 'ready');assert.equal(ready.version, 1);assert.equal(typeof ready.available, 'boolean')
  assert.deepEqual(Object.keys(ready.subject).sort(), ['owner_uid', 'parent_pid', 'parent_started', 'pid'])
  assert.deepEqual(ready.subject, { pid: result.pid, parent_pid: process.pid, parent_started: parent.started, owner_uid: process.getuid() })
  assert.equal(result.terminal, '')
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
  const record = JSON.parse(result.terminal)
  assert.deepEqual(Object.keys(record).sort(), ['event','host_boot_id','started','subject','version','vm_id'])
  assert.equal(record.event, 'not_started');assert.equal(record.version, 1);assert.equal(record.vm_id, null)
  assert.deepEqual(record.subject, result.frames[0].subject);assert.match(record.started, /^[0-9]+:[0-9]+$/)
  assert.equal(record.host_boot_id, execFileSync('/usr/sbin/sysctl', ['-n','kern.bootsessionuuid'], {encoding:'utf8'}).trim().toLowerCase())
})

for (const mutation of ['mode','nonempty','hardlink','alias','readonly','append','changed']) {
test('fixed macOS VM does not certify a terminal object with ' + mutation + ' damage', options, async t => {
  if (mutation === 'changed' && (await run(['--probe'])).frames[0].available !== true) {
    t.skip('A running configuration wait requires virtualization support');return
  }
  const result = await run([], '{\n', mutation)
  assert.notEqual(result.code, 0)
  assert.equal(result.frames.some(frame => frame.event === 'running' || frame.event === 'stopped'), false)
  assert.equal(result.terminal, mutation === 'nonempty' ? 'old' : mutation === 'changed' ? 'changed' : '')
})
}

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
