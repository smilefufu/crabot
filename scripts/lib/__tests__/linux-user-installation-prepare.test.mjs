import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

// Actual fixed composition and filesystem operations. OS/Root, publication, platform and IPC are explicit substitutes.
function run(t, scenario = 'valid') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-user-install-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (file, value) => { const full = path.join(root, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, value) }
  write('package.json', '{"type":"module"}')
  write('scripts/lib/linux-user-installation-prepare.mjs', fs.readFileSync(new URL('../linux-user-installation-prepare.mjs', import.meta.url)))
  write('scripts/lib/linux-user-preparation-owner.mjs', fs.readFileSync(new URL('../linux-user-preparation-owner.mjs', import.meta.url)))
  write('scripts/lib/root-protected-path.mjs', fs.readFileSync(new URL('../root-protected-path.mjs', import.meta.url)))
  const base = `import fs from 'node:fs';export const state=globalThis.fixture;const mark=value=>state.events.push(value);`
  write('preload.mjs', `import fs from 'node:fs';import path from 'node:path';
    const base=process.env.FIXTURE_ROOT;const map=p=>typeof p==='string'&&/^\\/(?:run|var|opt|proc)(?:\\/|$)/.test(p)?base+'/virtual'+p:p;
    const stat=fs.lstatSync.bind(fs);fs.lstatSync=(p,o)=>{const value=stat(map(p),o);return new Proxy(value,{get(target,key){if(key==='uid')return o?.bigint?0n:0;const item=target[key];return typeof item==='function'?item.bind(target):item}})};
    const real=fs.realpathSync.bind(fs);fs.realpathSync=p=>{const result=real(map(p));return result.startsWith(base+'/virtual/')?result.slice((base+'/virtual').length):result};
    for(const key of ['mkdirSync','chmodSync','readFileSync','writeFileSync','readdirSync','renameSync']){const method=fs[key].bind(fs);fs[key]=key==='renameSync'?((a,b)=>method(map(a),map(b))):((p,...args)=>method(map(p),...args))}
    Object.defineProperty(process,'platform',{value:'linux'});process.getuid=()=>0;process.geteuid=()=>process.env.SCENARIO==='ordinary'?1001:0;
    const core='a'.repeat(64);globalThis.fixture={events:[],scenario:process.env.SCENARIO,core,published:'/opt/crabot-user-sandbox/releases/'+core,record:null,writes:0,ready:!['cold','platform-failed'].includes(process.env.SCENARIO),released:0};
    for(const dir of ['/run','/var/lib','/opt','/proc/sys/kernel/random'])fs.mkdirSync(dir,{recursive:true,mode:0o755});
    if(!['cold','platform-failed','orphan-runtime','lost-original-platform','registered-only'].includes(process.env.SCENARIO))fs.mkdirSync('/var/lib/crabot-execution',{mode:0o700});
    if(process.env.SCENARIO==='lost-original-platform')fs.writeFileSync('/var/lib/crabot-execution-install.json','{"steps":[{"step":"state","status":"completed"}]}');
    if(process.env.SCENARIO==='registered-only')globalThis.fixture.ready=false;
    if(process.env.SCENARIO==='orphan-runtime')fs.mkdirSync('/run/crabot-execution-domains',{mode:0o700});
    if(process.env.SCENARIO==='startup-reappeared')fs.mkdirSync('/run/crabot-execution-startup',{mode:0o755});
    fs.writeFileSync('/proc/sys/kernel/random/boot_id','11111111-1111-4111-8111-111111111111');
    fs.mkdirSync(globalThis.fixture.published,{recursive:true});fs.writeFileSync(globalThis.fixture.published+'/execution-profile.json','{"state_limits":{}}');
    if(process.env.SCENARIO==='bad-lock')fs.writeFileSync('/run/crabot-user-sandbox-prepare.lock','keep',{mode:0o644});
    if(process.env.SCENARIO==='full'){fs.mkdirSync('/var/lib/crabot-user-sandbox',{mode:0o700});for(let i=1;i<=99;i++)fs.mkdirSync('/var/lib/crabot-user-sandbox/'+i,{mode:0o700})}
    if(['previous','different-core','different-data','different-scope','retry','settings-writer','original-core-pending','lost-original-platform','registered-only'].includes(process.env.SCENARIO))globalThis.fixture.record={version:1,installation_id:'22222222-2222-4222-8222-222222222222',machine_id:'b'.repeat(32),account:{uid:1001,gid:1002,user:'original',home:'/home/original'},data_dir:process.env.SCENARIO==='different-data'?'/home/other/data':'/home/original/data',core_id:process.env.SCENARIO==='different-core'?'c'.repeat(64):core,source_scope:process.env.SCENARIO==='different-scope'?'desktop':'user'};
    if(globalThis.fixture.record){fs.mkdirSync('/var/lib/crabot-user-sandbox/1001',{recursive:true,mode:0o700});fs.writeFileSync('/var/lib/crabot-user-sandbox/1001/installation.json',JSON.stringify(globalThis.fixture.record),{mode:0o600})}
  `)
  write('scripts/lib/process-identity.cjs', `const fs=require('node:fs');module.exports={inspectProcess:pid=>({pid,parent:1,owner:'0',started:'original',executable:process.execPath}),
    tryFileLock(file,text){globalThis.fixture.events.push('acquire');fs.writeFileSync(file,text,{mode:0o600});return{}},
    releaseFileLock(){globalThis.fixture.events.push('release');globalThis.fixture.released++},inspectPeerCredentials(){}}`)
  write('scripts/lib/cli-location.cjs', `module.exports={assertSelectedCli:()=>({scope:'user',id:globalThis.fixture.core,root:'/opt/crabot-user-sandbox'})}`)
  write('scripts/lib/system-host-execution.cjs', `module.exports={requiresManagedSystemExecution:()=>process.env.SCENARIO==='system'}`)
  write('scripts/lib/linux-user-payload.mjs', base + `export async function publishLinuxUserExecutionPayload(options){mark('publish');options.assertOwner();if(state.scenario==='publish-failed')throw Error('publication failed');
    await Promise.resolve();if(state.scenario==='retarget')state.request.uid=1003;
    if(state.scenario==='replaced-lock'){fs.renameSync('/run/crabot-user-sandbox-prepare.lock','/run/original');fs.writeFileSync('/run/crabot-user-sandbox-prepare.lock','replacement',{mode:0o600})}
    options.assertOwner();return{core_id:state.core,core_root:state.published}}`)
  write('scripts/lib/linux-user-preparation-role.mjs', base + `export async function withLinuxUserPreparationRole(input,use){mark('role');try{return await use(async()=>mark('verify'),state.scenario==='desktop'?'desktop':'user')}finally{mark('role-closed')}}`)
  write('scripts/lib/linux-user-execution-installation.mjs', base + `export async function verifyLinuxUserExecutionInstallation(){mark('verify-release');return{core_id:state.core,programs:{node:process.execPath}}}`)
  write('scripts/lib/execution-platform-prepare.mjs', base + `export async function prepareExecutionPlatformForInstallation(_root,installed){mark('platform');if(state.scenario==='platform-failed')throw Object.assign(Error('backend failed'),{code:'NOT_READY'});if(installed.deployment_mode!=='user')throw Error('wrong mode');state.ready=true}`)
  write('crabot-core/dist/linux-user-data-directory.js', base + `export function openLinuxUserDataDirectory(uid,data_dir){mark('data');return{data_dir,identity:{device:'1',inode:'2'},assertCurrent(){},close(){mark('data-closed')}}}`)
  write('crabot-core/dist/linux-user-installation-identity.js', `export const readLinuxUserInstallationIdentity=()=>({machine_id:'b'.repeat(32),account:{uid:1001,gid:1002,user:'original',home:'/home/original'}})`)
  write('crabot-core/dist/linux-user-installation.js', base + `export function openLinuxUserInstallation(uid,native,qualify){mark('installation');if(state.scenario==='settings-writer')throw Error('settings writer held');return{owner:{assertOwner(){},release(){mark('installation-released')}},store:{read:()=>structuredClone(state.record),
    register(selection){mark('register');const previous=structuredClone(state.record);const next={version:1,installation_id:state.record?.installation_id??'33333333-3333-4333-8333-333333333333',machine_id:'b'.repeat(32),account:{uid,gid:1002,user:'original',home:'/home/original'},...selection};
      if(!qualify(next,state.record))throw Error('NOT_READY');if(!state.record)state.writes++;state.record=structuredClone(next);if(!qualify(next,previous))throw Error('NOT_READY');return structuredClone(next)}}}}`)
  write('crabot-core/dist/linux-user-installation-registry.js', base + `export class LinuxUserInstallationRegistry{readInstallation(){mark('read-registration');return structuredClone(state.record)}}`)
  write('crabot-core/dist/linux-user-preparation-state.js', base + `export function assertNoLinuxUserPlatformRecords(){mark('original-state');if(state.scenario==='old-state')throw Object.assign(Error('original records retained'),{code:'NOT_READY'})};export function assertLinuxUserPreparationCoreStopped(){mark('original-core');if(state.scenario==='original-core-pending')throw Object.assign(Error('original Core unresolved'),{code:'NOT_READY'})}`)
  write('crabot-core/dist/execution-platform-state.js', base + `export class ExecutionPlatformState{constructor(_p,_profile,_assert,readonly){if(readonly!==true)throw Error('writer forbidden');mark('readonly-state')}close(){mark('state-closed')}}`)
  write('crabot-core/dist/execution-installed-profile.js', 'export const parseLinuxExecutionInstalledProfile=value=>value')
  write('crabot-core/dist/execution-platform-install.js', base + `export const executionInstallFile="/var/lib/crabot-execution-install.json";export class ExecutionPlatformInstallJournal{read(){return state.scenario==='lost-original-platform'?JSON.parse(fs.readFileSync(executionInstallFile)):null}}`)
  write('crabot-core/dist/execution-platform-upgrade.js', 'export const executionPlatformUpgradeFile="/var/lib/crabot-execution-upgrade.json";export class ExecutionPlatformUpgradeJournal{};export const activeExecutionPlatformInstall=(_a,_b,binding)=>({read:()=>({binding})})')
  write('crabot-core/dist/execution-platform-boot.js', 'export const executionBootRecoveryFile="/var/lib/crabot-execution-boot.json";export class ExecutionPlatformBootJournal{};export const assertExecutionBootPrepared=()=>{throw Error("unexpected boot recovery")}')
  write('crabot-core/dist/execution-startup-client.js', base + `import{createHash}from'node:crypto';export async function connectExecutionStartup(directory){mark('connect');
    if(!state.ready||state.scenario==='startup-reappeared'||state.scenario==='startup-record-missing')
      throw Object.assign(Error('not published'),{code:'ENOENT',path:state.scenario==='startup-record-missing'?directory+'/service.json':directory});
    return{close:()=>mark('client-closed'),
    async call(request){mark('prepare:'+request.uid);if(state.scenario==='prepare-failed')throw Object.assign(Error('unknown preparation'),{code:'OUTCOME_UNKNOWN'});return{uid:request.uid,prepared:true,instance_id:createHash('sha256').update(request.uid+'\\0/home/original/data').digest('hex')}}}}`)
  write('run.mjs', `import{prepareLinuxUserInstallation as prepare}from'./scripts/lib/linux-user-installation-prepare.mjs';const state=globalThis.fixture;state.request={uid:1001,data_dir:'/home/original/data'};
    const source={root:'/fixed/source',core_id:state.core,programs:{node:process.execPath}};try{const result=await prepare(source,state.request);if(state.scenario==='retry')await prepare(source,state.request);console.log(JSON.stringify({...state,result}))}
    catch(error){console.log(JSON.stringify({...state,error:{code:error.code,message:error.message,stage:error.user_prepare_stage}}))}`)
  const result = spawnSync(process.execPath, ['--import', path.join(root, 'preload.mjs'), path.join(root, 'run.mjs')], {
    encoding: 'utf8', timeout: 10000, maxBuffer: 65536, env: { PATH: process.env.PATH, FIXTURE_ROOT: root, SCENARIO: scenario },
  })
  assert.ifError(result.error); assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

for (const mode of ['valid', 'desktop', 'cold']) test('combines trusted ' + mode + ' preparation in the original order', t => {
  const r = run(t, mode); assert.equal(r.error, undefined)
  assert.equal(r.result.prepared, true); assert.equal(r.result.uid, 1001)
  assert.equal(r.record.source_scope, mode === 'desktop' ? 'desktop' : 'user')
  assert(r.events.indexOf('role') < r.events.indexOf('publish'))
  if(mode!=='cold')assert(r.events.indexOf('original-state') < r.events.indexOf('register'))
  else assert(r.events.indexOf('register') < r.events.indexOf('platform'))
  assert(r.events.indexOf('register') < r.events.indexOf('prepare:1001'))
  assert.equal(r.writes, 1); assert.equal(r.released, 1)
  assert.equal(r.events.at(-1), 'release')
  assert.equal(r.events.includes('platform'), mode === 'cold')
})

test('exact retry preserves original installation and settings identity', t => {
  const r = run(t, 'retry'); assert.equal(r.error, undefined); assert.equal(r.writes, 0)
  assert.equal(r.record.installation_id, '22222222-2222-4222-8222-222222222222'); assert.equal(r.released, 2)
  assert.equal(r.events.includes('original-state'), false)
})

test('a preparation retry refuses an unresolved Root birth even if the ordinary lifecycle file is absent', t => {
  const r = run(t, 'original-core-pending')
  assert.equal(r.error.code, 'NOT_READY')
  assert.equal(r.error.stage, 'verify_original_core')
  assert.equal(r.writes, 0)
  assert.deepEqual(r.events.filter(event => event === 'register' || event === 'platform' || event.startsWith('prepare:')), [])
  assert.equal(r.released, 1)
})

test('an original registration with a completed state step cannot lose its ledger and proceed', t => {
  const r = run(t, 'lost-original-platform')
  assert.equal(r.error?.stage, 'verify_original_state')
  assert.equal(r.writes, 0)
  assert.deepEqual(r.events.filter(event => ['connect', 'platform', 'prepare:1001'].includes(event)), [])
})

test('an interrupted first registration can still prepare its platform for the first time', t => {
  const r = run(t, 'registered-only')
  assert.equal(r.error, undefined)
  assert.equal(r.writes, 0)
  assert.equal(r.result.prepared, true)
  assert.ok(r.events.includes('platform'))
})

for (const scenario of ['startup-reappeared', 'startup-record-missing']) test(scenario + ' cannot become a fresh platform', t => {
  const r = run(t, scenario)
  assert.equal(r.error.code, 'ENOENT')
  assert.equal(r.error.stage, 'prepare_platform')
  assert.ok(!r.events.includes('platform'))
  assert.ok(!r.events.some(value => value.startsWith('prepare:')))
})

for (const scenario of ['system', 'ordinary', 'bad-lock', 'full', 'different-core', 'different-data', 'different-scope', 'old-state', 'publish-failed', 'replaced-lock', 'orphan-runtime']) test(scenario + ' refuses without new registration or dispatch', t => {
  const r = run(t, scenario); assert(r.error)
  assert.equal(r.writes, 0); assert.equal(r.events.some(value => value.startsWith('prepare:')), false)
  if (scenario === 'different-data') {
    assert.equal(r.error.stage, 'verify_data')
    assert.equal(r.error.code, 'NOT_READY')
    assert.equal(r.events.includes('role'), false, 'the ordinary role would create cli.lock in the unrelated directory')
    assert.ok(r.events.includes('data-closed'))
  }
  if (r.events.includes('acquire')) assert.equal(r.released, 1)
})

test('failed instance preparation retains the already published original registration', t => {
  const r = run(t, 'prepare-failed'); assert.equal(r.error.code, 'OUTCOME_UNKNOWN'); assert.equal(r.error.stage, 'prepare_instance')
  assert.equal(r.writes, 1); assert.equal(r.record.installation_id, '33333333-3333-4333-8333-333333333333'); assert.equal(r.released, 1)
})

test('caller object mutation during publication cannot redirect the target UID', t => {
  const r = run(t, 'retarget'); assert.equal(r.error, undefined); assert.equal(r.request.uid, 1003)
  assert.equal(r.result.uid, 1001); assert.equal(r.events.includes('prepare:1003'), false)
})

test('first backend failure still retains the independent personal identity', t => {
  const r = run(t, 'platform-failed'); assert.equal(r.error.code, 'NOT_READY'); assert.equal(r.error.stage, 'prepare_platform')
  assert.equal(r.writes, 1); assert.equal(r.record.installation_id, '33333333-3333-4333-8333-333333333333')
  assert.equal(r.events.some(value => value.startsWith('prepare:')), false); assert.equal(r.released, 1)
})

test('exact retry does not compete with a live independent settings writer', t => {
  const r = run(t, 'settings-writer'); assert.equal(r.error, undefined)
  assert.equal(r.events.includes('installation'), false); assert.equal(r.writes, 0); assert.equal(r.result.prepared, true)
})
