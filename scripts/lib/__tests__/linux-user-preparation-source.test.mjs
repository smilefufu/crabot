import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'

// Actual prelude and budget parser; Root/OS metadata and the existing complete inventory verifier are substitutes.
function run(t, scenario = 'valid', input = { uid: 1001, data_dir: '/home/original/data' }, extra = []) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-user-prepare-entry-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (name, content) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content) }
  write('package.json', '{"type":"module"}')
  for (const file of ['execution-user-prepare.mjs', 'lib/linux-user-preparation-source.mjs']) {
    write('scripts/' + file, fs.readFileSync(new URL('../../' + file, import.meta.url)))
  }
  write('preload.mjs', `import fs from'node:fs';const root=process.env.FIXTURE_ROOT,scenario=process.env.SCENARIO;globalThis.events=[];
    Object.defineProperty(process,'platform',{value:'linux'});process.getuid=()=>scenario==='ordinary'?1001:0;process.geteuid=process.getuid;
    Object.defineProperty(process,'execPath',{value:scenario==='wrong-interpreter'?'/wrong':root+'/.product-runtime/node/bin/node'});
    const original=fs.readFileSync.bind(fs);fs.readFileSync=(p,...args)=>{
      const file=String(p);if(file==='/proc/self/status')return'NoNewPrivs:\\t'+(scenario==='privilege'?'0':'1')+'\\n';
      if(file==='/proc/self/cgroup')return scenario==='no-boundary'?'0::/\\n':'0::/system.slice/original.service\\n';
      const values={'memory.max':scenario==='memory'?'1073741825':scenario==='unlimited'?'max':'1073741824','memory.swap.max':scenario==='swap'?'1':'0','pids.max':scenario==='pids'?'257':'256','cpu.max':scenario==='cpu'?'100001 100000':'100000 100000'};
      if(file.startsWith('/sys/fs/cgroup/'))return values[file.split('/').at(-1)];return original(p,...args)};
    const stat=fs.statSync.bind(fs);fs.statSync=(p,...args)=>String(p).startsWith('/proc/')?{dev:1n,ino:scenario==='network'&&String(p).includes('/1/')?2n:1n}:stat(p,...args);
    const lstat=fs.lstatSync.bind(fs);fs.lstatSync=(p,...args)=>String(p)===root||root.startsWith(String(p)+'/')?{mode:0o40755}:lstat(p,...args);
  `)
  write('scripts/lib/root-protected-path.mjs', 'export const verifyRootOwnedPath=()=>globalThis.events.push("root-path")')
  write('scripts/lib/root-readonly-payload.mjs', `export async function verifyRootReadonlyTree(){globalThis.events.push('ownership');if(process.env.SCENARIO==='foreign')throw Error('PRIVATE_OWNER_DETAIL')}`)
  write('scripts/lib/core-release.mjs', `export async function verifyCoreRelease(){globalThis.events.push('full-inventory');if(process.env.SCENARIO==='integrity')throw Error('PRIVATE_HASH_DETAIL');if(process.env.SCENARIO==='revoked')process.geteuid=()=>1001;return{inventory_sha256:'a'.repeat(64)}}`)
  write('scripts/lib/product-runtime.cjs', `module.exports={loadProductRuntime:root=>({executables:{node:root+'/.product-runtime/node/bin/node'}})}`)
  write('scripts/lib/system-host-execution.cjs', `module.exports={requiresManagedSystemExecution:()=>process.env.SCENARIO==='system'}`)
  write('scripts/lib/execution-host-namespace.mjs', `export function assertExecutionHostMountNamespace(){if(process.env.SCENARIO==='mount')throw Error('PRIVATE_NAMESPACE_DETAIL')}`)
  write('scripts/lib/linux-user-installation-prepare.mjs', `if(!globalThis.events.includes('full-inventory'))throw Error('preparation imported before source verification');globalThis.events.push('graph');
    export async function prepareLinuxUserInstallation(source,request){if(process.env.SCENARIO==='private-error')throw Object.assign(Error('PRIVATE_REQUEST_BODY'),{code:'OUTCOME_UNKNOWN',user_prepare_stage:'prepare_instance'});
      if(process.env.SCENARIO?.startsWith('user_base_anchor_'))throw Object.assign(Error('PRIVATE_REQUEST_BODY'),{code:'CRABOT_EXECUTION_INSTALL_UNKNOWN',user_prepare_stage:'prepare_platform',install_reason:process.env.SCENARIO});
      if(process.env.SCENARIO?.startsWith('reserve-')){
        const scenario=process.env.SCENARIO;
        const details={
          memory_bytes:{actual:10.5*2**30,required:12*2**30},nano_cpus:{actual:3500000000,required:4000000000},
          pids:{actual:1800,required:2304},private_data:'PRIVATE_HOST_DETAIL'
        };
        if(scenario==='reserve-unreadable'){
          details.memory_bytes.actual='PRIVATE_PATH';details.nano_cpus.actual=NaN;details.pids.actual=-1;
        }
        if(scenario==='reserve-fine'){
          details.memory_bytes.actual=12*2**30-1;details.nano_cpus.actual=details.nano_cpus.required;delete details.pids;
        }
        throw Object.assign(Error('PRIVATE_REQUEST_BODY'),{code:scenario==='reserve-other-code'?'OUTCOME_UNKNOWN':'CRABOT_EXECUTION_INSTALL_UNVERIFIED',
          user_prepare_stage:scenario==='reserve-other-stage'?'prepare_instance':'prepare_platform',
          install_reason:scenario==='reserve-other-reason'?'host_reserve_unverified':'host_reserve_insufficient',
          host_reserve_shortfalls:scenario==='reserve-missing'?undefined:details});
      }
      return{...request,source:source.core_id,events:globalThis.events}}`)
  const result = spawnSync(process.execPath, ['--import', path.join(root, 'preload.mjs'), path.join(root, 'scripts/execution-user-prepare.mjs'), ...extra], {
    input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', timeout: 5000, maxBuffer: 65536,
    env: { PATH: process.env.PATH, FIXTURE_ROOT: root, SCENARIO: scenario },
  })
  assert.ifError(result.error)
  return result
}

test('the actual fixed prelude imports preparation only after complete source proof', t => {
  const r = run(t); assert.equal(r.status, 0, r.stderr)
  const result = JSON.parse(r.stdout.trim().split('\n').at(-1)); assert.equal(result.uid, 1001)
  assert(result.events.indexOf('full-inventory') < result.events.indexOf('graph'))
})

for (const scenario of ['ordinary', 'system', 'privilege', 'no-boundary', 'memory', 'unlimited', 'swap', 'pids', 'cpu', 'network', 'mount', 'foreign', 'integrity', 'wrong-interpreter', 'revoked']) {
  test('fixed preparation refuses ' + scenario + ' and emits only a fixed diagnostic', t => {
    const r = run(t, scenario); assert.equal(r.status, 64); assert.equal(r.stdout, '')
    assert.match(r.stderr, /管理员准备失败/); assert.doesNotMatch(r.stderr, /PRIVATE_|Error:|stack/)
  })
}

for (const input of ['{broken', 'x'.repeat(8193), { uid: 0, data_dir: '/home/original/data' },
  { uid: 1001, data_dir: '/' }, { uid: 1001, data_dir: '/home/../other' }, { uid: 1001, data_dir: '/home/original', command: 'anything' }]) {
  test('rejects malformed, oversized or non-closed input before the preparation graph', t => {
    const r = run(t, 'valid', input); assert.equal(r.status, 64); assert.equal(r.stdout, '')
    assert.match(r.stderr, /read_request/)
  })
}

test('does not accept a caller-selected argument or reveal raw preparation exceptions', t => {
  const argument = run(t, 'valid', undefined, ['--caller']); assert.equal(argument.status, 64); assert.equal(argument.stdout, '')
  const failure = run(t, 'private-error'); assert.equal(failure.status, 64)
  assert.match(failure.stderr, /prepare_instance/); assert.match(failure.stderr, /OUTCOME_UNKNOWN/)
  assert.doesNotMatch(failure.stderr, /PRIVATE_REQUEST_BODY|\/home\/original/)
})

for (const reason of ['user_base_anchor_unknown', 'user_base_anchor_unverified']) test(reason + ' identifies the original fixed service and receipt', t => {
  const failure = run(t, reason)
  assert.equal(failure.status, 64)
  assert.match(failure.stderr, /crabot-execution-network\.service/); assert.match(failure.stderr, /user-base\.json/)
  assert.doesNotMatch(failure.stderr, /PRIVATE_REQUEST_BODY|\/home\/original/)
})

test('personal preparation identifies measured host shortfalls, the VM repair and the original retry', t => {
  const r = run(t, 'reserve-short')
  assert.equal(r.status, 64); assert.equal(r.stdout, '')
  assert.match(r.stderr, /阶段=prepare_platform，原因=CRABOT_EXECUTION_INSTALL_UNVERIFIED/)
  assert.match(r.stderr, /内存[^。]*10\.5 GiB[^。]*12 GiB/)
  assert.match(r.stderr, /CPU[^。]*3\.5 核[^。]*4 核/)
  assert.match(r.stderr, /进程数[^。]*1800[^。]*2304/)
  assert.match(r.stderr, /含宿主预留/); assert.match(r.stderr, /虚拟机设置中增加内存和vCPU/)
  assert.match(r.stderr, /原管理员准备入口.*重试/); assert.match(r.stderr, /本人安装与平台设施准备已核验/)
  assert.doesNotMatch(r.stderr, /PRIVATE_|\/home\/original|Error:|stack/)
})

test('personal capacity details never report unreadable or sufficient values as shortfalls', t => {
  for (const scenario of ['reserve-unreadable', 'reserve-missing', 'reserve-other-stage', 'reserve-other-reason', 'reserve-other-code']) {
    const r = run(t, scenario)
    assert.equal(r.status, 64); assert.equal(r.stdout, '')
    assert.doesNotMatch(r.stderr, /10\.5 GiB|12 GiB|3\.5 核|2304|PRIVATE_|NaN|实际可用 0/)
    if (scenario === 'reserve-unreadable' || scenario === 'reserve-missing') assert.match(r.stderr, /未取得可确认的资源差额/)
    else assert.doesNotMatch(r.stderr, /资源差额|虚拟机设置/)
  }
  const tiny = run(t, 'reserve-fine')
  assert.equal(tiny.status, 64)
  assert.match(tiny.stderr, /12884901887 字节[^。]*12884901888 字节/)
  assert.doesNotMatch(tiny.stderr, /CPU实际|进程数实际|vCPU|PRIVATE_/)
})
