import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'

async function run(t, scenario, personalBase = false, guest = 'absent') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'crabot-execution-mode-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text) }
  const prefix = `import fs from 'node:fs';const root=process.env.FIXTURE_ROOT;const mark=value=>fs.appendFileSync(root+'/events',value+'\\n');`
  write('package.json', '{"type":"module"}')
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.copyFileSync(new URL('../../execution-service.mjs', import.meta.url), path.join(root, 'scripts/execution-service.mjs'))
  // Test only the actual Root entry's composition and shutdown. Installation, OS identity and backend graph are explicit substitutes.
  write('preload.mjs', `import fs from 'node:fs';Object.defineProperty(process,'platform',{value:'linux'});process.getuid=()=>0;process.geteuid=()=>0;
    const exists=fs.existsSync;fs.existsSync=p=>p==='/run/crabot-mac-guest/init'?process.env.GUEST!=='absent':exists(p);
    const read=fs.readFileSync;fs.readFileSync=(p,...args)=>p==='/proc/sys/kernel/random/boot_id'?'b0000000-0000-4000-8000-000000000001':read(p,...args);`)
  write('runtime/bin/python3.12', 'fixture-runtime-not-executed'); write('execution-profile.json', '{}')
  write('scripts/lib/root-execution-installation.mjs', prefix + `let n=0;
    const installed=()=>({core_id:'a'.repeat(64),programs:{node:process.execPath,controller:root+'/fixed-controller',core:root+'/fixed-core',helper:root+'/fixed-helper'}});
    export const verifyExecutionInstallation=async()=>{mark('full-qualification');
      if(['backend-broken','damaged-backend'].includes(process.env.SCENARIO))throw Error('backend material absent');
      n++;return {...installed(),deployment_mode:process.env.SCENARIO==='system'||process.env.SCENARIO==='changed'&&n>1?'system':'user'};
    };
    export const verifyLinuxUserExecutionBaseInstallation=async()=>{mark('base-qualification');
      if(process.env.SCENARIO==='base-broken'||process.env.SCENARIO==='system')throw Error('base or mode unqualified');
      return installed();
    }`)
  write('scripts/lib/product-runtime.cjs', `module.exports={loadProductRuntime:()=>({executables:{python:process.env.FIXTURE_ROOT+'/runtime/bin/python3.12'},pythonHome:process.env.FIXTURE_ROOT+'/runtime'})}`)
  write('scripts/lib/execution-install-diagnostics.mjs', 'export const executionInstallRetry=()=>"fixed repair"')
  write('scripts/lib/execution-systemd-boot.mjs', 'export const activeExecutionBootInvocation=async()=>null;export const executionManagerState=async()=>"running"')
  write('scripts/lib/process-identity.cjs', 'module.exports={marker:"native-boundary-fixture"}')
  write('scripts/lib/system-registry.mjs', prefix + `export class SystemRegistry{constructor(){mark('system-registry')}read(){return [{uid:1001}]}verifyAccount(){mark('system-account')}}
    export const resolveLinuxAccount=()=>({uid:63001,gid:63001});`)
  write('scripts/lib/system-execution-control.mjs', prefix + 'export const assertExecutionStartupAvailable=()=>mark("system-availability")')
  write('crabot-core/dist/linux-user-installation-registry.js', prefix + `export class LinuxUserInstallationRegistry{
    constructor(id){mark('personal-registry:'+id);if(process.env.SCENARIO==='bad')throw new Error('private registration content')}
    read(){return [{uid:1001}]}verifyAccount(){mark('personal-account')}
  }`)
  write('crabot-core/dist/linux-user-installation.js', prefix + `export function captureLinuxUserCorePolicy(uid,native,registry){
    if(native.marker!=='native-boundary-fixture'||registry.read()[0].uid!==uid)throw Error('wrong personal owner')
    mark('capture-policy:'+uid)
  }
  export function readLinuxUserCoreSetting(uid,running,native,registry){
    if(native.marker!=='native-boundary-fixture'||registry.read()[0].uid!==uid||running.policy!=='enabled')throw Error('wrong personal setting')
    mark('read-setting:'+uid)
  }
  export async function saveLinuxUserCoreSetting(uid,running,change,check,current,native,registry){
    if(native.marker!=='native-boundary-fixture'||registry.read()[0].uid!==uid||running.policy!=='disabled'||change.desired_policy!=='enabled')throw Error('wrong personal writer')
    await check.verify();current();mark('save-setting:'+uid)
  }`)
  write('crabot-core/dist/execution-platform-install.js', `export const executionInstallFile='fixed';export class ExecutionPlatformInstallJournal{
    read(){return {phase:process.env.SCENARIO==='prefix-only'?'preparing':'prepared',binding:{boot_id:'b0000000-0000-4000-8000-000000000001'}}}
  }`)
  write('crabot-core/dist/linux-user-execution-base-anchor.js', prefix + `export const linuxUserBaseFile='private-base';
    export const readLinuxUserBaseAnchor=(_file,original)=>{mark('original-base-receipt');original();
      if(process.env.SCENARIO==='wrong-original')throw Error('fixture changed original');
      return ['prefix-only','qualified-base','damaged-backend','changed'].includes(process.env.SCENARIO)?{pid:42}:null};
  `)
  write('crabot-core/dist/execution-platform-upgrade.js', 'export const executionPlatformUpgradeFile="fixed";export class ExecutionPlatformUpgradeJournal{read(){return null}};export const activeExecutionPlatformInstall=first=>{if(process.env.SCENARIO==="unprepared")throw Error("not prepared");return first}')
  write('crabot-core/dist/execution-platform-boot.js', 'export const executionBootRecoveryFile="fixed";export class ExecutionPlatformBootJournal{};export const assertExecutionBootPrepared=()=>{throw new Error("unexpected boot")};')
  write('crabot-core/dist/execution-service-listener.js', prefix + `export const listenExecutionServices=async(native,factory)=>{
    await factory('c0000000-0000-4000-8000-000000000001',()=>{});
    return {suspendAdmission(){mark('suspended')},async close(){mark('closed')}};
  }`)
  write('crabot-core/dist/macos-user-guest-ingress.js', prefix + `export function isInstalledMacPrivateGuest(selected) {
    mark('guest-check');
    if(selected!==root||process.env.GUEST==='invalid')throw Error('guest mismatch');
    return process.env.GUEST==='original';
  }`)
  write('crabot-core/dist/execution-installed-runtime.js', prefix + `export const createInstalledMacGuestExecutionServices=async input=>{
    mark('guest-graph:'+input.deployment_mode);
    if(input.personalBase)mark('guest-anchor:'+input.personalBase.anchor.pid)
    mark('guest-recheck:'+await (input.personalBase?.qualify ?? input.qualifyInstallation)());
  };
  export const createInstalledLinuxExecutionServices=async input=>{
    const account=input.registry.read()[0];await input.assertAvailable({owner:'0'},account.uid,'start_core');
    input.captureUserPolicy?.(account.uid);
    input.readUserSetting?.(account.uid,{policy:'enabled'});
    await input.saveUserSetting?.(account.uid,{policy:'disabled'},{desired_policy:'enabled'},{verify:async()=>mark('verify-human')},()=>mark('current-owner'));
    if(input.personalBase){
      mark('personal-anchor:'+input.personalBase.anchor.pid);mark('backend-available:'+input.personalBase.backendQualified);
      mark('management-core:'+await input.personalBase.qualify());
    }else{
      const qualified=await input.qualifyInstallation();mark('graph:'+input.deployment_mode+':'+qualified);
    }
    return {};
  }`)
  let stdout = '', stderr = '', signalled = false
  const child = spawn(process.execPath, ['--import', path.join(root, 'preload.mjs'), path.join(root, 'scripts/execution-service.mjs'), ...(personalBase ? ['user-base'] : [])], {
    env: { PATH: process.env.PATH, FIXTURE_ROOT: root, SCENARIO: scenario, GUEST: guest }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Root entry fixture did not finish')) }, 5000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.stdout.on('data', bytes => {
      stdout += bytes
      if (stdout.includes('已发布受保护') && !signalled) { signalled = true; child.kill('SIGTERM') }
    })
    child.stderr.on('data', bytes => { stderr += bytes })
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }) })
  })
  const events = fs.existsSync(path.join(root, 'events')) ? fs.readFileSync(path.join(root, 'events'), 'utf8').trim().split('\n') : []
  return { ...result, stdout, stderr, events }
}

test('actual Root entry uses personal inventory and forwards personal mode without employee maintenance authorization', async t => {
  const r = await run(t, 'user'); assert.equal(r.code, 0, r.stderr)
  assert.ok(r.events.includes('personal-registry:' + 'a'.repeat(64))); assert.ok(r.events.includes('personal-account'))
  assert.ok(r.events.includes('capture-policy:1001'))
  assert.ok(r.events.includes('read-setting:1001'))
  assert.ok(r.events.includes('save-setting:1001'))
  assert.ok(r.events.includes('verify-human') && r.events.includes('current-owner'))
  assert.ok(r.events.includes('graph:user:true')); assert.ok(r.events.includes('suspended')); assert.ok(r.events.includes('closed'))
  assert.ok(!r.events.includes('system-registry')); assert.ok(!r.events.includes('system-availability'))
})
test('actual Root system entry keeps the original registry and maintenance adapter', async t => {
  const r = await run(t, 'system'); assert.equal(r.code, 0, r.stderr)
  assert.ok(r.events.includes('system-registry')); assert.ok(r.events.includes('system-availability')); assert.ok(r.events.includes('graph:system:true'))
  assert.ok(!r.events.includes('personal-account'))
  assert.ok(!r.events.includes('capture-policy:1001'))
  assert.ok(!r.events.includes('read-setting:1001'))
  assert.ok(!r.events.includes('save-setting:1001'))
})
test('a failed personal registration source never constructs the control graph or exposes its original error content', async t => {
  const r = await run(t, 'bad'); assert.equal(r.code, 1)
  assert.match(r.stderr, /verify_user_registration/); assert.doesNotMatch(r.stderr, /private registration content/)
  assert.ok(!r.events.some(value => value.startsWith('graph:'))); assert.ok(!r.events.includes('system-registry'))
})
test('Root qualification rejects a changed metadata deployment mode within the same service generation', async t => {
  const r = await run(t, 'changed'); assert.equal(r.code, 0, r.stderr)
  assert.ok(r.events.includes('graph:user:false')); assert.ok(r.events.includes('closed'))
})

test('fixed personal base prelude preserves full qualification of the existing backend graph', async t => {
  const r = await run(t, 'user', true); assert.equal(r.code, 0, r.stderr)
  assert.equal(r.events.filter(value => value === 'base-qualification').length, 1)
  assert.equal(r.events.filter(value => value === 'full-qualification').length, 2)
  assert.ok(r.events.includes('personal-account'))
  assert.ok(r.events.includes('graph:user:true')); assert.ok(!r.events.includes('system-registry'))
})

test('personal base alone never qualifies the existing backend graph after backend damage', async t => {
  const r = await run(t, 'backend-broken', true); assert.equal(r.code, 1)
  assert.ok(r.events.includes('base-qualification')); assert.ok(r.events.includes('full-qualification'))
  assert.match(r.stderr, /verify_backend_material/)
  assert.ok(!r.events.some(value => value.startsWith('graph:')))
})

test('original full entry still refuses backend material failure before loading the graph', async t => {
  const r = await run(t, 'backend-broken'); assert.equal(r.code, 1)
  assert.match(r.stderr, /verify_installation/); assert.ok(r.events.includes('full-qualification'))
  assert.ok(!r.events.includes('base-qualification')); assert.ok(!r.events.some(value => value.startsWith('graph:')))
})

for (const scenario of ['base-broken', 'system']) {
test('personal base rejects ' + scenario + ' before importing the service graph', async t => {
  const r = await run(t, scenario, true); assert.equal(r.code, 1)
  assert.ok(r.events.includes('base-qualification')); assert.match(r.stderr, /verify_installation/)
  assert.ok(!r.events.some(value => value.startsWith('personal-registry:') || value.startsWith('graph:')))
})
}

test('personal base qualification does not bypass the original platform preparation gate', async t => {
  const r = await run(t, 'unprepared', true); assert.equal(r.code, 1)
  assert.match(r.stderr, /verify_first_install/); assert.ok(r.events.includes('base-qualification'))
  assert.ok(!r.events.some(value => value.startsWith('graph:')))
})

for (const [scenario, permitted] of [['prefix-only', false], ['damaged-backend', false], ['qualified-base', true]]) {
  test('personal management verifies its own base when ' + scenario, async t => {
    const r = await run(t, scenario, true); assert.equal(r.code, 0, r.stderr)
    assert.ok(r.events.includes('personal-anchor:42'))
    assert.ok(r.events.includes('management-core:true'))
    assert.ok(r.events.includes('backend-available:' + permitted))
    assert.equal(r.events.includes('full-qualification'), scenario !== 'prefix-only')
    assert.ok(r.events.includes('closed'))
  })
}
test('mismatched original base receipt cannot fall back to the full backend', async t => {
  const r = await run(t, 'wrong-original', true); assert.equal(r.code, 1)
  assert.match(r.stderr, /verify_user_base/)
  assert.ok(!r.events.includes('full-qualification'));assert.ok(!r.events.includes('closed'))
})

test('the original Mac guest requires a complete backend at entry and on recheck under the personal unit', async t => {
  const r = await run(t, 'qualified-base', true, 'original')
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.events.includes('guest-graph:user'))
  assert.ok(r.events.includes('guest-anchor:42'))
  assert.ok(r.events.includes('guest-recheck:true'))
  assert.equal(r.events.filter(e => e === 'full-qualification').length, 2)
  assert.ok(r.events.indexOf('full-qualification') < r.events.indexOf('guest-graph:user'))
  assert.ok(!r.events.some(e => e.startsWith('management-core:')))
})

for (const [scenario, personal, guest] of [
  ['prefix-only', true, 'original'], ['damaged-backend', true, 'original'],
  ['wrong-original', true, 'original'], ['qualified-base', true, 'invalid'], ['user', false, 'original'],
]) {
  test('no guest or substitute management graph on ' + [scenario, personal, guest].join('/'), async t => {
    const r = await run(t, scenario, personal, guest)
    assert.equal(r.code, 1)
    assert.ok(!r.events.some(e => /^(guest-graph|graph|management-core):/.test(e)))
    if (guest === 'invalid' || !personal) {
      assert.match(r.stderr, /verify_private_guest.*保留原私有盘/)
      assert.doesNotMatch(r.stderr, /guest mismatch|verify_user_registration/)
    }
  })
}

test('the original private guest rechecks the complete backend after a release mode change', async t => {
  const r = await run(t, 'changed', true, 'original')
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.events.includes('guest-graph:user') && r.events.includes('guest-recheck:false'))
  assert.ok(!r.events.includes('system-registry'))
})

test('a Linux marker alone does not switch roles or disable ordinary personal repair', async t => {
  const r = await run(t, 'damaged-backend', true, 'marker')
  assert.equal(r.code, 0, r.stderr)
  assert.ok(r.events.includes('guest-check'))
  assert.ok(r.events.includes('management-core:true') && r.events.includes('backend-available:false'))
  assert.ok(!r.events.includes('guest-graph:user'))
  const system = await run(t, 'system', false, 'original')
  assert.equal(system.code, 0, system.stderr)
  assert.ok(system.events.includes('graph:system:true') && !system.events.includes('guest-check'))
})
