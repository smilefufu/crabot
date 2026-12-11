import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
async function run(t, scenario, args = []) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'crabot-personal-controller-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text)
  }
  const prefix = `import fs from 'node:fs';const mark=value=>fs.appendFileSync(process.env.FIXTURE_ROOT+'/events',value+'\\n');const scenario=process.env.SCENARIO;`
  write('package.json', '{"type":"module"}'); fs.mkdirSync(path.join(root, 'data'), { mode: 0o700 })
  fs.mkdirSync(path.join(root, 'scripts/lib'), { recursive: true })
  // Actual production entry and log wrapper; explicit substitutes model the Root, migration and Core boundaries.
  fs.copyFileSync(new URL('../../linux-user-service.mjs', import.meta.url), path.join(root, 'scripts/linux-user-service.mjs'))
  fs.copyFileSync(new URL('../resilient-log-stream.cjs', import.meta.url), path.join(root, 'scripts/lib/resilient-log-stream.cjs'))
  write('node_modules/rotating-file-stream/package.json', '{"type":"module","main":"index.js"}')
  write('node_modules/rotating-file-stream/index.js', 'export const createStream=()=>({write(){},end(){}})')
  write('scripts/lib/linux-user-controller.mjs', prefix + `export const bindLinuxUserController=async()=>{
    mark('root-proof');if(scenario==='proof')throw new Error('native proof unavailable');
    return {entry:{uid:1001,data_dir:process.env.FIXTURE_ROOT+'/data'},verifyRelease:async()=>{
      mark('release');if(scenario==='release')throw new Error('original release changed');return {version:'1.2.3'};
    }};
  }`)
  write('scripts/lib/linux-user-startup-log.mjs', prefix + `export const openLinuxUserStartupLog=()=>{
    mark('diagnostic');return {available:scenario!=='diagnostic',write(){},close(){mark('closed')}};
  }`)
  write('scripts/lib/desktop-management.cjs', `const fs=require('node:fs');module.exports={requireExistingDataRoot:directory=>{
    fs.appendFileSync(process.env.FIXTURE_ROOT+'/events','data\\n');if(process.env.SCENARIO==='data')throw new Error('original data missing');return directory;
  }}`)
  write('scripts/lib/cli-lock.mjs', prefix + `export const acquireStartupLock=async()=>{mark('locked');return 'lock'};
    export const releaseCliLock=lock=>{if(lock)mark('unlocked')};`)
  write('scripts/lib/instance-runtime.mjs', prefix + `export const inspectInstance=()=>({state:scenario==='running'?'running':'stopped'});`)
  write('scripts/lib/core-preparation.mjs', prefix + `export const prepareCoreEnvironment=options=>{
    mark('environment');if(options.loadInstallationEnv!==false)throw new Error('unexpected installation env');return {env:{},managed:scenario==='desktop'};
  }`)
  write('crabot-admin/dist/credentials.js', prefix + `export const readCredentials=async()=>{mark('credentials');return scenario==='credentials'?null:{configured:true}};`)
  write('scripts/lib/web-port.mjs', 'export const resolveWebPort=async()=>({port:3000})')
  write('scripts/lib/core-preflight.mjs', prefix + `export const runCorePreflight=async()=>{
    mark('preflight');return {exitCode:scenario==='preflight'?1:0,stdout:'',stderr:''};
  }`)
  write('scripts/lib/managed-startup-data.mjs', prefix + `export const prepareManagedStartupData=async()=>{
    mark('migration');if(scenario==='migration')throw new Error('migration not complete');
  }`)
  write('scripts/lib/managed-core.mjs', prefix + `export const runManagedCore=async options=>{
    fs.writeFileSync(process.env.FIXTURE_ROOT+'/launched.json',JSON.stringify({dataDir:options.dataDir,mmPort:options.mmPort,webPort:options.webPort,env:options.env}));
    mark('Core');setTimeout(()=>options.cleanup(0),10);return {mm:{stdout:{on(){}},stderr:{on(){}}}};
  }`)
  let code = 0, stderr = ''
  try {
    await execute(process.execPath, [path.join(root, 'scripts/linux-user-service.mjs'), ...args], {
      env: { PATH: process.env.PATH, FIXTURE_ROOT: root, SCENARIO: scenario }, timeout: 5000, maxBuffer: 16384,
    })
  } catch (error) { code = error.code; stderr = error.stderr ?? '' }
  return { code, stderr, root, events: fs.existsSync(path.join(root, 'events')) ? fs.readFileSync(path.join(root, 'events'), 'utf8').trim().split('\n') : [],
    launched: fs.existsSync(path.join(root, 'launched.json')) ? JSON.parse(fs.readFileSync(path.join(root, 'launched.json'), 'utf8')) : null }
}

for (const scenario of ['proof', 'data', 'diagnostic', 'release', 'running', 'credentials', 'preflight', 'migration']) {
  test('actual personal controller retains management failure without launching Core: ' + scenario, async t => {
    const result = await run(t, scenario)
    assert.equal(result.code, 64, result.stderr); assert.equal(result.launched, null)
    if (scenario === 'proof') assert.deepEqual(result.events, ['root-proof'])
    if (scenario === 'data') assert.deepEqual(result.events, ['root-proof', 'data'])
    if (result.events.includes('locked')) assert.ok(result.events.includes('unlocked'))
    assert.equal(fs.existsSync(path.join(result.root, 'data/system-control')), false)
  })
}

for (const scenario of ['cli', 'desktop']) test('actual personal controller hands the same data and offset-zero ports to its one Core: ' + scenario, async t => {
  const result = await run(t, scenario)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.launched.dataDir, path.join(result.root, 'data'))
  assert.equal(result.launched.mmPort, 19000); assert.equal(result.launched.webPort, 3000)
  assert.equal(result.launched.env.CRABOT_ORPHAN_RECOVERY_INTERACTIVE, '0')
  assert.equal(result.events[0], 'root-proof')
  assert.equal(result.events.filter(value => value === 'Core').length, 1)
  assert.ok(result.events.includes('closed')); assert.ok(result.events.includes('unlocked'))
  assert.equal(result.events.includes('credentials'), scenario === 'cli')
})

test('the fixed personal entry refuses extra arguments before querying Root or touching data', async t => {
  const result = await run(t, 'cli', ['--uid=other'])
  assert.equal(result.code, 64, result.stderr); assert.deepEqual(result.events, []); assert.equal(result.launched, null)
})
