import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const selected = process.env.CRABOT_JOB_TEST_CORE_ROOT
const library = selected ? pathToFileURL(join(selected, 'scripts/lib/process-identity.cjs')).href : '../process-identity.cjs'
const native = process.platform === 'win32' ? (await import(library)).default : undefined
const windows = { skip: !native?.createWindowsExecutionScope }
const memory = 512 * 1024**2
async function until(read, timeoutMessage = 'Timed out observing original Windows workload') {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) { const result = await read(); if (result) return result; await delay(25) }
  throw new Error(timeoutMessage)
}
async function environment(t, pids = 4) {
  const directory = await mkdtemp(join(tmpdir(), 'crabot-win-work-'))
  const scope = native.createWindowsExecutionScope(memory,pids,1250), tracked = new Set()
  t.after(async () => {
    for (const item of tracked) {
      native.terminateWindowsExecutionWork(item)
      await until(() => native.observeWindowsExecutionWork(item).state === 'stopped')
      native.closeWindowsExecutionWork(item)
    }
    native.closeWindowsExecutionScope(scope)
    await rm(directory,{recursive:true,force:true})
  })
  function reserve() {
    const item = native.reserveWindowsExecutionWork(scope)
    tracked.add(item)
    return item
  }
  return {directory, scope, reserve, prepare(image, args, files = []) {
    const item = reserve()
    native.prepareWindowsExecutionWork(item, image, args, directory, files)
    return item
  }}
}

test('protected Windows work reads back aggregate limits before both Node and a native file comparison run',windows,async t=>{
  const {directory,prepare}=await environment(t)
  const marker=join(directory,'result.txt'), reference=join(directory,'reference.txt')
  const digest=createHash('sha256').update('bounded native smoke').digest('hex')
  await writeFile(reference,digest)
  const script="require('node:fs').writeFileSync(process.argv[1],require('node:crypto').createHash('sha256').update('bounded native smoke').digest('hex'))"
  const work=prepare(process.execPath,['-e',script,marker])
  const first=native.observeWindowsExecutionWork(work)
  assert.deepEqual([first.state,first.memory_bytes,first.pids,first.cpu_rate,first.active_processes],['prepared',memory,4,1250,1])
  await assert.rejects(readFile(marker),{code:'ENOENT'})
  native.resumeWindowsExecutionWork(work)
  assert.throws(()=>native.resumeWindowsExecutionWork(work))
  await until(()=>native.observeWindowsExecutionWork(work).state==='stopped')
  assert.equal(native.observeWindowsExecutionWork(work).exit_code,0)
  assert.equal(await readFile(marker,'utf8'),digest)
  const different=join(directory,'different.txt'), report=join(directory,'comparisons.json')
  await writeFile(different,'X'+digest.slice(1))
  const binary=join(process.env.SystemRoot,'System32','fc.exe')
  const compareFiles=`
    const { spawnSync } = require('node:child_process')
    const [binary, reference, copy, different, report] = process.argv.slice(1)
    const results = [copy, different].map(file => {
      const { status, signal, error } = spawnSync(binary, ['/b', reference, file], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
      })
      return [status, signal, error?.code ?? null]
    })
    require('node:fs').writeFileSync(report, JSON.stringify(results))
  `
  const compare=prepare(process.execPath,['-e',compareFiles,binary,reference,marker,different,report],
    [binary,reference,marker,different])
  native.resumeWindowsExecutionWork(compare)
  await until(()=>native.observeWindowsExecutionWork(compare).state==='stopped')
  const stopped=native.observeWindowsExecutionWork(compare)
  assert.deepEqual([stopped.exit_code,stopped.active_processes,stopped.instance_active_processes],[0,0,0])
  assert.deepEqual(JSON.parse(await readFile(report,'utf8')),[[0,null,null],[1,null,null]])
})

test('protected Windows work keeps a detached descendant and cancels only the original workload',windows,async t=>{
  const {directory,scope,prepare}=await environment(t)
  const witness=join(directory,'child.json')
  const script="const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},18000)'],{detached:true,windowsHide:true,stdio:'ignore'});c.unref();require('node:fs').writeFileSync(process.argv[1],JSON.stringify({pid:c.pid,parent:process.pid}))"
  const original=prepare(process.execPath,['-e',script,witness])
  const sibling=prepare(process.execPath,['-e','setTimeout(()=>{},18000)'])
  const originalSibling=native.observeWindowsExecutionWork(sibling).process
  native.resumeWindowsExecutionWork(sibling);native.resumeWindowsExecutionWork(original)
  await until(()=>native.observeWindowsExecutionWork(original).exit_code===0)
  const late=native.observeWindowsExecutionWork(original), record=JSON.parse(await readFile(witness,'utf8'))
  assert.equal(late.process.pid,record.parent)
  assert.equal(late.state,'running')
  assert.equal(late.active_processes,1)
  const child=native.inspectProcess(record.pid)
  assert.equal(child.parent,record.parent)
  assert.equal(child.owner,late.process.owner)
  assert.throws(()=>native.closeWindowsExecutionWork(original))
  assert.throws(()=>native.closeWindowsExecutionScope(scope))
  native.terminateWindowsExecutionWork(original)
  await until(()=>native.observeWindowsExecutionWork(original).state==='stopped' && native.isProcessExited(record.pid))
  const other=native.observeWindowsExecutionWork(sibling)
  assert.equal(other.state,'running')
  assert.equal(other.exit_code,null)
  assert.ok(native.sameProcess(originalSibling,native.inspectProcess(other.process.pid)))
  // Windows may keep a console host in the sibling Job until its Node exits.
  assert.ok(other.active_processes >= 1)
  assert.equal(other.instance_active_processes,other.active_processes)
})

test('protected Windows process limit covers sibling jobs and is reusable only after the first tree exits', windows, async t => {
  const limited = await environment(t, 2)
  // Its cleanup runs last, after both scopes release work in this directory.
  const control = await environment(t, 3)
  const directory = control.directory
  const marker = join(directory, 'third-process.txt')
  const childProgram = [
    "const fs = require('node:fs'), ready = process.argv[1]",
    "fs.writeFileSync(ready + '.tmp', JSON.stringify({pid: process.pid, parent: process.ppid}), {flag: 'wx'})",
    "fs.renameSync(ready + '.tmp', ready)",
    "setTimeout(() => {}, 18000)",
  ].join('\n')
  const pair = ['-e', "require('node:child_process').spawn(process.execPath,['-e',...process.argv.slice(1)],{stdio:'ignore',windowsHide:true})", childProgram]
  const probe = ['-e', "require('node:fs').writeFileSync(process.argv[1],'bounded third process',{flag:'wx'});process.exit(37)", marker]
  const prepare = (work, args) => native.prepareWindowsExecutionWork(work, process.execPath, args, directory, [])
  async function runProbe(work) {
    native.resumeWindowsExecutionWork(work)
    await until(() => native.observeWindowsExecutionWork(work).state === 'stopped')
    assert.equal(native.observeWindowsExecutionWork(work).exit_code, 37)
    assert.equal(await readFile(marker, 'utf8'), 'bounded third process')
  }

  for (const [budget, owner] of [[3, control], [2, limited]]) {
    // A reservation must check the current shared limit again at creation.
    const label = `process limit ${budget}`
    t.diagnostic(`Checking the original pair and sibling at ${label}`)
    const ready = join(directory, `child-ready-${budget}.json`)
    const extra = owner.reserve()
    const original = owner.reserve()
    prepare(original, [...pair, ready])
    native.resumeWindowsExecutionWork(original)
    await until(() => existsSync(ready), `${label}: the Node child did not publish its ready file`)
    const {pid, parent} = JSON.parse(await readFile(ready, 'utf8'))
    const active = native.observeWindowsExecutionWork(original)
    assert.equal(parent, active.process.pid, `${label}: the ready file belongs to another parent`)
    assert.ok(native.sameProcess(active.process, native.inspectProcess(parent)), `${label}: the original parent exited`)
    const child = native.inspectProcess(pid)
    assert.ok(child && pid !== parent && child.parent === parent && child.owner === active.process.owner
      && child.executable === active.process.executable, `${label}: the original Node child is no longer present`)
    assert.deepEqual([active.memory_bytes, active.cpu_rate, active.pids], [memory, 1250, budget])
    assert.deepEqual([active.state, active.active_processes, active.instance_active_processes], ['running', 2, 2],
      `${label}: both Node processes are ready; observed work/instance ${active.active_processes}/${active.instance_active_processes}, expected 2/2`)

    if (budget === 3) {
      prepare(extra, probe)
      const third = native.observeWindowsExecutionWork(extra)
      assert.deepEqual([third.state, third.active_processes, third.instance_active_processes], ['prepared', 1, 3])
      await runProbe(extra)
      await rm(marker)
    } else {
      assert.throws(() => owner.reserve(), { code: 'CAPACITY_WAIT' })
      assert.throws(() => prepare(extra, probe), {
        code: 'CAPACITY_WAIT',
      })
      assert.throws(() => native.resumeWindowsExecutionWork(extra))
      native.terminateWindowsExecutionWork(extra)
      await until(() => native.observeWindowsExecutionWork(extra).state === 'stopped')
      assert.equal(native.observeWindowsExecutionWork(extra).active_processes, 0)
      await assert.rejects(readFile(marker), { code: 'ENOENT' })
    }

    const survivor = native.observeWindowsExecutionWork(original)
    assert.equal(survivor.exit_code, null, `${label}: the original parent exited during the sibling check`)
    assert.ok(native.sameProcess(child, native.inspectProcess(pid)), `${label}: the original Node child exited during the sibling check`)
    assert.deepEqual([survivor.state, survivor.active_processes, survivor.instance_active_processes], ['running', 2, 2],
      `${label}: after the sibling check, observed work/instance ${survivor.active_processes}/${survivor.instance_active_processes}, expected 2/2`)
    native.terminateWindowsExecutionWork(original)
    await until(() => native.observeWindowsExecutionWork(original).state === 'stopped')
    assert.equal(native.observeWindowsExecutionWork(original).instance_active_processes, 0)
  }

  t.diagnostic('Checking reuse at process limit 2 after the original tree exits')
  const reused = limited.reserve()
  prepare(reused, probe)
  await runProbe(reused)
  assert.equal(native.observeWindowsExecutionWork(reused).instance_active_processes, 0)
  t.diagnostic('same third process exited 37 at limit 3, was denied at capacity 2 before execution, exited 37 after both original processes stopped')
})

test('losing the original Windows execution owner ends its remaining descendant and preserves another owner', windows, async t => {
  const { directory, prepare } = await environment(t)
  const independent = prepare(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'])
  native.resumeWindowsExecutionWork(independent)
  const binding = fileURLToPath(new URL(library, import.meta.url))
  const rootProgram = [
    "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'],",
    "  { detached: true, windowsHide: true, stdio: 'ignore' })",
    "child.unref()",
    "require('node:fs').writeFileSync(process.argv[1], String(child.pid))",
  ].join('\n')
  const ownerProgram = [
    "const [binding, directory, rootProgram, marker] = process.argv.slice(1)",
    "const native = require(binding), fs = require('node:fs')",
    "const scope = native.createWindowsExecutionScope(536870912, 3, 1250)",
    "const work = native.reserveWindowsExecutionWork(scope)",
    "native.prepareWindowsExecutionWork(work, process.execPath, ['-e', rootProgram, marker], directory, [])",
    "native.resumeWindowsExecutionWork(work)",
    "const deadline = setTimeout(() => process.exit(10), 15000)",
    "const poll = setInterval(() => {",
    "  const original = native.observeWindowsExecutionWork(work)",
    "  if (original.exit_code !== 0 || original.active_processes !== 1 || !fs.existsSync(marker)) return",
    "  const descendant = native.inspectProcess(Number(fs.readFileSync(marker, 'utf8')))",
    "  if (descendant.parent !== original.process.pid) throw Error('Original descendant changed')",
    "  clearInterval(poll)",
    "  process.send({ owner: native.inspectProcess(process.pid), original, descendant })",
    "}, 25)",
    "process.on('message', () => { void scope; void work; void deadline })",
  ].join('\n')
  async function runOwner(markerName) {
    const marker = join(directory, markerName)
    const owner = spawn(process.execPath, ['-e', ownerProgram, binding, directory, rootProgram, marker], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    })
    const exit = once(owner, 'exit')
    t.after(async () => { if (owner.exitCode === null && owner.signalCode === null) owner.kill(); await exit })
    const [proof] = await Promise.race([
      once(owner, 'message', { signal: AbortSignal.timeout(15000) }),
      exit.then(() => { throw new Error('Original Windows owner exited before observing its descendant') }),
    ])
    assert.equal(proof.owner.pid, owner.pid)
    assert.equal(proof.owner.parent, process.pid)
    assert.ok(native.sameProcess(proof.owner, native.inspectProcess(owner.pid)))
    assert.equal(proof.original.state, 'running')
    assert.equal(proof.original.exit_code, 0)
    assert.equal(proof.original.active_processes, 1)
    assert.equal(proof.original.instance_active_processes, 1)
    assert.equal(proof.original.memory_bytes, memory)
    assert.equal(proof.original.cpu_rate, 1250)
    assert.equal(proof.original.pids, 3)
    assert.equal(proof.descendant.parent, proof.original.process.pid)
    assert.ok(native.sameProcess(proof.descendant, native.inspectProcess(proof.descendant.pid)))
    assert.ok(owner.kill())
    await exit
    await until(() => !native.sameProcess(proof.descendant, native.inspectProcess(proof.descendant.pid)))
    assert.equal(native.observeWindowsExecutionWork(independent).state, 'running')
    return proof.owner
  }
  const previous = await runOwner('original-child.txt')
  const replacement = await runOwner('restarted-child.txt')
  assert.equal(replacement.owner, previous.owner)
  assert.ok(!native.sameProcess(previous, replacement))
})
