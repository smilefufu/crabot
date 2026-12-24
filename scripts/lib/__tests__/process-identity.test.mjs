import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, connect } from 'node:net'
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import identity from '../process-identity.cjs'

test('native identity includes OS owner, precise creation identity and executable; invalid PIDs fail closed', () => {
  const self = identity.inspectProcess(process.pid)
  assert.equal(self.pid, process.pid)
  assert.ok(self.owner && self.started && self.executable)
  assert.equal(identity.sameProcess(self, identity.inspectProcess(process.pid)), true)
  assert.equal(identity.sameProcess({ ...self, started: 'reused PID' }, self), false)
  assert.ok(identity.listProcessIds().includes(process.pid))
  assert.ok(identity.inspectProcessArguments(process.pid).length > 0)
  assert.equal(identity.isProcessExited(process.pid), false)
  for (const pid of [-1, 0, NaN, Infinity, '1', 1.5]) {
    assert.throws(() => identity.inspectProcess(pid))
    assert.throws(() => identity.isProcessExited(pid))
  }
})

test('read-only directory ownership never substitutes for private bootstrap ACLs', t => {
  const directory = mkdtempSync(join(tmpdir(), 'crabot-owned-directory-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const before = statSync(directory).mode
  assert.equal(identity.isOwnedDirectory(directory), true)
  assert.equal(statSync(directory).mode, before)
  if (process.platform === 'win32') assert.equal(identity.isPrivateDirectory(directory), false)
  else {
    const alias = join(directory, 'alias'); symlinkSync(directory, alias, 'dir')
    assert.equal(identity.isOwnedDirectory(alias), false)
  }
})

for (const host of ['127.0.0.1', '::1']) test('TCP listener ownership comes from the OS for ' + host, { timeout: 20_000 }, async t => {
  const server = createServer()
  t.after(() => new Promise(resolve => server.close(resolve)))
  server.listen(0, host); await once(server, 'listening')
  const port = server.address().port
  assert.ok(identity.listListeningTcpPorts(process.pid).includes(port))
  const child = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(0,"127.0.0.1",function(){process.send(this.address().port)})'], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  t.after(async () => { const exited = once(child, 'exit'); child.kill(); await exited })
  const [otherPort] = await once(child, 'message')
  assert.ok(identity.listListeningTcpPorts(child.pid).includes(otherPort))
  assert.equal(identity.listListeningTcpPorts(process.pid).includes(otherPort), false)
  assert.equal(identity.listListeningTcpPorts(child.pid).includes(port), false)
  await new Promise(resolve => server.close(resolve))
  assert.equal(identity.listListeningTcpPorts(process.pid).includes(port), false)
  for (const invalid of [0, -1, NaN, '1']) assert.throws(() => identity.listListeningTcpPorts(invalid))
})

test('OS process arguments preserve Unicode, spaces and empty arguments', async t => {
  const args = ['中文 space', '', 'quote"literal']
  const child = spawn(process.execPath, ['-e', 'process.send("ready");setInterval(()=>{},1000)', ...args], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(() => child.kill())
  await once(child, 'message')
  assert.deepEqual(identity.inspectProcessArguments(child.pid).slice(-args.length), args)
})

test('exit-race identity remains exact or explicitly unknown until the OS confirms absence', async () => {
  for (let i = 0; i < 12; i++) {
    const child = spawn(process.execPath, ['-e', 'process.on("message",()=>process.exit(0));process.send("ready")'], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const exited = once(child, 'exit')
    await once(child, 'message')
    const expected = identity.inspectProcess(child.pid)
    assert.ok(expected)
    child.send('exit')
    while (child.exitCode === null && child.signalCode === null) {
      try {
        const current = identity.inspectProcess(child.pid)
        if (current) assert.equal(identity.sameProcess(expected, current), true)
      } catch (error) { assert.equal(error.code, 'CRABOT_PROCESS_IDENTITY') }
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    await exited
    const deadline = Date.now() + 2000
    for (;;) {
      try { assert.equal(identity.inspectProcess(child.pid), null); break }
      catch (error) {
        if (error.code !== 'CRABOT_PROCESS_IDENTITY' || Date.now() >= deadline) throw error
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
  }
})

test('Unix local peer is obtained from the OS, not from client-reported PID', { skip: process.platform === 'win32' }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'crabot-peer-'))
  const server = createServer(), path = join(directory, 'peer.sock')
  let client
  try {
    server.listen(path); await once(server, 'listening')
    const accepted = once(server, 'connection')
    client = connect(path)
    const [socket] = await accepted
    assert.equal(identity.inspectPeer(socket._handle.fd).pid, process.pid)
    socket.destroy()
  } finally {
    client?.destroy(); await new Promise(resolve => server.close(resolve))
    rmSync(directory, { recursive: true, force: true })
  }
})

test('installation filesystem facts come from the actual OS without changing target permissions', t => {
  const directory = mkdtempSync(join(tmpdir(), 'crabot-install-volume-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const before = statSync(directory), facts = identity.inspectInstallFilesystem(directory)
  assert.equal(typeof facts.supported, 'boolean'); assert.ok(facts.filesystem)
  assert.deepEqual(statSync(directory), before)
  for (const invalid of ['', 'bad\0path', 1, null]) assert.throws(() => identity.inspectInstallFilesystem(invalid), { code: 'CRABOT_INSTALL_FILESYSTEM' })
  assert.throws(() => identity.inspectInstallFilesystem(join(directory, 'missing')), { code: 'CRABOT_INSTALL_FILESYSTEM' })
  const file = join(directory, 'ordinary-file'); writeFileSync(file, 'keep')
  assert.throws(() => identity.inspectInstallFilesystem(file), { code: 'CRABOT_INSTALL_FILESYSTEM' })
})


async function startChildTreeFixture(t, source) {
  const parent = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(async () => {
    if (parent.exitCode !== null || parent.signalCode !== null) return
    const exited = once(parent, 'exit')
    if (parent.connected) parent.send('stop'); else parent.kill()
    await exited
  })
  const [childPid] = await once(parent, 'message')
  return { parent, childPid }
}

test('native direct child enumeration preserves the real parent boundary', { timeout: 15_000 }, async t => {
  const source = `const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const stop = () => child.kill();
    child.once('spawn', () => process.send(child.pid));
    child.once('exit', () => process.exit(0));
    process.on('message', stop); process.on('SIGTERM', stop);`
  const { parent, childPid } = await startChildTreeFixture(t, source)
  assert.equal(identity.inspectProcess(childPid).parent, parent.pid)
  assert.ok(identity.listChildProcessIds(parent.pid).includes(childPid))
  const ownChildren = identity.listChildProcessIds(process.pid)
  assert.ok(ownChildren.includes(parent.pid))
  assert.ok(!ownChildren.includes(childPid))
  for (const pid of [-1, 0, NaN, Infinity, '1', 1.5]) assert.throws(() => identity.listChildProcessIds(pid))
})


test('direct children created by a runtime thread remain in the process scope', { timeout: 15_000 }, async t => {
  const workerSource = `const { parentPort } = require('node:worker_threads');
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    child.once('spawn', () => parentPort.postMessage(child.pid));
    child.once('exit', () => parentPort.postMessage('stopped'));
    parentPort.on('message', () => child.kill());`
  const source = `const worker = new (require('node:worker_threads').Worker)(${JSON.stringify(workerSource)}, { eval: true });
    worker.on('message', value => typeof value === 'number' ? process.send(value) : process.exit(0));
    process.on('message', () => worker.postMessage('stop'));
    process.on('SIGTERM', () => worker.postMessage('stop'));`
  const { parent, childPid } = await startChildTreeFixture(t, source)
  assert.equal(identity.inspectProcess(childPid).parent, parent.pid)
  assert.ok(identity.listChildProcessIds(parent.pid).includes(childPid))
  if (process.platform === 'linux') {
    const mainThreadChildren = readFileSync(`/proc/${parent.pid}/task/${parent.pid}/children`, 'utf8').trim().split(/\s+/).map(Number)
    assert.ok(!mainThreadChildren.includes(childPid), 'Fixture must exercise a non-leader thread child list')
  }
})


test('Windows excludes an older Toolhelp entry whose creator PID was reused by a newer process', { skip: process.platform !== 'win32', timeout: 30000 }, t => {
  // A naturally reused parent ID is a read-only OS fixture; never create/kill unrelated processes to force it.
  for (const pid of identity.listProcessIds().slice(0, 4096)) {
    let child, parent
    try {
      child = identity.inspectProcess(pid)
      if (!child?.parent || !/^[0-9]+$/.test(child.started)) continue
      parent = identity.inspectProcess(child.parent)
      if (!parent || !/^[0-9]+$/.test(parent.started) || BigInt(child.started) >= BigInt(parent.started)) continue
    } catch { continue } // This fixture needs two readable live generations.
    const children = identity.listChildProcessIds(parent.pid)
    if (!identity.sameProcess(child, identity.inspectProcess(child.pid)) || !identity.sameProcess(parent, identity.inspectProcess(parent.pid))) continue
    assert.equal(children.includes(child.pid), false, 'Old creator PID must not bind this unrelated process to the current parent generation')
    t.diagnostic(JSON.stringify({ child_pid: child.pid, child_started: child.started, current_parent_pid: parent.pid, current_parent_started: parent.started }))
    return
  }
  t.skip('No readable live parent-PID reuse fixture in this OS snapshot; actual fresh carrier stress remains required')
})


test('Windows creator reuse across threads retains fresh process identity and kernel exit checks', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const expected = identity.inspectProcess(process.pid), module = new URL('../process-identity.cjs', import.meta.url).href
  const started = performance.now()
  await Promise.all(Array.from({ length: 4 }, async () => {
    const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
      const identity = require(require('node:url').fileURLToPath(workerData.module));
      for (let i=0;i<200;i++) {
        const actual=identity.inspectProcess(workerData.expected.pid);
        if(JSON.stringify(actual)!==JSON.stringify(workerData.expected))throw new Error('Current generation creator observation changed');
      }
      parentPort.postMessage('verified');`, { eval: true, workerData: { expected, module } })
    try { const [message, exit] = await Promise.all([once(worker, 'message'), once(worker, 'exit')]); assert.equal(message[0], 'verified'); assert.equal(exit[0], 0) }
    finally { await worker.terminate() }
  }))
  t.diagnostic('Concurrent current-generation observations milliseconds: ' + Math.round(performance.now() - started))
  const child = spawn(process.execPath, ['-e', "process.send('ready');setInterval(()=>{},1000);setTimeout(()=>process.exit(0),10000).unref()"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  t.after(async () => { if (child.pid && child.exitCode === null && child.signalCode === null) { const ended = once(child, 'exit'); child.kill(); await ended } })
  await once(child, 'spawn'); await once(child, 'message')
  const observed = identity.inspectProcess(child.pid)
  assert.equal(observed.parent, process.pid)
  assert.deepEqual(identity.inspectProcess(child.pid), observed)
  const exited = once(child, 'exit'); child.kill(); await exited
  assert.equal(identity.isProcessExited(child.pid), true)
  assert.equal(identity.inspectProcess(child.pid), null)
})

test('isFileLockHeld probes exclusive locks non-destructively and is not inherited by children', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crabot-live-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'instance-controller.lock')
  assert.equal(identity.isFileLockHeld(file), false)
  writeFileSync(file, '{"generation":"g1"}\n')
  assert.equal(identity.isFileLockHeld(file), false)

  const lock = identity.tryFileLock(file, '{"generation":"g1"}\n')
  assert.ok(lock)
  assert.equal(identity.isFileLockHeld(file), true)
  assert.equal(readFileSync(file, 'utf8'), '{"generation":"g1"}\n')
  assert.deepEqual(await Promise.all([
    Promise.resolve().then(() => identity.isFileLockHeld(file)),
    Promise.resolve().then(() => identity.isFileLockHeld(file)),
  ]), [true, true])

  // Spawn a child while the parent holds the lock; releasing in the parent must free it.
  const child = spawn(process.execPath, ['-e', 'process.send("ready");setInterval(()=>{},1000)'], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGKILL'); await done }
  })
  await once(child, 'message')
  identity.releaseFileLock(lock)
  assert.equal(identity.isFileLockHeld(file), false)

  const childLock = spawn(process.execPath, [
    '-e',
    `const id=require(${JSON.stringify(fileURLToPath(new URL('../process-identity.cjs', import.meta.url)))});const h=id.tryFileLock(process.argv[1],'{"generation":"g2"}');process.send(Boolean(h));setInterval(()=>{},1000)`,
    file,
  ], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  t.after(async () => {
    if (childLock.exitCode === null && childLock.signalCode === null) { const done = once(childLock, 'exit'); childLock.kill('SIGKILL'); await done }
  })
  const [acquired] = await Promise.race([
    once(childLock, 'message'),
    once(childLock, 'exit').then(([code]) => { throw new Error(`childLock exited early with ${code}`) }),
  ])
  assert.equal(acquired, true)
  assert.equal(identity.isFileLockHeld(file), true)
  const ended = once(childLock, 'exit'); childLock.kill('SIGKILL'); await ended
  assert.equal(identity.isFileLockHeld(file), false)
})

test('getSystemBootIdentity and inspectProcessBirth match live processes and survive cross-user permission boundaries', () => {
  const self = identity.inspectProcess(process.pid)
  const birth = identity.inspectProcessBirth(process.pid)
  const boot = identity.getSystemBootIdentity()
  assert.ok(boot && typeof boot === 'string')
  assert.equal(identity.isStartedBeforeBoot(self.started, boot), false)
  assert.deepEqual(birth, {
    pid: process.pid,
    ...(process.platform === 'win32' ? {} : { owner: self.owner }),
    started: self.started,
  })
  assert.equal(identity.inspectProcessBirth(2_147_483_647), null)
  for (const invalid of [-1, 0, NaN, Infinity, '1', 1.5]) {
    assert.throws(() => identity.inspectProcessBirth(invalid), { code: 'CRABOT_PROCESS_IDENTITY' })
  }
  if (process.platform === 'darwin') {
    const pid1 = identity.inspectProcessBirth(1)
    assert.equal(pid1.pid, 1)
    assert.equal(pid1.owner, '0')
    assert.ok(pid1.started)
  }
})

test('classifyUnreadableRecordedProcess separates rebooted, reused, elevated, and unknown PIDs', () => {
  assert.equal(identity.isStartedBeforeBoot('100', '200', 'win32'), true)
  assert.equal(identity.isStartedBeforeBoot('200', '200', 'win32'), false)
  assert.equal(identity.isStartedBeforeBoot('100:500', '100:600', 'darwin'), true)
  assert.equal(identity.isStartedBeforeBoot('100:600', '100:500', 'darwin'), false)
  assert.equal(identity.isStartedBeforeBoot('11111111-1111-1111-1111-111111111111\n:42', '22222222-2222-2222-2222-222222222222', 'linux'), true)
  assert.equal(identity.isStartedBeforeBoot('invalid', '200', 'win32'), false)

  const denied = Object.assign(new Error('Cannot inspect process identity (Windows error 5, pid 4944)'), { code: 'CRABOT_PROCESS_IDENTITY' })
  const expected = { pid: 4944, parent: 1, owner: 'S-1-5-21-1', started: '134100000000000000', executable: 'C:\\node.exe' }
  assert.deepEqual(identity.classifyUnreadableRecordedProcess(expected, denied, {
    inspectProcessBirth: () => null,
    getSystemBootIdentity: () => '134200000000000000',
  }), { status: 'gone' })
  assert.deepEqual(identity.classifyUnreadableRecordedProcess(expected, denied, {
    inspectProcessBirth: () => ({ pid: 4944, started: '134199999999999999' }),
    getSystemBootIdentity: () => '134000000000000000',
  }), { status: 'gone' })
  const elevated = identity.classifyUnreadableRecordedProcess(expected, denied, {
    inspectProcessBirth: () => ({ pid: 4944, started: expected.started }),
    getSystemBootIdentity: () => '134000000000000000',
  })
  assert.equal(elevated.status, 'same_generation')
  assert.equal(elevated.elevated, true)

  const nonDenied = Object.assign(new Error('Transient probe error'), { code: 'CRABOT_PROCESS_IDENTITY' })
  const transient = identity.classifyUnreadableRecordedProcess(expected, nonDenied, {
    inspectProcessBirth: () => ({ pid: 4944, started: expected.started }),
    getSystemBootIdentity: () => '134000000000000000',
  })
  assert.equal(transient.status, 'same_generation')
  assert.equal(transient.elevated, false)

  assert.equal(identity.classifyUnreadableRecordedProcess(expected, denied, {
    inspectProcessBirth: () => { throw new Error('blocked') },
    getSystemBootIdentity: () => { throw new Error('blocked') },
  }).status, 'unknown')
})
