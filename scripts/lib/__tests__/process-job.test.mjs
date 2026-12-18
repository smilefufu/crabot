import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// The release smoke uses the selected payload's native module with its own Node.
const selected = process.env.CRABOT_JOB_TEST_CORE_ROOT
const binding = selected ? pathToFileURL(join(selected, 'scripts/lib/process-identity.cjs')).href : '../process-identity.cjs'
const native = process.platform === 'win32' ? (await import(binding)).default : null
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const windowsOnly = { skip: process.platform !== 'win32' }

// The fixture is inert until the parent confirms the root is in its job.
async function attachedRoot(assign) {
  const source = `
    const { spawn } = require('node:child_process')
    process.once('message', command => {
      if (command !== 'assigned') return process.disconnect()
      const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], { detached: true, stdio: 'ignore' })
      child.unref()
      process.send(child.pid, () => process.disconnect())
    })
    process.send('ready')`
  const root = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exited = once(root, 'exit')
  const timeout = setTimeout(() => root.kill(), 10000)
  const nextMessage = () => Promise.race([
    once(root, 'message').then(([message]) => message),
    exited.then(([code, signal]) => { throw new Error(`Job fixture closed before sending its message (${signal ?? code})`) }),
  ])
  try {
    assert.equal(await nextMessage(), 'ready')
    assign(root)
    const reply = nextMessage()
    root.send('assigned')
    const descendant = await reply
    assert.ok(Number.isSafeInteger(descendant) && descendant > 0)
    assert.equal((await exited)[0], 0)
    return descendant
  } finally {
    if (root.connected) root.disconnect()
    await exited.finally(() => clearTimeout(timeout))
  }
}

test('a refused assignment closes the fixture without creating a descendant', async () => {
  let root
  const messages = []
  await assert.rejects(attachedRoot(child => {
    root = child
    child.on('message', message => messages.push(message))
    throw new Error('Job assignment refused')
  }), /Job assignment refused/)
  assert.equal(root.exitCode, 0)
  assert.deepEqual(messages, [])
})

test('a job ends its detached descendant after the root exits and preserves an unrelated copy of Node', windowsOnly, async t => {
  const job = native.createProcessJob()
  t.after(() => native.closeProcessJob(job))
  const descendant = await attachedRoot(root => native.assignProcessToJob(job, root.pid))
  assert.equal(native.inspectProcessJob(job), 1)
  assert.equal(native.isProcessExited(descendant), false)

  const other = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdout.write("ready")'],
    { stdio: ['pipe', 'pipe', 'ignore'], timeout: 20000 })
  const closed = once(other, 'exit')
  t.after(async () => { other.stdin.end(); await closed })
  const [ready] = await Promise.race([once(other.stdout, 'data'), closed])
  assert.equal(ready?.toString(), 'ready')
  const original = native.inspectProcess(other.pid)
  native.terminateProcessJob(job)
  // Termination is asynchronous: job accounting and process signaling settle separately.
  const end = Date.now() + 5000
  while ((native.inspectProcessJob(job) !== 0 || !native.isProcessExited(descendant)) && Date.now() < end) await delay(20)
  assert.equal(native.inspectProcessJob(job), 0)
  assert.equal(native.isProcessExited(descendant), true)
  assert.ok(native.sameProcess(original, native.inspectProcess(other.pid)))
})

test('closing the job kills members that outlive the root', windowsOnly, async () => {
  const job = native.createProcessJob()
  let descendant
  try {
    descendant = await attachedRoot(root => native.assignProcessToJob(job, root.pid))
  } finally {
    native.closeProcessJob(job)
  }
  const end = Date.now() + 5000
  while (!native.isProcessExited(descendant) && Date.now() < end) await delay(20)
  assert.equal(native.isProcessExited(descendant), true)
})
