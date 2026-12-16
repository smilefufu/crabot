import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { join } from 'node:path'
const require = createRequire(import.meta.url)
const selected = process.env.CRABOT_JOB_TEST_CORE_ROOT
const { createWindowsMxcExecutionOwner, unpreparedWindowsExecutionReasons } = require(selected ? join(selected, 'scripts/lib/windows-execution-owner.cjs') : '../windows-execution-owner.cjs')

// Exercise only the admission lifecycle here. The kernel and actual MXC have separate native cases.
const signal = new AbortController().signal
const file = (path, byte) => ({ path, sha256: byte.repeat(64) })
function fixture(overrides = {}, options = {}) {
  const calls = [], admitted = new Set()
  const scope = {}
  let current = true, status = 'prepared', allowHash = true
  const native = {
    isWindowsExecutionStandardUser() { return true },
    createWindowsExecutionScope(...budget) { calls.push(budget); return scope },
    pinDirectory(dir) { calls.push('pin'); return dir },
    releaseDirectoryPin() { calls.push('unpin') },
    isPrivateDirectory() { return true }, isPrivateFile() { return true },
    reserveWindowsExecutionWork(owner) {
      assert.equal(owner, scope)
      const handle = {}
      admitted.add(handle)
      return handle
    },
    prepareWindowsExecutionWork(handle, image, argv, dir, materials) {
      assert.ok(admitted.has(handle))
      assert.deepEqual(argv, ['--config', 'C:\\Control\\policy.json'])
      assert.deepEqual(materials, ['C:\\Control\\policy.json'])
      assert.equal(image, 'C:\\Installed\\wxc-exec.exe')
      assert.equal(dir, 'C:\\Control')
      calls.push('prepare')
    },
    observeWindowsExecutionWork(handle) {
      assert.ok(admitted.has(handle))
      return { state: status, active_processes: status === 'stopped' ? 0 : 1, process: {pid:23,started:'original'} }
    },
    resumeWindowsExecutionWork(handle) { assert.ok(admitted.has(handle)); calls.push('resume'); status = 'running' },
    terminateWindowsExecutionWork(handle) { assert.ok(admitted.has(handle)); calls.push('stop'); status = 'stopping' },
    closeWindowsExecutionWork(handle) {
      assert.equal(status,'stopped'); assert.ok(admitted.delete(handle)); calls.push('close')
    },
    closeWindowsExecutionScope(owner) { assert.equal(scope,owner); assert.equal(admitted.size,0); calls.push('scope-close') },
    ...overrides,
  }
  const launch = { executable: file('C:\\Installed\\wxc-exec.exe','a'), policy: file('C:\\Control\\policy.json','b'),
    directory: 'C:\\Control', requireCurrent() { if (!current) throw new Error('owner changed') } }
  const owner = createWindowsMxcExecutionOwner({memory_bytes:10485760,pids:options.pids ?? 3,cpu_rate:1250},
    async reference => { assert.equal(reference, options.reference ?? 'bound work'); await options.beforeResolve?.(); return launch },
    {native, originals:options.originals, digest: options.readOriginalFiles ? undefined : async (path, maximum, digestSignal) => {
      await options.beforeDigest?.(path, digestSignal)
      return allowHash ? (path === launch.executable.path ? 'a' : 'b').repeat(64) : 'f'.repeat(64)
    }})
  return {owner,calls,launch,admitted,phase: p => {status=p},stale:()=>{current=false},badHash:()=>{allowHash=false}}
}

test('ties both fixed materials and the original Windows handle to an admitted work reference',async()=>{
  const f = fixture()
  const work = await f.owner.prepare('bound work', signal)
  assert.ok(!f.calls.includes('resume'))
  assert.equal(work.observe().state,'prepared')
  await work.start(signal)
  assert.equal(work.observe().state,'running')
  work.cancel()
  assert.equal(work.observe().state,'stopping')
  assert.throws(()=>work.close(),/exit/)
  f.phase('stopped'); work.close(); f.owner.close()
  assert.equal(f.admitted.size,0)
  assert.deepEqual(f.calls.filter(x=>typeof x==='string' && x!=='pin' && x!=='unpin'),['prepare','resume','stop','close','scope-close'])
})
test('reads the original Windows MXC and bounded policy bytes before resuming the protected work', async t => {
  const source = selected ?? fileURLToPath(new URL('../../../', import.meta.url))
  const image = join(source, 'crabot-native/vendor/mxc/1.1.0/win32-x64/wxc-exec.exe')
  const samplePolicy = join(source, 'crabot-shared/package.json')
  const imageHash = 'cb8f9253a2288bbb5e980d63216068ea3b640ebaf845ba3fccc0d3fe822f7a0d'
  const policyHash = createHash('sha256').update(await fs.readFile(samplePolicy)).digest('hex')
  const f = fixture({}, { pids: 1, readOriginalFiles: true })
  f.launch.executable.sha256 = imageHash
  f.launch.policy.sha256 = policyHash
  let policyFile = samplePolicy
  const opened = []
  const open = fs.open.bind(fs)
  // Map the two synthetic Windows names to real read-only test inputs. The owner's
  // own size check, file stream, checksum and close all use Node's original handle.
  t.mock.method(fs, 'open', (name, flags) => {
    assert.equal(flags, 'r')
    assert.ok(name === f.launch.executable.path || name === f.launch.policy.path)
    opened.push(name)
    return open(name === f.launch.executable.path ? image : policyFile, flags)
  })

  const first = await f.owner.prepare('bound work', signal)
  await first.start(signal)
  assert.deepEqual(opened, [f.launch.executable.path, f.launch.policy.path])
  first.cancel()
  f.phase('stopped')
  first.close()

  for (const [input, expected, error] of [
    [samplePolicy, imageHash, /Windows MXC work material changed/],
    [image, imageHash, /Unexpected Windows work material size/],
  ]) {
    policyFile = input
    f.launch.policy.sha256 = expected
    f.phase('prepared')
    const original = await f.owner.prepare('bound work', signal)
    await assert.rejects(original.start(signal), error)
    assert.equal(f.calls.filter(call => call === 'resume').length, 1)
    assert.equal(f.admitted.size, 1)
    await assert.rejects(f.owner.prepare('bound work', signal), { code: 'CAPACITY_WAIT' })
    f.phase('stopped')
    original.close()
  }
  f.owner.close()
})

test('stale authority, edited materials or abort cannot start or release the original tree',async()=>{
  for(const cause of ['authority','digest','abort','missing signal']){
    const f = fixture(), controller = new AbortController()
    const work = await f.owner.prepare('bound work',controller.signal)
    if(cause==='authority') f.stale()
    if(cause==='digest') f.badHash()
    if(cause==='abort') controller.abort()
    await assert.rejects(work.start(cause==='missing signal' ? undefined : controller.signal))
    assert.ok(!f.calls.includes('resume'))
    assert.ok(f.calls.includes('stop'))
    assert.equal(f.admitted.size,1)
    f.phase('stopped');work.close();f.owner.close()
  }
})
test('cancelling the original Windows admission prevents a fresh start signal from resuming the same work', async () => {
  for (const stage of ['before start', 'during material verification']) {
    const admission = new AbortController()
    const entered = Promise.withResolvers(), proceed = Promise.withResolvers()
    const f = fixture({}, { pids: 1, beforeDigest: async () => {
      if (stage === 'during material verification') {
        entered.resolve()
        await proceed.promise
      }
    } })
    const work = await f.owner.prepare('bound work', admission.signal)
    if (stage === 'before start') admission.abort()
    const starting = work.start(signal)
    if (stage === 'during material verification') {
      await entered.promise
      admission.abort()
      proceed.resolve()
    }
    await assert.rejects(starting, { name: 'AbortError' })
    assert.ok(!f.calls.includes('resume'))
    assert.ok(f.calls.includes('stop'))
    await assert.rejects(f.owner.prepare('bound work', signal), { code: 'CAPACITY_WAIT' })
    f.phase('stopped')
    work.close()
    const replacement = await f.owner.prepare('bound work', signal)
    await replacement.start(signal)
    assert.equal(replacement.observe().state, 'running')
    replacement.cancel()
    f.phase('stopped')
    replacement.close()
    f.owner.close()
  }
})
test('rejects a caller-supplied host image and retains all names before protected dispatch',async()=>{
  const f=fixture()
  f.launch.executable.path='C:\\Windows\\System32\\cmd.exe'
  await assert.rejects(f.owner.prepare('bound work',signal),/MXC/)
  assert.ok(!f.calls.includes('prepare'))
  f.owner.close()
})
test('a service or elevated Windows session is rejected before any budget or workload is created',()=>{
  const native = {isWindowsExecutionStandardUser:()=>false,createWindowsExecutionScope:()=>assert.fail('unqualified work')}
  assert.throws(()=>createWindowsMxcExecutionOwner({memory_bytes:1,pids:1,cpu_rate:1},()=>assert.fail('unexpected launch'),{native}),/standard user/)
})
test('creation failure retains the original job until it can actually be observed empty', async () => {
  const f = fixture({prepareWindowsExecutionWork() { throw new Error('native startup interrupted') }})
  let original
  await assert.rejects(f.owner.prepare('bound work', signal), error => {
    assert.equal(error.code, 'OUTCOME_UNKNOWN')
    original = error.work
    return true
  })
  assert.equal(f.admitted.size, 1)
  assert.ok(!f.calls.includes('resume'))
  assert.ok(!f.calls.includes('unpin'))
  assert.throws(() => original.close(), /exit/)
  assert.throws(() => f.owner.close(), /retained/)
  await assert.rejects(original.start(signal))
  f.phase('stopped')
  original.close()
  f.owner.close()
  assert.equal(f.admitted.size, 0)
})
test('failure before an original job is reserved cannot have created a workload', async () => {
  const f = fixture({reserveWindowsExecutionWork() { throw new Error('create empty job denied') }})
  await assert.rejects(f.owner.prepare('bound work', signal), /create empty job denied/)
  assert.equal(f.admitted.size, 0)
  assert.equal(f.calls.filter(x => x === 'pin').length, f.calls.filter(x => x === 'unpin').length)
  f.owner.close()
})
test('cancelling during the final authority check refuses late resume and retains the original tree',async()=>{
  const f=fixture()
  let release, reached
  const waiting=new Promise(resolve=>{reached=resolve})
  let checks=0
  f.launch.requireCurrent = async () => {
    if (++checks === 2) { reached(); await new Promise(resolve=>{release=resolve}) }
  }
  const original=await f.owner.prepare('bound work',signal)
  const starting=original.start(signal)
  await waiting
  original.cancel();release()
  await assert.rejects(starting,/changed/)
  assert.ok(!f.calls.includes('resume'))
  assert.throws(()=>f.owner.close(),/retained/)
  f.phase('stopped'); original.close(); f.owner.close()
})

const unexpectedWorkCall = () => assert.fail('readiness diagnostics must not create or operate on work')
const diagnosticWorkMethods = {
  reserveWindowsExecutionWork: unexpectedWorkCall,
  prepareWindowsExecutionWork: unexpectedWorkCall,
  resumeWindowsExecutionWork: unexpectedWorkCall,
  observeWindowsExecutionWork: unexpectedWorkCall,
  terminateWindowsExecutionWork: unexpectedWorkCall,
  closeWindowsExecutionWork: unexpectedWorkCall,
}

test('Windows readiness diagnostics distinguish the current execution token and aggregate Job support', () => {
  const failure = () => { throw new Error('unavailable') }
  assert.deepEqual(unpreparedWindowsExecutionReasons(failure), ['PROFILE_UNQUALIFIED', 'OWNER_UNVERIFIED', 'RESOURCE_UNVERIFIED'])
  for (const owner of [false, true]) {
    for (const resources of [false, true]) {
      const empty = {}
      let closed = false
      const reasons = unpreparedWindowsExecutionReasons(() => ({
        isWindowsExecutionStandardUser: () => owner,
        createWindowsExecutionScope(memory, pids, cpu) {
          assert.ok(memory > 0 && pids === 1 && cpu > 0)
          if (!resources) failure()
          return empty
        },
        closeWindowsExecutionScope(scope) {
          assert.equal(scope, empty)
          closed = true
        },
        ...diagnosticWorkMethods,
      }))
      const expected = ['PROFILE_UNQUALIFIED']
      if (!owner) expected.push('OWNER_UNVERIFIED')
      if (!resources) expected.push('RESOURCE_UNVERIFIED')
      assert.deepEqual(reasons, expected)
      assert.equal(closed, resources)
    }
  }
  assert.deepEqual(unpreparedWindowsExecutionReasons(() => ({
    ...diagnosticWorkMethods,
    isWindowsExecutionStandardUser: failure,
    createWindowsExecutionScope: () => ({}),
    closeWindowsExecutionScope: failure,
  })), ['PROFILE_UNQUALIFIED', 'OWNER_UNVERIFIED', 'RESOURCE_UNVERIFIED'])
})

test('Windows readiness reports incomplete Job controls before allocating its empty probe', () => {
  let emptyCreated = 0
  const scope = {
    createWindowsExecutionScope() { emptyCreated++; return {} },
    closeWindowsExecutionScope() {},
    ...diagnosticWorkMethods,
  }
  for (const missing of Object.keys(scope)) {
    const native = { ...scope, [missing]: undefined, isWindowsExecutionStandardUser: () => true }
    assert.deepEqual(unpreparedWindowsExecutionReasons(() => native),
      ['PROFILE_UNQUALIFIED', 'RESOURCE_UNVERIFIED'], missing)
  }
  assert.equal(emptyCreated, 0)
})

test('aggregate Windows capacity waits without retaining a new work or blocking later reuse', async () => {
  let full = true
  const f = fixture({ reserveWindowsExecutionWork() {
    if (full) throw Object.assign(new Error('Windows work capacity is unavailable'), { code: 'CAPACITY_WAIT' })
    const handle = {}
    f.admitted.add(handle)
    return handle
  } }, { pids: 1 })
  await assert.rejects(f.owner.prepare('bound work', signal), error =>
    error.code === 'CAPACITY_WAIT' && !error.work)
  assert.equal(f.admitted.size, 0)
  assert.equal(f.calls.filter(x => x === 'pin').length, f.calls.filter(x => x === 'unpin').length)
  assert.ok(!f.calls.includes('prepare'))
  full = false
  const next = await f.owner.prepare('bound work', signal)
  await next.start(signal)
  next.cancel()
  f.phase('stopped')
  next.close()
  f.owner.close()
})

test('outstanding Windows admissions are bounded before asynchronous reference lookup', async () => {
  let release
  let lookups = 0
  const f = fixture({}, { pids: 1, beforeResolve: async () => {
    if (++lookups === 1) await new Promise(resolve => { release = resolve })
  } })
  const pending = f.owner.prepare('bound work', signal)
  try {
    await assert.rejects(f.owner.prepare('bound work', signal), { code: 'CAPACITY_WAIT' })
    assert.equal(lookups, 1)
    assert.equal(f.admitted.size, 0)
  } finally { release() }
  const work = await pending
  await assert.rejects(f.owner.prepare('bound work', signal), { code: 'CAPACITY_WAIT' })
  assert.equal(lookups, 1)
  work.cancel()
  f.phase('stopped')
  work.close()
  const next = await f.owner.prepare('bound work', signal)
  assert.equal(lookups, 2)
  next.cancel()
  f.phase('stopped')
  next.close()
  f.owner.close()
})

test('a previously reserved Windows job that reaches capacity settles only its own admission', async () => {
  for (const exitConfirmed of [true, false]) {
    const full = Object.assign(new Error('Windows work capacity is unavailable'), { code: 'CAPACITY_WAIT' })
    const f = fixture({
      prepareWindowsExecutionWork() { throw full },
      terminateWindowsExecutionWork() { f.phase(exitConfirmed ? 'stopped' : 'stopping') },
    }, { pids: 1 })
    let previous
    await assert.rejects(f.owner.prepare('bound work', signal), error => {
      previous = error.work
      return exitConfirmed ? error === full : error.code === 'OUTCOME_UNKNOWN'
    })
    if (!exitConfirmed) {
      assert.equal(f.admitted.size, 1)
      await assert.rejects(f.owner.prepare('bound work', signal), { code: 'CAPACITY_WAIT' })
      f.phase('stopped')
      previous.close()
      previous.close()
    }
    assert.equal(f.admitted.size, 0)
    assert.equal(f.calls.filter(call => call === 'close').length, 1)
    assert.equal(f.calls.filter(call => call === 'resume').length, 0)
    f.owner.close()
  }
})

test('unconfirmed setup failure retains an admission until the same original job is closed', async () => {
  const f = fixture({ prepareWindowsExecutionWork() { throw new Error('setup interrupted') } }, { pids: 1 })
  let previous
  await assert.rejects(f.owner.prepare('bound work', signal), error => {
    previous = error.work
    return error.code === 'OUTCOME_UNKNOWN'
  })
  await assert.rejects(f.owner.prepare('bound work', signal), { code: 'CAPACITY_WAIT' })
  assert.equal(f.admitted.size, 1)
  f.phase('stopped')
  previous.close()
  let later
  await assert.rejects(f.owner.prepare('bound work', signal), error => {
    later = error.work
    return error.code === 'OUTCOME_UNKNOWN'
  })
  assert.notEqual(later, previous)
  f.phase('stopped')
  later.close()
  f.owner.close()
})

test('an aborted catalogue lookup never enters the next Windows authorization check', async () => {
  const lookup = Promise.withResolvers()
  const f = fixture({}, { pids: 1, beforeResolve: () => lookup.promise })
  let checks = 0
  f.launch.requireCurrent = () => { checks++ }
  const controller = new AbortController()
  const pending = f.owner.prepare('bound work', controller.signal)
  controller.abort()
  lookup.resolve()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(checks, 0)
  assert.equal(f.admitted.size, 0)
  f.owner.close()
})

test('a retired Windows work never reads another material or calls its old authority after slot reuse', async () => {
  for (const pauseAfter of [1, 2]) {
    const reading = Promise.withResolvers(), finish = Promise.withResolvers()
    const reads = []
    const f = fixture({}, { pids: 1, beforeDigest: async path => {
      reads.push(path)
      if (reads.length === pauseAfter) {
        reading.resolve()
        await finish.promise
      }
    } })
    let oldChecks = 0
    f.launch.requireCurrent = () => { oldChecks++ }
    const old = await f.owner.prepare('bound work', signal)
    const starting = old.start(signal)
    await reading.promise
    old.cancel()
    f.phase('stopped')
    old.close()
    f.launch.requireCurrent = () => {}
    const replacement = await f.owner.prepare('bound work', signal)
    finish.resolve()
    await assert.rejects(starting, /authorization has changed/)
    assert.equal(reads.length, pauseAfter)
    assert.equal(oldChecks, 1)
    assert.ok(!f.calls.includes('resume'))
    await replacement.start(signal)
    assert.equal(replacement.observe().state, 'running')
    replacement.cancel()
    f.phase('stopped')
    replacement.close()
    f.owner.close()
  }
})

test('Windows cancellation and verified exit interrupt the original pending checks', async () => {
  for (const pendingStage of ['material', 'authority']) {
    const entered = Promise.withResolvers(), finish = Promise.withResolvers()
    let checking
    function hold(input) {
      checking = input
      entered.resolve()
      input.addEventListener('abort', finish.resolve, { once: true })
      return finish.promise
    }
    const f = fixture({}, { pids: 1, beforeDigest: (path, input) => {
      if (pendingStage === 'material' && !checking) return hold(input)
    } })
    let checks = 0
    f.launch.requireCurrent = input => {
      if (++checks === 2 && pendingStage === 'authority') return hold(input)
    }
    const original = await f.owner.prepare('bound work', signal)
    const starting = original.start(signal)
    await entered.promise
    if (pendingStage === 'material') {
      original.cancel()
      await assert.rejects(f.owner.prepare('bound work', signal), { code: 'CAPACITY_WAIT' })
    }
    f.phase('stopped')
    original.close()
    const interrupted = checking.aborted
    finish.resolve()
    await assert.rejects(starting, /authorization has changed/)
    assert.equal(interrupted, true)
    assert.equal(signal.aborted, false)
    const replacement = await f.owner.prepare('bound work', signal)
    await replacement.start(signal)
    assert.equal(replacement.observe().state, 'running')
    replacement.cancel()
    f.phase('stopped')
    replacement.close()
    f.owner.close()
  }
})

test('a failed Windows stop interrupts pending authorization and retains the original reservation', async () => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers()
  const f = fixture({ terminateWindowsExecutionWork() { throw new Error('original stop unconfirmed') } }, { pids: 1 })
  let calls = 0, checking
  f.launch.requireCurrent = input => {
    if (++calls === 2) {
      checking = input
      entered.resolve()
      input.addEventListener('abort', finish.resolve, { once: true })
      return finish.promise
    }
  }
  const original = await f.owner.prepare('bound work', signal)
  const starting = original.start(signal)
  await entered.promise
  assert.throws(() => original.cancel(), /stop unconfirmed/)
  const interrupted = checking.aborted
  finish.resolve()
  await assert.rejects(starting, /stop unconfirmed/)
  assert.equal(interrupted, true)
  await assert.rejects(f.owner.prepare('bound work', signal), { code: 'CAPACITY_WAIT' })
  assert.throws(() => original.close(), /exit/)
  f.phase('stopped')
  original.close()
  f.owner.close()
})

const transportPresent = Object.fromEntries(['bindWindowsMxcHandoff', 'verifyWindowsMxcHandoff', 'windowsMxcLauncherExited',
  'acceptPipe', 'inspectPeer', 'readPipe', 'writePipe', 'readWindowsMxcPipe', 'writeWindowsMxcPipe', 'closeWindowsMxcPipe']
  .map(method => [method, () => assert.fail('unexpected dispatch before start')]))

test('the stream entry cannot use a direct MXC or an unverified launcher',async()=>{
  const f=fixture()
  await assert.rejects(f.owner.prepareStdio('bound work',signal),/launcher/)
  f.launch.launcher=file('C:\\Installed\\bin\\other.exe','b')
  await assert.rejects(f.owner.prepareStdio('bound work',signal),/launcher/)
  assert.equal(f.admitted.size,0);assert.ok(!f.calls.includes('prepare'))
  f.owner.close()
})

test('the stream entry prepares only the pinned one-shot launcher with its original private control and source',async()=>{
  const ends=[],closed=[]
  const f=fixture({
    ...transportPresent,
    createPipeServer(address){ends.push(address);return address},
    closePipeServer(server){closed.push(server)},
    prepareWindowsMxcHandoff(_work,launcher,names,dir,image){
      assert.equal(launcher,'C:\\Installed\\bin\\crabot.exe')
      assert.equal(image,'C:\\Installed\\wxc-exec.exe');assert.equal(dir,'C:\\Control')
      assert.deepEqual(names.map(name=>'\\\\.\\pipe\\crabot-desktop-'+name),ends)
    },
  })
  f.launch.launcher=file('C:\\Installed\\bin\\crabot.exe','b')
  const work=await f.owner.prepareStdio('bound work',signal)
  work.cancel()
  assert.deepEqual(closed,ends)
  assert.ok(!f.calls.includes('prepare')&&!f.calls.includes('resume'))
  await assert.rejects(work.start(signal),/cannot start/)
  f.phase('stopped');work.close();f.owner.close()
})

test('losing only the fixed launcher digest before start cancels and retains until original stop is confirmed',async()=>{
  const checked=[],f=fixture({
    ...transportPresent,
    createPipeServer(address){return address},closePipeServer(){},prepareWindowsMxcHandoff(){},
  },{beforeDigest:path=>{checked.push(path)}})
  f.launch.launcher=file('C:\\Installed\\bin\\crabot.exe','c')
  const work=await f.owner.prepareStdio('bound work',signal)
  await assert.rejects(work.start(signal),/material changed/)
  assert.deepEqual(checked,[f.launch.executable.path,f.launch.policy.path,f.launch.launcher.path])
  assert.ok(!f.calls.includes('resume'));assert.throws(()=>f.owner.close(),/retained/)
  f.phase('stopped');work.close();f.owner.close()
})

test('an incomplete Windows handoff installation fails before resource reservation',async()=>{
  const f=fixture({createPipeServer(){throw Error('pipe should not have been created')}})
  f.launch.launcher=file('C:\\Installed\\bin\\crabot.exe','b')
  await assert.rejects(f.owner.prepareStdio('bound work',signal),/Windows MXC stream component/)
  assert.deepEqual(f.admitted.size,0);assert.ok(!f.calls.includes('pin'));f.owner.close()
})

test('capacity reported after the fixed native create is entered is not proof that no work was created', async () => {
  const reference = Object.freeze({}), capacity = Object.assign(Error('original capacity'), { code: 'CAPACITY_WAIT' })
  let creations = 0
  const f = fixture({
    ...transportPresent,
    createPipeServer(address) { return address }, closePipeServer() {},
    prepareWindowsMxcHandoff() { creations++; throw capacity },
    terminateWindowsExecutionWork() { f.phase('stopped') },
  }, { reference })
  f.launch.launcher = file('C:\\Installed\\bin\\crabot.exe', 'b')
  await assert.rejects(f.owner.prepareStdio(reference, signal), error => {
    assert.equal(error, capacity)
    assert.equal(f.owner.failedPreparation(reference, error), undefined)
    return true
  })
  assert.equal(creations, 1)
  f.owner.close()
})

test('after an uncertain handoff only the original failure and reference return its retained work', async () => {
  const reference = Object.freeze({})
  const f = fixture({
    ...transportPresent,
    createPipeServer(address) { return address }, closePipeServer() {},
    prepareWindowsMxcHandoff() { throw Error('native outcome unknown') },
  }, { reference })
  f.launch.launcher = file('C:\\Installed\\bin\\crabot.exe', 'b')
  await assert.rejects(f.owner.prepareStdio(reference, signal), error => {
    assert.equal(error.code, 'OUTCOME_UNKNOWN')
    assert.deepEqual(f.owner.failedPreparation(reference, error), { state: 'unknown', work: error.work })
    assert.equal(f.owner.failedPreparation({ ...reference }, error), undefined)
    assert.equal(f.owner.failedPreparation(reference, { code: error.code, work: error.work }), undefined)
    assert.throws(() => error.work.close(), /exit/)
    f.phase('stopped')
    error.work.close()
    return true
  })
  f.owner.close()
})

test('a declined empty Job reservation proves absence only after all original directory pins have been released', async () => {
  for (const releaseFails of [false, true]) {
    const reference = Object.freeze({}), capacity = Object.assign(Error('no room for the empty Job'), { code: 'CAPACITY_WAIT' })
    const cleanupFailure = Error('directory pin remains unverified')
    let pins = 0, creations = 0
    const f = fixture({
      ...transportPresent, createPipeServer() {}, closePipeServer() {}, prepareWindowsMxcHandoff() { creations++ },
      pinDirectory(dir) { pins++; return dir },
      reserveWindowsExecutionWork() { throw capacity },
      releaseDirectoryPin() { if (releaseFails) throw cleanupFailure; pins-- },
    }, { reference })
    f.launch.launcher = file('C:\\Installed\\bin\\crabot.exe', 'b')
    await assert.rejects(f.owner.prepareStdio(reference, signal), error => {
      assert.equal(error, releaseFails ? cleanupFailure : capacity)
      assert.deepEqual(f.owner.failedPreparation(reference, error), releaseFails ? undefined : { state: 'not_created' })
      return true
    })
    assert.equal(creations, 0)
    assert.equal(pins > 0, releaseFails)
    if (!releaseFails) f.owner.close()
  }
})

test('revocation after reserving an empty Job proves absence only after closing it and its original pipes and pins', async () => {
  for (const cleanup of ['complete', 'unconfirmed', 'unexpected process']) {
    const reference = Object.freeze({}), controller = new AbortController(), revoked = Error('Agent revoked')
    const servers = new Set(), steps = []
    const observation = { state: 'stopped', active_processes: 0, process: null, exit_code: null }
    if (cleanup === 'unconfirmed') observation.state = 'stopping'
    if (cleanup === 'unexpected process') observation.process = { pid: 42 }
    const f = fixture({
      ...transportPresent,
      createPipeServer(address) { servers.add(address); return address },
      closePipeServer(server) { assert.ok(servers.delete(server)) },
      prepareWindowsMxcHandoff() { steps.push('create') },
      terminateWindowsExecutionWork() { f.phase('stopped') },
      observeWindowsExecutionWork() { return observation },
    }, { reference, originals: {
      markCreating() { steps.push('record') },
      bindSuspended() { steps.push('bind') },
    } })
    f.launch.launcher = file('C:\\Installed\\bin\\crabot.exe', 'b')
    f.launch.requireCurrent = async () => { if (servers.size === 3) controller.abort(revoked) }
    await assert.rejects(f.owner.prepareStdio(reference, controller.signal), error => {
      const outcome = f.owner.failedPreparation(reference, error)
      assert.equal(servers.size, 0)
      assert.deepEqual(steps, [])
      if (cleanup === 'complete') {
        assert.equal(error, revoked)
        assert.deepEqual(outcome, { state: 'not_created' })
        assert.equal(f.owner.failedPreparation({ ...reference }, error), undefined)
      } else {
        assert.equal(error.code, 'OUTCOME_UNKNOWN')
        assert.deepEqual(outcome, { state: 'unknown', work: error.work })
        assert.throws(() => f.owner.close(), /retained/)
        Object.assign(observation, { state: 'stopped', process: null })
        error.work.close()
      }
      return true
    })
    assert.equal(f.calls.filter(call => call === 'close').length, 1)
    assert.equal(f.calls.filter(call => call === 'unpin').length, 3)
    f.owner.close()
  }
})

test('accounted Windows owner records creation before the original launcher and refuses an unrecorded dispatch', async () => {
  for (const fail of [true, false]) {
    const steps = [], reference = Object.freeze({})
    const originals = {
      markCreating(bound, budget) {
        assert.equal(bound, reference)
        assert.deepEqual(budget,{memory_bytes:10485760,pids:3,cpu_rate:1250})
        steps.push('record')
        if (fail) throw Error('original row could not be verified')
        return Object.freeze({ work_id: 'bound' })
      },
      bindSuspended() { assert.fail('not started') },
    }
    const f = fixture({
      ...transportPresent,
      createPipeServer(address) { return address }, closePipeServer() {},
      prepareWindowsMxcHandoff() { steps.push('create') },
    }, { reference, originals })
    f.launch.launcher = file('C:\\Installed\\bin\\crabot.exe','b')
    await assert.rejects(f.owner.prepare(reference,signal))
    assert.deepEqual(steps,[])
    if (fail) {
      let owned
      await assert.rejects(f.owner.prepareStdio(reference,signal), error => {
        owned = error.work
        return error.code === 'OUTCOME_UNKNOWN'
      })
      assert.deepEqual(steps,['record'])
      f.phase('stopped');owned.close()
    } else {
      const owned = await f.owner.prepareStdio(reference,signal)
      assert.deepEqual(steps,['record','create'])
      owned.cancel();f.phase('stopped');owned.close()
    }
    f.owner.close()
  }
})
