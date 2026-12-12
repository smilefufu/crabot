import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'

function run(t, entry, mode, scenario = 'valid') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-prepare-entry-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (name, text) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
  write('scripts/' + entry + '.mjs', fs.readFileSync(new URL('../../' + entry + '.mjs', import.meta.url)))
  write('package.json', '{"type":"module"}')
  const prefix = String.raw`import fs from 'node:fs';const root=process.env.FIXTURE_ROOT;const mark=value=>fs.appendFileSync(root+'/events',value+'\n');`
  write('preload.mjs', "Object.defineProperty(process,'platform',{value:'linux'});process.getuid=()=>0;process.geteuid=()=>process.env.SCENARIO==='ordinary-uid'?1001:0;")
  write('scripts/lib/root-execution-installation.mjs', prefix + `export const verifyExecutionInstallation=async()=>{
    mark('verified');if(process.env.SCENARIO==='invalid-installation')throw Error('private-error');
    return {core_id:'a'.repeat(64),deployment_mode:process.env.MODE,programs:{node:process.env.SCENARIO==='interpreter'?'/fixed-other-node':process.execPath}}};`)
  write('scripts/lib/execution-install-diagnostics.mjs', "export const executionInstallDiagnostic=()=> 'fixed install diagnostic';export const executionBootDiagnostic=()=> 'fixed boot diagnostic';")
  write('scripts/lib/execution-platform-prepare.mjs', prefix + `mark('prepared-graph');globalThis.preparationGraphReady=true;
    export const prepareExecutionPlatformForInstallation=async(root,installed)=>mark('prepare:'+installed.deployment_mode);
    export const recoverExecutionPlatformForInstallation=async(root,installed,instances)=>{if(instances.kind!==(installed.deployment_mode==='system'?'pool':'permanent'))throw Error('wrong recovery');mark('recover:'+installed.deployment_mode)};`)
  write('crabot-core/dist/execution-installed-boot-instances.js', prefix + `if(!globalThis.preparationGraphReady)throw Error('cold graph order');mark('boot-graph');export const installedBootInstances={kind:'permanent'};`)
  write('crabot-core/dist/execution-installed-boot-pools.js', prefix + `if(!globalThis.preparationGraphReady)throw Error('cold graph order');mark('pool-graph');export const installedBootPools={kind:'pool'};`)
  const r = spawnSync(process.execPath, ['--import', path.join(root, 'preload.mjs'), path.join(root, 'scripts/' + entry + '.mjs'), ...(scenario === 'argument' ? ['unexpected'] : [])], {
    env: { PATH: process.env.PATH, FIXTURE_ROOT: root, MODE: mode, SCENARIO: scenario, CRABOT_DEPLOYMENT_MODE: mode === 'user' ? 'system' : 'user' },
    encoding: 'utf8', timeout: 5000, maxBuffer: 65536,
  })
  assert.ifError(r.error)
  return { ...r, events: fs.existsSync(path.join(root, 'events')) ? fs.readFileSync(path.join(root, 'events'), 'utf8').trim().split('\n') : [] }
}

// Actual fixed entry composition; installation integrity, Linux and Root are substitutes here.
for (const entry of ['execution-install', 'execution-boot']) {
  for (const mode of ['user', 'system']) test(entry + ' selects ' + mode + ' from the verified installation, ignoring caller mode', t => {
    const r = run(t, entry, mode); assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.events, entry === 'execution-install'
      ? ['verified', 'prepared-graph', 'prepare:' + mode]
      : ['verified', 'prepared-graph', 'boot-graph', 'pool-graph', 'recover:' + mode])
  })
  for (const scenario of ['ordinary-uid', 'argument', 'invalid-installation', 'interpreter']) test(entry + ' refuses ' + scenario + ' before loading preparation or compiled Core', t => {
    const r = run(t, entry, 'user', scenario); assert.equal(r.status, 1)
    assert.deepEqual(r.events, ['ordinary-uid', 'argument'].includes(scenario) ? [] : ['verified'])
    assert.match(r.stderr, /fixed (install|boot) diagnostic/); assert.doesNotMatch(r.stderr, /private-error/)
  })
}
