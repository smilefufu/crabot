import { test, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { runScript } from '../runner.mjs'

const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture(program) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-runner-diagnostic-')), module = path.join(root, 'module')
  fs.mkdirSync(path.join(module, 'upgrade'), { recursive: true })
  const script = path.join(module, 'upgrade/from_v0_to_v1.mjs');fs.writeFileSync(script, program)
  roots.push(root)
  return { root, script, data: path.join(root, 'data') }
}

async function observed(f) {
  const driver = path.join(f.root, 'observe.mjs'), report = path.join(f.root, 'report.json')
  fs.writeFileSync(driver, `import fs from 'node:fs';import {runScript} from ${JSON.stringify(new URL('../runner.mjs', import.meta.url).href)};
const [script,data,root,report]=process.argv.slice(2),bytes={stdout:0,stderr:0},tail={stdout:'',stderr:''};
const result=await runScript(script,data,{root,onOutput:(stream,text)=>{bytes[stream]+=Buffer.byteLength(text);tail[stream]=(tail[stream]+text).slice(-256)}});
fs.writeFileSync(report,JSON.stringify({exitCode:result.exitCode,bytes,tail,returned:{stdout:Buffer.byteLength(result.stdout),stderr:Buffer.byteLength(result.stderr)},ends:{stdout:result.stdout.slice(-256),stderr:result.stderr.slice(-256)}}));`)
  const console = await promisify(execFile)(process.execPath, [driver, f.script, f.data, f.root, report], { timeout: 10000, maxBuffer: 65536 })
  return { console, report: JSON.parse(fs.readFileSync(report, 'utf8')) }
}

test('trusted startup output observation keeps raw script output out of ordinary console streams', async () => {
  const f = fixture("process.stdout.write('private-output-marker');process.stderr.write('private-error-marker')")
  const result = await observed(f)
  assert.equal(result.report.exitCode, 0)
  assert.match(result.report.tail.stdout, /private-output-marker/)
  assert.match(result.report.tail.stderr, /private-error-marker/)
  assert.doesNotMatch(result.console.stdout + result.console.stderr, /private-(?:output|error)-marker/)
}, 15_000)

test('startup observation drains output but retains only a bounded return tail', async () => {
  const f = fixture("process.stdout.write('x'.repeat(2*1024*1024)+'out-end');process.stderr.write('y'.repeat(2*1024*1024)+'err-end')")
  const { report: result } = await observed(f)
  assert.equal(result.exitCode, 0)
  assert.equal(result.bytes.stdout, 2*1024*1024+7);assert.equal(result.bytes.stderr, 2*1024*1024+7)
  assert.ok(result.returned.stdout <= 1024*1024);assert.ok(result.returned.stderr <= 1024*1024)
  assert.match(result.ends.stdout, /out-end$/);assert.match(result.ends.stderr, /err-end$/)
}, 15_000)

test('the private startup observer receives a launch failure without replaying the script', async () => {
  const f = fixture('throw new Error("must not execute")'), output = []
  await assert.rejects(runScript(f.script, f.data, { root: f.root, env: { PATH: '' }, onOutput: (stream, text) => output.push([stream, text]) }), { code: 'ENOENT' })
  assert.ok(output.some(([stream, text]) => stream === 'stderr' && text.includes('ENOENT')))
})

test('the private return tail is bounded in bytes and keeps decoded Unicode', async () => {
  const f = fixture("process.stdout.write('界'.repeat(400000)+'out-end')"), { report } = await observed(f)
  assert.equal(report.bytes.stdout, 1200007);assert.ok(report.returned.stdout <= 1024*1024)
  assert.match(report.ends.stdout, /界out-end$/);assert.doesNotMatch(report.ends.stdout, /�/)
}, 15_000)

test('a failing migration retains drained final output and its original exit code', async () => {
  const f = fixture("process.stdout.write('x'.repeat(2*1024*1024)+'out-end');process.stderr.write('y'.repeat(2*1024*1024)+'failure-end');process.exitCode=23")
  const { report } = await observed(f)
  assert.equal(report.exitCode, 23)
  assert.equal(report.bytes.stdout, 2*1024*1024+7);assert.equal(report.bytes.stderr, 2*1024*1024+11)
  assert.match(report.ends.stdout, /out-end$/);assert.match(report.ends.stderr, /failure-end$/)
}, 15_000)

test('invalid or ambiguous diagnostic routing fails before dispatch', async () => {
  const f = fixture("import{writeFileSync}from'node:fs';writeFileSync(new URL('../must-not-dispatch',import.meta.url),'bad')")
  for (const options of [{ onOutput: 'not a callback' }, { onOutput() {}, outputFd: 1 }]) {
    await assert.rejects(runScript(f.script, f.data, { root: f.root, ...options }), /Invalid migration output/)
  }
  assert.equal(fs.existsSync(path.join(f.root, 'module/must-not-dispatch')), false)
})
