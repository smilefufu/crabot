import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
async function controller(t, scenario) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'crabot-controller-exit-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (name, source) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), source)
  }
  write('package.json', '{"type":"module"}')
  fs.mkdirSync(path.join(root, 'data'), { mode: 0o700 })
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  // Run the unmodified actual controller entry; dependencies model the early-stage boundaries.
  fs.copyFileSync(new URL('../../system-service.mjs', import.meta.url), path.join(root, 'scripts/system-service.mjs'))
  fs.mkdirSync(path.join(root, 'scripts/lib'), { recursive: true })
  fs.copyFileSync(new URL('../resilient-log-stream.cjs', import.meta.url), path.join(root, 'scripts/lib/resilient-log-stream.cjs'))
  write('node_modules/rotating-file-stream/package.json', '{"type":"module","main":"index.js"}')
  write('node_modules/rotating-file-stream/index.js', 'export const createStream=()=>({write(){},end(){}})')
  write('scripts/lib/system-context.mjs', `
    export const ownSystemEntry=()=>({uid:1001,data_dir:process.env.FIXTURE_ROOT+'/data',port_offset:100});
    export const applySystemUserBinding=entry=>entry;
    export const assertSystemServiceStartAllowed=async()=>{if(process.env.SCENARIO==='maintenance')throw new Error('busy')};
  `)
  write('scripts/lib/core-preparation.mjs', 'export const prepareCoreEnvironment=()=>({env:{}})')
  write('scripts/lib/cli-lock.mjs', 'export const acquireStartupLock=async()=>"lock";export const releaseCliLock=()=>{}')
  write('scripts/lib/core-preflight.mjs', 'export const runCorePreflight=async()=>({exitCode:0,stdout:"",stderr:""})')
  write('scripts/lib/instance-runtime.mjs', 'export const inspectInstance=()=>({state:"stopped"})')
  write('scripts/lib/managed-core.mjs', `export const runManagedCore=async({cleanup})=>{cleanup(Number(process.env.SCENARIO.slice(5)));return {mm:{stdout:{pipe(){}},stderr:{pipe(){}}}}}`)
  write('scripts/lib/desktop-management.cjs', `module.exports={requirePrivateDataRoot:directory=>{
    const scenario=process.env.SCENARIO;
    const code=scenario==='missing'||scenario==='unverified'?'CRABOT_DATA_MISSING':scenario==='private'?'CRABOT_DATA_NOT_PRIVATE':scenario==='other'?'EACCES':null;
    if(code)throw Object.assign(new Error('synthetic directory failure'),{code});return directory;
  }}`)
  write('scripts/lib/system-startup-data.mjs', `export const prepareSystemStartupData=async()=>{
    if(process.env.SCENARIO==='migration')throw Object.assign(new Error('synthetic later failure'),{code:'CRABOT_DATA_MISSING'});
  }`)
  write('scripts/lib/system-execution-control.mjs', `
    export const assertManagedSystemController=async()=>{
      if(process.env.SCENARIO==='proof')throw Object.assign(new Error('unverified proof'),{code:'CRABOT_DATA_MISSING'});
      return process.env.SCENARIO==='unverified'?null:{verified:true};
    };
    export const createManagedSystemStartupReleaseCheck=()=>async()=>{};
  `)
  write('scripts/lib/system-user-diagnostics.mjs', `import fs from 'node:fs';export const openSystemUserStartupLog=()=>{
    fs.writeFileSync(process.env.FIXTURE_ROOT+'/startup-opened','opened');return {available:true,write(){},close(){}};
  }`)
  write('crabot-admin/dist/credentials.js', 'export const readCredentials=async()=>({configured:true})')
  let code = 0, stderr = ''
  try {
    await execute(process.execPath, [path.join(root, 'scripts/system-service.mjs')], {
      env: { PATH: process.env.PATH, FIXTURE_ROOT: root, SCENARIO: scenario }, timeout: 5000, maxBuffer: 16384,
    })
  } catch (error) { code = error.code; stderr = error.stderr ?? '' }
  return { code, stderr, logOpened: fs.existsSync(path.join(root, 'startup-opened')) }
}

for (const [scenario, code] of [['missing', 90], ['private', 91], ['unverified', 64], ['proof', 64],
  ['maintenance', 64], ['other', 64]]) test('controller maps only its proved early data check: ' + scenario, async t => {
  const result = await controller(t, scenario)
  assert.equal(result.code, code, result.stderr)
  assert.equal(result.logOpened, false)
})

test('a later migration error with the same data code retains the original 64 path', async t => {
  const result = await controller(t, 'migration')
  assert.equal(result.code, 64);assert.equal(result.logOpened, true)
})

for (const code of [0, 1, 42]) test('normal Launcher exit remains ' + code, async t => {
  const result = await controller(t, 'exit-' + code)
  assert.equal(result.code, code);assert.equal(result.logOpened, true)
})
