import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'

function run(t, mode, scenario = 'initial', entry = 'prepare') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-platform-mode-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (name, text) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
  const copy = name => write('scripts/lib/' + name, fs.readFileSync(new URL('../' + name, import.meta.url)))
  copy('execution-platform-prepare.mjs'); copy('system-execution-prepare.mjs')
  write('package.json', '{"type":"module"}')
  const prefix = String.raw`import fs from 'node:fs';const root=process.env.FIXTURE_ROOT,mode=process.env.MODE,scenario=process.env.SCENARIO;
    const mark=value=>fs.appendFileSync(root+'/events',value+'\n');const stop=()=>{throw Object.assign(new Error('fixture boundary'),{code:'FIXTURE_STOP'})};`
  write('preload.mjs', `import fs from 'node:fs';import os from 'node:os';import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
    Object.defineProperty(process,'platform',{value:'linux'});process.getuid=()=>0;process.geteuid=()=>0;
    const root=process.env.FIXTURE_ROOT,original={...fs},virtual=new Map(),fdPaths=new Map();
    const texts={'/proc/sys/kernel/random/boot_id':'b0000000-0000-4000-8000-000000000001',
      '/sys/fs/cgroup/memory.max':'max','/sys/fs/cgroup/cpu.max':'max 100000','/sys/fs/cgroup/cpuset.cpus.effective':'0-3',
      '/sys/fs/cgroup/pids.max':'max','/proc/sys/kernel/pid_max':'4194304','/proc/sys/kernel/threads-max':'4194304',
      '/sys/kernel/security/apparmor/profiles':'crabot-sandbox-v1 (enforce)','/var/lib/crabot-execution/object-capacity.json':'{}'};
    const scenario=process.env.SCENARIO;
    if(scenario.startsWith('host-capacity-')){
      os.totalmem=()=>16*2**30;
      texts['/sys/fs/cgroup/memory.max']={'host-capacity-short':String(10.5*2**30),'host-capacity-empty':'','host-capacity-unknown':'unreadable','host-capacity-zero':'0'}[scenario]??String(12*2**30);
      texts['/sys/fs/cgroup/cpu.max']=scenario==='host-capacity-short'?'350000 100000':'400000 100000';
      texts['/sys/fs/cgroup/pids.max']=scenario==='host-capacity-short'?'1800':'2304';
    }
    for(const [file,text] of Object.entries(texts)){const target=root+'/host-'+virtual.size;original.writeFileSync(target,text,{mode:0o600});virtual.set(file,target)}
    const real=file=>virtual.get(String(file))??file;
    fs.realpathSync=file=>String(file).startsWith(root)?original.realpathSync(file):file;
    fs.existsSync=file=>virtual.has(String(file))||file==='/run/systemd/system'||original.existsSync(file);
    const stat=file=>{
      const info=original.lstatSync(String(file).startsWith(root)||virtual.has(String(file))?real(file):root);
      return new Proxy(info,{get(target,key){if(key==='uid')return 0;if(key==='mode')return file==='/run/crabot-execution-control'?0o40755:String(file).startsWith('/usr/')?0o100755:target.mode&~0o022;
        if(key==='nlink'&&String(file).startsWith('/usr/'))return 1;
        if(key==='isFile'&&String(file).startsWith('/usr/'))return ()=>true;return typeof target[key]==='function'?target[key].bind(target):target[key]}})
    };
    fs.lstatSync=stat;fs.statSync=stat;fs.statfsSync=file=>file==='/sys/fs/cgroup'?{type:0x63677270n}:original.statfsSync(file);
    fs.openSync=(file,flags,...args)=>{if(typeof flags==='number'&&(flags&(fs.constants.O_WRONLY|fs.constants.O_RDWR|fs.constants.O_CREAT)))throw Error('unexpected write');
      const fd=original.openSync(real(file),flags,...args);fdPaths.set(fd,file);return fd};
    fs.fstatSync=fd=>fdPaths.has(fd)?stat(fdPaths.get(fd)):original.fstatSync(fd);
    fs.readFileSync=(file,...args)=>original.readFileSync(real(file),...args);
    fs.mkdirSync=()=>{throw Error('unexpected mkdir')};
    cp.execFile=(file,args,options,callback)=>{
      if(file===root+'/python/bin/python3.12'&&JSON.stringify(args)==='["-ISB","-c","fixed-bind-probe"]'&&options.timeout===5000){
        original.appendFileSync(root+'/events','mount-probe\\n')
        return callback(scenario==='mount-unsupported'?new Error('private-probe-error'):null,'')
      }
      callback(Object.assign(new Error('fixture command boundary'),{code:'FIXTURE_STOP'}))
    };syncBuiltinESMExports();`)
  write('crabot-core/dist/execution-linux-workspace-bind.js', "export const systemWorkspaceBindProbe='fixed-bind-probe'")
  const capacityFixture = scenario.startsWith('host-capacity-')
  const platform = capacityFixture ? { memory_bytes: 10 * 2 ** 30, nano_cpus: 3e9, pids: 1792 } : { memory_bytes: 1, nano_cpus: 1, pids: 1 }
  const host_reserve = capacityFixture ? { memory_bytes: 2 * 2 ** 30, nano_cpus: 1e9, pids: 512 } : { memory_bytes: 1, nano_cpus: 1, pids: 1 }
  write('execution-profile.json', JSON.stringify({ arch: 'arm64', platform, infrastructure: {}, helpers: {}, work_slots_per_instance: 1, helper_concurrency: 1,
    capacity:{memory_bytes:3,pids:3},core_budget:{memory_bytes:1,pids:1},work_baseline:{memory_bytes:1,pids:1},
    workload:{work:{memory_bytes:1,pids:1},auxiliary:{memory_bytes:1,pids:1}} }))
  write('.execution-images/manifest.json', JSON.stringify({ arch: 'arm64', images: { work: { bytes: 1 } }, host_reserve }))
  write('.execution-images/work.tar', 'x'); write('.execution-runtime/server/opensandbox_server/services/docker/security/apparmor.profile', 'fixture')
  write('python/bin/python3.12', 'fixture-not-executed')
  write('scripts/lib/product-runtime.cjs', 'module.exports={loadProductRuntime:()=>({pythonHome:process.env.FIXTURE_ROOT+"/python"})}')
  write('scripts/lib/cli-location.cjs', `module.exports={assertSelectedCli:root=>({id:'a'.repeat(64),coreRoot:root,scope:process.env.SCENARIO==='selection-changed'?'system':process.env.MODE})}`)
  write('scripts/lib/root-execution-installation.mjs', prefix + `export const verifyExecutionInstallation=async()=>({core_id:'a'.repeat(64),deployment_mode:scenario==='mode-changed'?'system':mode})`)
  write('scripts/lib/system-execution-installation.mjs', 'export const verifySystemExecutionInstallation=()=>{throw Error("unexpected system verifier")}')
  write('scripts/lib/system-registry.mjs', prefix + `export class SystemRegistry{
    constructor(){mark('system-registry')}authority(){mark('system-authority')}read(){return scenario.includes('registered')?[{uid:1001}]:[]}
    verifyAccount(){mark('system-account')}
  };export const resolveLinuxAccount=()=>{throw Error('unexpected account scan')}`)
  write('scripts/lib/system-operation.mjs', prefix + `export class SystemOperationStore{
    constructor(){mark('system-maintenance');if(mode==='user')throw Error('employee store used for personal installation')}
    maintenance(){return scenario==='registered-valid'?{id:'fixed',operation:'upgrade'}:scenario==='boot-blocked'?{phase:'running',operation:'upgrade',stage:'platform_target_boot_recovery'}:null}
    file(){return 'fixed'}read(){return scenario==='registered-valid'?{plan:{kind:'upgrade',target:{id:'a'.repeat(64)}},boot_id:'b0000000-0000-4000-8000-000000000001',progress:{results:[{stopped:true,state:'stopped'}]}}:null}
    assertIdle(){mark('system-idle');if(scenario==='interrupted-blocked')throw Object.assign(Error('busy'),{code:'MAINTENANCE'})}
  }`)
  write('scripts/lib/execution-images.mjs', 'export const currentExecutionImageArch=()=>"arm64";export const parseExecutionImages=x=>x')
  write('scripts/lib/execution-host-namespace.mjs', 'export const assertExecutionHostMountNamespace=()=>{};export const readExecutionHostNamespace=()=>{};export const parseExecutionHostNamespace=()=>{}')
  write('scripts/lib/execution-boot-backend.mjs', 'export const proveBootInventory=()=>{}')
  write('scripts/lib/execution-systemd-boot.mjs', prefix + 'export const executionManagerState=async()=>{mark("employee-autostart");stop()};export const activeExecutionBootInvocation=async()=>null')
  write('scripts/lib/system-coordinator.mjs', 'export const coordinatorUnit=()=>"fixed"')
  write('scripts/lib/system-conversion-platform.mjs', 'export const readSystemConversionStage=()=>{}')
  write('scripts/lib/system-conversion.mjs', 'export const verifySystemConversionRegistry=()=>{}')
  write('scripts/lib/process-identity.cjs', 'module.exports={}')
  write('crabot-core/dist/execution-platform-owner.js', prefix + `export const acquireExecutionPlatformOwner=()=>{mark('owner');if(scenario==='initial'||scenario.includes('registered'))stop();return {assertOwner(){},release(){mark('released')}}}`)
  write('crabot-core/dist/execution-platform-install.js', prefix + `export const executionInstallFile='fixed';export class ExecutionPlatformInstallJournal{
    read(){return {binding:{boot_id:'b0000000-0000-4000-8000-000000000002'},steps:[]}}
  };export const prepareExecutionPlatform=()=>{if(scenario.startsWith('pool-')){mark('full-platform');return {}};stop()};
    export const prepareLinuxUserExecutionPlatformPrefix=(_journal,_driver,owner)=>{owner();mark('user-base-prefix')}`)
  write('crabot-core/dist/linux-user-execution-base-anchor.js', prefix + `export const linuxUserBaseFile='/var/lib/crabot-execution/user-base.json';
    export const prepareLinuxUserBaseAnchor=(file,_read,_binding,_driver,owner)=>{
      owner();if(file!==linuxUserBaseFile)throw Error('unexpected personal anchor record');mark('user-base-anchor');
      if(scenario==='pool-anchor-unknown')throw Object.assign(Error('unknown original anchor'),{install_reason:'user_base_anchor_unknown'});
      return {pid:42}
    }`)
  write('crabot-core/dist/execution-installed-profile.js', 'export const parseLinuxExecutionInstalledProfile=x=>x')
  write('crabot-core/dist/execution-slot-pool-plan.js', 'export const sizeLinuxExecutionSlotPools=()=>({control_slots:3,work_slots:4})')
  write('crabot-core/dist/execution-slot-pool-preparation.js', prefix + `export class ExecutionSlotPoolPreparationJournal{
    constructor(file,profile,binding,owner){owner();if(file!=='/var/lib/crabot-execution/pool-preparation.json')throw Error('wrong pool record');mark('pool-journal')}
  };export const prepareInstalledExecutionSlotPools=async(j,p,b,store,driver,owner)=>{owner();mark('pool-barrier');if(scenario==='pool-failed')throw Object.assign(Error('unknown pool'),{code:'OUTCOME_UNKNOWN'})}`)
  write('crabot-core/dist/execution-installed-slot-pool-native.js', prefix + 'export const installedExecutionSlotPoolNative=()=>{mark("pool-native");return {}}')
  write('crabot-core/dist/execution-installed-units.js', prefix + 'export const renderLinuxExecutionUnits=(_root,_profile,_python,selected)=>{if(selected!==mode)throw Error("incorrect installed unit mode");return {}};export const executionUnitNames={};export const renderLinuxExecutionBootUnit=()=>"fixed";export const executionBootUnitName="fixed.service"')
  write('crabot-core/dist/execution-platform-state.js', prefix + 'export class ExecutionPlatformState{assertAvailable(){mark("persistent-state-proof");stop()}close(){}}')
  write('crabot-core/dist/execution-linux-service-authority.js', 'export class LinuxExecutionServiceAuthority{}')
  write('crabot-core/dist/linux-user-installation-registry.js', prefix + `export class LinuxUserInstallationRegistry{
    constructor(id){mark('personal-registry:'+id)}read(){return [{uid:1001,autostart:false}]}verifyAccount(){mark('personal-account');if(scenario==='account-changed')throw Object.assign(Error('account'),{code:'ACCOUNT_UNVERIFIED'})}
  }`)
  write('crabot-core/dist/execution-platform-upgrade.js', 'export const executionPlatformUpgradeFile="fixed";export class ExecutionPlatformUpgradeJournal{read(){return null}};export const activeExecutionPlatformInstall=first=>first')
  write('crabot-core/dist/execution-opensandbox-creation.js', 'export class OpenSandboxCreationJournal{}')
  write('crabot-core/dist/execution-domain-deletion-source.js', 'export class ExecutionDomainDeletionSource{constructor(){throw Error("unexpected deletion operation")}}')
  write('crabot-core/dist/execution-platform-boot.js', prefix + `export const executionBootRecoveryFile='fixed';export class ExecutionPlatformBootJournal{readForGeneration(){return null}read(){return null}}
    export const prepareExecutionBoot=async(first,recovery,binding,hooks)=>{
      if(scenario.startsWith('interrupted')){await hooks.preflightInterrupted({}, {previous:undefined,interrupted:null});stop()}
      if(scenario!=='autostart')await hooks.preflight({});
    }`)
  write('run.mjs', prefix + `import {prepareExecutionPlatformForInstallation,recoverExecutionPlatformForInstallation} from './scripts/lib/execution-platform-prepare.mjs';
    import {prepareInstalledExecutionPlatform} from './scripts/lib/system-execution-prepare.mjs';
    const installed={core_id:'a'.repeat(64),deployment_mode:mode,programs:{}};
    const instances={kind:scenario==='wrong-boot-driver'?(mode==='system'?undefined:'pool'):mode==='system'?'pool':undefined,restore(){},verify(){},armAutostart(){mark('armed')},verifyInterruptedSource(){mark('original-interrupted-proof')}};
    try{if(process.env.ENTRY==='system-adapter')await prepareInstalledExecutionPlatform(root,installed);
      else if(process.env.ENTRY==='recover')await recoverExecutionPlatformForInstallation(root,installed,instances);
      else await prepareExecutionPlatformForInstallation(root,installed)}
    catch(e){console.log(JSON.stringify({code:e.code,reason:e.install_reason,stage:e.install_step,message:e.message,stack:e.stack,shortfalls:e.host_reserve_shortfalls}))}`)
  const result = spawnSync(process.execPath, ['--import', path.join(root, 'preload.mjs'), path.join(root, 'run.mjs')], {
    env: { PATH: process.env.PATH, FIXTURE_ROOT: root, MODE: mode, SCENARIO: scenario, ENTRY: entry }, encoding: 'utf8', timeout: 10000, maxBuffer: 65536,
  })
  assert.ifError(result.error); assert.equal(result.status, 0, result.stderr)
  const events = fs.existsSync(path.join(root, 'events')) ? fs.readFileSync(path.join(root, 'events'), 'utf8').trim().split('\n') : []
  const observed = { ...JSON.parse(result.stdout), events }
  assert.notEqual(observed.code, 'ERR_MODULE_NOT_FOUND', JSON.stringify(observed))
  return observed
}

test('personal preparation verifies its registered accounts before taking the platform writer, without employee maintenance', t => {
  const r = run(t, 'user'); assert.equal(r.code, 'FIXTURE_STOP', JSON.stringify(r))
  assert.deepEqual(r.events, ['personal-registry:' + 'a'.repeat(64), 'personal-account', 'owner'])
})
test('system preparation preserves the authority and maintenance checks for an empty registry', t => {
  const r = run(t, 'system'); assert.equal(r.code, 'FIXTURE_STOP')
  assert.deepEqual(r.events, ['system-registry', 'system-authority', 'system-maintenance', 'mount-probe', 'owner'])
})
test('system refuses unavailable constrained binds before taking ownership, personal installation stays independent', t => {
  const blocked = run(t, 'system', 'mount-unsupported')
  assert.equal(blocked.reason, 'workspace_mount_unavailable')
  assert.equal(blocked.events.at(-1), 'mount-probe')
  assert.ok(!blocked.events.includes('owner'))
  const personal = run(t, 'user', 'mount-unsupported')
  assert.ok(personal.events.includes('owner'))
  assert.ok(!personal.events.includes('mount-probe'))
})
test('host capacity identifies each measured shortfall before the writer, preserving the original refusal', t => {
  const r = run(t, 'user', 'host-capacity-short')
  assert.equal(r.code, 'CRABOT_EXECUTION_INSTALL_UNVERIFIED'); assert.equal(r.reason, 'host_reserve_insufficient')
  assert.ok(!r.events.includes('owner'))
  assert.deepEqual(r.shortfalls, {
    memory_bytes: { actual: 10.5 * 2 ** 30, required: 12 * 2 ** 30 },
    nano_cpus: { actual: 3.5e9, required: 4e9 },
    pids: { actual: 1800, required: 2304 },
  })
})
test('host capacity distinguishes missing, zero and sufficient measurements without changing admission', t => {
  for (const scenario of ['host-capacity-unknown', 'host-capacity-empty']) {
    const r = run(t, 'user', scenario)
    assert.equal(r.reason, 'host_reserve_insufficient'); assert.deepEqual(r.shortfalls ?? {}, {})
    assert.ok(!r.events.includes('owner'))
  }
  const zero = run(t, 'user', 'host-capacity-zero')
  assert.deepEqual(zero.shortfalls, { memory_bytes: { actual: 0, required: 12 * 2 ** 30 } })
  const enough = run(t, 'user', 'host-capacity-enough')
  assert.equal(enough.code, 'FIXTURE_STOP'); assert.ok(enough.events.includes('owner')); assert.equal(enough.shortfalls, undefined)
})
test('registered system accounts still require the original stopped upgrade results', t => {
  const r = run(t, 'system', 'registered-unverified'); assert.equal(r.reason, 'maintenance_unverified'); assert.ok(!r.events.includes('owner'))
  const valid = run(t, 'system', 'registered-valid'); assert.equal(valid.code, 'FIXTURE_STOP'); assert.ok(valid.events.includes('system-account')); assert.ok(valid.events.includes('owner'))
})
for (const scenario of ['mode-changed', 'selection-changed', 'account-changed']) test('personal preparation refuses ' + scenario + ' before taking a writer or creating host effects', t => {
  const r = run(t, 'user', scenario); assert.notEqual(r.code, 'FIXTURE_STOP'); assert.ok(!r.events.includes('owner')); assert.ok(!r.events.includes('system-maintenance'))
})
test('the employee adapter refuses an explicitly personal installation before platform inspection', t => {
  const r = run(t, 'user', 'initial', 'system-adapter'); assert.equal(r.code, 'CRABOT_EXECUTION_INSTALL_UNVERIFIED'); assert.deepEqual(r.events, [])
})
for (const mode of ['', 'desktop', 'unknown']) test('the shared driver refuses an unverified deployment mode ' + JSON.stringify(mode), t => {
  const r = run(t, mode); assert.equal(r.code, 'CRABOT_EXECUTION_INSTALL_UNVERIFIED'); assert.deepEqual(r.events, [])
})
test('personal boot recovery retains the persistent-state proof without constructing employee maintenance', t => {
  const r = run(t, 'user', 'boot', 'recover'); assert.equal(r.code, 'FIXTURE_STOP'); assert.ok(r.events.includes('persistent-state-proof')); assert.ok(r.events.includes('released')); assert.ok(!r.events.includes('system-maintenance'))
})
for(const mode of ['system','user'])test(mode+' refuses a mismatched boot driver before loading private state or taking the writer',t=>{
  const r=run(t,mode,'wrong-boot-driver','recover')
  assert.equal(r.reason,'boot_driver_unverified');assert.deepEqual(r.events,[])
})
test('system boot recovery still rejects an unverified maintenance coordinator before persistent effects', t => {
  const r = run(t, 'system', 'boot-blocked', 'recover'); assert.equal(r.reason, 'maintenance_unverified'); assert.ok(r.events.includes('system-maintenance')); assert.ok(!r.events.includes('persistent-state-proof'))
})
test('personal interrupted recovery still verifies the original source, without employee idle checks', t => {
  const r = run(t, 'user', 'interrupted', 'recover'); assert.equal(r.code, 'FIXTURE_STOP', JSON.stringify(r)); assert.ok(r.events.includes('original-interrupted-proof')); assert.ok(!r.events.includes('system-idle')); assert.ok(!r.events.includes('system-maintenance'))
})
test('system interrupted recovery still requires idle maintenance before checking the original source', t => {
  const r = run(t, 'system', 'interrupted-blocked', 'recover'); assert.equal(r.code, 'MAINTENANCE'); assert.ok(r.events.includes('system-idle')); assert.ok(!r.events.includes('original-interrupted-proof'))
})
test('personal boot completion does not arm employee autostart or inspect its manager state', t => {
  const r = run(t, 'user', 'autostart', 'recover'); assert.equal(r.code, 'FIXTURE_STOP'); assert.ok(r.events.includes('released')); assert.ok(!r.events.includes('employee-autostart')); assert.ok(!r.events.includes('armed'))
})
test('system initial pool barrier runs under the original writer before control start', t => {
  const r = run(t, 'system', 'pool-ready')
  assert.equal(r.code, 'FIXTURE_STOP', JSON.stringify(r));assert.equal(r.stage, 'control_start')
  assert.deepEqual(r.events.slice(-6), ['owner', 'full-platform', 'pool-journal', 'pool-native', 'pool-barrier', 'released'])
})
test('unknown initial pool preparation retains its stage and releases the writer without starting control', t => {
  const r = run(t, 'system', 'pool-failed')
  assert.equal(r.code, 'OUTCOME_UNKNOWN', JSON.stringify(r));assert.equal(r.stage, 'pool_preparation')
  assert.deepEqual(r.events.slice(-6), ['owner', 'full-platform', 'pool-journal', 'pool-native', 'pool-barrier', 'released'])
})
test('personal preparation never switches to the system resource-pool initializer', t => {
  const r = run(t, 'user', 'pool-ready')
  assert.equal(r.code, 'FIXTURE_STOP', JSON.stringify(r));assert.equal(r.stage, 'control_start')
  assert.ok(!r.events.some(value => value.startsWith('pool-')))
  assert.deepEqual(r.events.slice(-5), ['owner', 'user-base-prefix', 'user-base-anchor', 'full-platform', 'released'])
})
test('personal preparation retains an unknown base anchor before any full backend effects', t => {
  const r = run(t, 'user', 'pool-anchor-unknown')
  assert.equal(r.reason, 'user_base_anchor_unknown', JSON.stringify(r))
  assert.ok(!r.events.includes('full-platform')); assert.ok(r.events.includes('released'))
})
