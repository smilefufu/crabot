import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const selected = process.env.CRABOT_JOB_TEST_CORE_ROOT
const library = selected ? pathToFileURL(join(selected, 'scripts/lib/process-identity.cjs')).href : '../process-identity.cjs'
const native = process.platform === 'win32' ? (await import(library)).default : undefined
const windows = {skip: !native}
const memory = 512 * 1024**2
async function until(read) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) { const result = await read(); if (result) return result; await delay(25) }
  throw new Error('Timed out observing original Windows workload')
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
  const compare=prepare(join(process.env.SystemRoot,'System32','fc.exe'),['/b',reference,marker],[reference,marker])
  native.resumeWindowsExecutionWork(compare)
  await until(()=>native.observeWindowsExecutionWork(compare).state==='stopped')
  assert.equal(native.observeWindowsExecutionWork(compare).exit_code,0)
})

test('protected Windows work keeps a detached descendant and cancels only the original workload',windows,async t=>{
  const {directory,scope,prepare}=await environment(t)
  const witness=join(directory,'child.json')
  const script="const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},18000)'],{detached:true,windowsHide:true,stdio:'ignore'});c.unref();require('node:fs').writeFileSync(process.argv[1],JSON.stringify({pid:c.pid,parent:process.pid}))"
  const original=prepare(process.execPath,['-e',script,witness])
  const sibling=prepare(process.execPath,['-e','setTimeout(()=>{},18000)'])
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
  assert.equal(other.instance_active_processes,1)
})

test('protected Windows process limit covers sibling jobs and is reusable only after the first tree exits',windows,async t=>{
  const {directory,prepare,reserve}=await environment(t,2)
  const marker=join(directory,'must-not-run.txt')
  const denied = reserve()
  const root = "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},18000)'],{stdio:'ignore',windowsHide:true})"
  const first=prepare(process.execPath,['-e',root])
  native.resumeWindowsExecutionWork(first)
  await until(() => native.observeWindowsExecutionWork(first).active_processes === 2)
  assert.equal(native.observeWindowsExecutionWork(first).instance_active_processes, 2)
  assert.throws(() => reserve(), { code: 'CAPACITY_WAIT' })
  assert.throws(() => native.prepareWindowsExecutionWork(denied, process.execPath,
    ['-e', "require('node:fs').writeFileSync(process.argv[1],'unadmitted')", marker], directory, []))
  assert.throws(() => native.resumeWindowsExecutionWork(denied))
  native.terminateWindowsExecutionWork(denied)
  await until(() => native.observeWindowsExecutionWork(denied).state === 'stopped')
  assert.equal(native.observeWindowsExecutionWork(denied).active_processes, 0)
  assert.equal(native.observeWindowsExecutionWork(first).state, 'running')
  await assert.rejects(readFile(marker),{code:'ENOENT'})
  native.terminateWindowsExecutionWork(first)
  await until(()=>native.observeWindowsExecutionWork(first).state==='stopped')
  const second=prepare(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],'new work')",marker])
  native.resumeWindowsExecutionWork(second)
  await until(()=>native.observeWindowsExecutionWork(second).state==='stopped')
  assert.equal(await readFile(marker,'utf8'),'new work')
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
