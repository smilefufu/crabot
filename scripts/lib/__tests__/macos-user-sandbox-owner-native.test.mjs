import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import nativeBuild from '../native-build.cjs'

const root = fileURLToPath(new URL('../../../', import.meta.url)), require = createRequire(import.meta.url)
const options = { skip: process.platform !== 'darwin', timeout: 10_000 }
async function run(args, input) {
  assert.equal(typeof nativeBuild.resolveMacUserSandboxOwner, 'function')
  const program = nativeBuild.resolveMacUserSandboxOwner(root)
  const child = spawn(program, args, { env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', data => { stdout += data })
  child.stderr.on('data', data => { stderr += data })
  child.stdin.on('error', () => {})
  if (input !== undefined) child.stdin.end(input)
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
  assert.equal(stderr, '')
  assert.ok(Buffer.byteLength(stdout) <= 16384)
  return { code, pid: child.pid, frames: stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
}

test('macOS owner probe reports its actual process and parent without authorizing a setting', options, async () => {
  const result = await run(['--probe'])
  assert.equal(result.code, 0); assert.equal(result.frames.length, 1)
  const frame = result.frames[0], parent = require('../process-identity.cjs').inspectProcess(process.pid)
  assert.deepEqual(Object.keys(frame).sort(), ['available', 'stage', 'subject', 'version'])
  assert.equal(frame.stage, 'ready'); assert.equal(frame.version, 1); assert.equal(typeof frame.available, 'boolean')
  assert.deepEqual(Object.keys(frame.subject).sort(), ['audit_session', 'owner_uid', 'parent_pid', 'parent_started', 'pid', 'security_session'])
  assert.equal(frame.subject.pid, result.pid); assert.equal(frame.subject.parent_pid, process.pid)
  assert.equal(frame.subject.parent_started, parent.started); assert.equal(frame.subject.owner_uid, process.getuid())
})

for (const [name, patch, outcome] of [
  ['wrong owner precedes expiry', { owner_uid: process.getuid?.() + 1 }, 'denied'],
  ['expired challenge', {}, 'expired'],
]) test('macOS native confirmation refuses ' + name + ' without interaction', options, async () => {
  const request = { version: 1, purpose: 'disable_user_sandbox', challenge_sha256: 'a'.repeat(64),
    owner_uid: process.getuid(), expires_at: Date.now() - 1000, ...patch }
  const result = await run([], JSON.stringify(request) + '\n')
  assert.equal(result.code, 0); assert.equal(result.frames.length, 2)
  assert.equal(result.frames[1].outcome, outcome)
  assert.equal(result.frames[1].challenge_sha256, request.challenge_sha256)
  assert.deepEqual(result.frames[1].subject, result.frames[0].subject)
})

for (const [name, input] of [
  ['extra field', JSON.stringify({ version: 1, purpose: 'disable_user_sandbox', challenge_sha256: 'a'.repeat(64), owner_uid: 1, expires_at: 0, extra: true })],
  ['multiple frames', JSON.stringify({ version: 1, purpose: 'disable_user_sandbox', challenge_sha256: 'a'.repeat(64), owner_uid: 1, expires_at: 0 }) + '\n{}\n'],
  ['oversize input', ' '.repeat(8193)], ['invalid JSON', '{'],
]) test('macOS native confirmation rejects ' + name, options, async () => {
  const result = await run([], input)
  assert.notEqual(result.code, 0); assert.equal(result.frames.length, 1)
  assert.equal(result.frames[0].stage, 'ready')
})

test('macOS native confirmation bounds an input that never closes', options, async () => {
  const started = Date.now(), result = await run([])
  assert.notEqual(result.code, 0); assert.equal(result.frames.length, 1)
  assert.ok(Date.now() - started < 9000)
})
