import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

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
  const {directory,prepare,reserve}=await environment(t,1)
  const marker=join(directory,'must-not-run.txt')
  const first=prepare(process.execPath,['-e','setTimeout(()=>{},18000)'])
  native.resumeWindowsExecutionWork(first)
  const denied = reserve()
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
