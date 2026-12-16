import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionDomainDeletionSource } from './execution-domain-deletion-source.js'
import { OpenSandboxCreationJournal } from './execution-opensandbox-creation.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { executionPriorBootRemovalTargets, removeExecutionPriorBootObjects } from './execution-prior-boot-removal.js'
import { readExecutionPriorBootObjects, verifyExecutionPriorBootSavedObjects } from './execution-prior-boot-objects.js'
import { readExecutionOriginalBackendObjects, verifyExecutionOriginalBackendSavedObjects } from './execution-prior-boot-objects.js'
import type { OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import { readExecutionPoolBootDomains, readExecutionPoolPriorBootObjects, verifyExecutionPoolPriorBootSavedPlans } from './execution-pool-prior-boot-objects.js'
import { copyExecutionPoolBootSource } from './execution-pool-boot-source.js'
import type { ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'
import { executionPoolPriorBootRemovalTargets, removeExecutionPoolPriorBootObjects } from './execution-pool-prior-boot-removal.js'

type Input = Parameters<typeof readExecutionPriorBootObjects>[0]
const oldBoot = '11111111-1111-4111-8111-111111111111'
const previousBoot = '22222222-2222-4222-8222-222222222222'
const boot = '33333333-3333-4333-8333-333333333333'
const operation = '44444444-4444-4444-8444-444444444444'
const domainId = '55555555-5555-4555-8555-555555555555'
const sandboxId = '66666666-6666-4666-8666-666666666666'
const baselineId = '77777777-7777-4777-8777-777777777777'
const instanceId = 'a'.repeat(64), coreId = 'b'.repeat(64)
const workId = 'c'.repeat(64), auxiliaryId = 'd'.repeat(64)
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const roots: string[] = []
afterEach(() => { for (const directory of roots.splice(0)) fs.rmSync(directory, { recursive: true, force: true }) })

function fixture(pooled = false, ids = {
  domainId, sandboxId, baselineId, workId, auxiliaryId, slot: 1,
  commitmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', leaseId: '99999999-9999-4999-8999-999999999999',
}) {
  const { domainId, sandboxId, baselineId, workId, auxiliaryId, slot } = ids
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-prior-boot-objects-')))
  fs.chmodSync(directory, 0o700);roots.push(directory)
  const owner = { instance_id: instanceId, runtime_id: 'original-runtime' }
  const commitment = pooled ? ids.commitmentId : 'original-commitment'
  const parent = { parent: pooled ? 'crabot-execution-wslot' + slot + '.slice' : 'original-slot.slice',
    cgroup_path: pooled ? '/crabot.slice/crabot-execution.slice/crabot-execution-wslot' + slot + '.slice' : '/crabot.slice/original-slot.slice',
    memory_bytes: 2097152, pids: 48, nano_cpus: 500000000 }
  const unit = 'original-slot-' + domainId.replace(/-/g, '')
  const role = (name: string) => ({ parent: unit + '-' + name + '.slice',
    cgroup_path: parent.cgroup_path + '/' + unit + '.slice/' + unit + '-' + name + '.slice',
    memory_bytes: 1048576, pids: 24, nano_cpus: 250000000 })
  const plan: OpenSandboxExecutionPlan = { version: 1, domain_id: domainId, owner, execution_id: 'git', commitment_id: commitment,
    workload_uid: 62179, workload_gid: 62179, roles: { work: role('work'), auxiliary: role('auxiliary') },
    request_json: JSON.stringify({ image: { uri: 'sha256:' + '1'.repeat(64) }, env: { CRABOT_BRIDGE_TOKEN: 'private-plan-token' } }) }
  const domain: Input['source']['domains'][number] = { domain_id: domainId, owner, execution_id: 'git', commitment_id: commitment,
    sandbox_id: sandboxId, state: 'ready', stop_requested: false }
  const backend = { boot_id: oldBoot, core_id: coreId, server_pid: 1701, server_start_ticks: '1729' }
  const identity = { domain_id: domainId, owner, execution_id: 'git', commitment_id: commitment, plan_sha256: hash(JSON.stringify(plan) + '\n') }
  const creation = { version: 2, ...identity, phase: 'dispatching', backend }
  const receipt = { version: 1, ...identity, backend, state: 'created', sandbox_id: sandboxId, reason_code: null }
  const planFile = 'domain-' + domainId + '.json', creationFile = 'creation-' + domainId + '.json', receiptFile = 'create-receipt-' + domainId + '.json'
  for (const [file, value] of [[planFile, plan], [creationFile, creation], [receiptFile, receipt]] as const) {
    PrivateExecutionJournal.initialize(directory, file, value)
  }
  const egressImage = 'sha256:' + '2'.repeat(64)
  const object = (id: string, auxiliary: boolean) => {
    const limit = plan.roles[auxiliary ? 'auxiliary' : 'work']
    return { Id: id, Image: auxiliary ? egressImage : 'sha256:' + '1'.repeat(64),
      Config: { User: auxiliary ? '' : '62179:62179', Env: ['SENSITIVE_ENV=private-engine-env'], Labels: { 'crabot.domain_id': domainId, 'crabot.instance_id': instanceId,
        'crabot.runtime_id': owner.runtime_id, 'crabot.commitment_id': commitment, 'crabot.plan_sha256': identity.plan_sha256,
        [auxiliary ? 'opensandbox.io/egress-sidecar-for' : 'opensandbox.io/id']: sandboxId, arbitrary: 'private-label' } },
      State: { Status: 'exited', Running: false, Pid: 0, Restarting: false, Paused: false, Dead: false, Error: 'private-engine-error' },
      HostConfig: { Privileged: false, CgroupParent: limit.parent, Memory: limit.memory_bytes, MemorySwap: limit.memory_bytes,
        NanoCpus: limit.nano_cpus, PidsLimit: limit.pids, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } } }
  }
  const objects = [object(workId, false), object(auxiliaryId, true)]
  const identityNative = { boot_id: oldBoot, cgroup_inode: '500', invocation_id: 'e'.repeat(32) }
  const source: Input['source'] = { source_boot_id: oldBoot,
    control: { baseline_id: '88888888-8888-4888-8888-888888888888', instance_id: instanceId, uid: 62179, parent, identity: identityNative },
    domains: [domain], commitments: [{ commitment_id: commitment, owner, execution_id: 'git', state: 'committed', resources: { memory_bytes: 2097152, pids: 48 } }],
    work_slots: [{ baseline_id: baselineId, instance_id: instanceId, parent, identity: identityNative, lease: {
      lease_id: ids.leaseId, domain_id: domainId, owner, execution_id: 'git', commitment_id: commitment,
      resources: { memory_bytes: 2097152, pids: 48 }, state: 'assigned', resource_floor: null } }] }
  const context = { operation_id: operation, binding: { boot_id: boot, core_id: coreId, profile_sha256: 'f'.repeat(64) }, source_boot_id: previousBoot }
  const inventory = { version: 1, binding: structuredClone(context.binding), operation_id: operation, object_ids: [workId, auxiliaryId, 'e'.repeat(64)] }
  const platform = { containers: vi.fn(async () => [{ Id: workId }, { Id: auxiliaryId }]),
    sandboxContainers: vi.fn(async () => [{ Id: auxiliaryId }, { Id: workId }]),
    container: vi.fn(async (id: string) => objects.find(row => row.Id === id) ?? null) }
  const bytes = Buffer.from(JSON.stringify(inventory) + '\n')
  const input: Input = { source, context, plans: directory, egressImage, account: { uid: 62179, gid: 62179 },
    inventory: bytes, inventory_sha256: hash(bytes), platform, assertCurrent: vi.fn() }
  const changeFile = (file: string, update: (value: any) => void) => {
    const value = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));update(value)
    fs.writeFileSync(path.join(directory, file), JSON.stringify(value) + '\n')
  }
  const files = () => fs.readdirSync(directory).sort().map(file => [file, hash(fs.readFileSync(path.join(directory, file)))])
  const replaceInventory = () => { input.inventory = Buffer.from(JSON.stringify(inventory) + '\n');input.inventory_sha256 = hash(input.inventory) }
  return { input, source, platform, objects, inventory, changeFile, files, replaceInventory, planFile, creationFile, receiptFile, slot }
}

describe('prior-boot original container ownership reader', () => {
  it.each([0,1,2])('uses original durable deletion identities when %s exact objects remain, without claiming missing objects exited',async count=>{
    const f=fixture(), domain=f.source.domains[0];domain.stop_requested=true
    const plan=new PrivateExecutionJournal<OpenSandboxExecutionPlan>(f.input.plans,f.planFile,65536).initial
    const creator=new OpenSandboxCreationJournal(f.input.plans,plan),creation=creator.load(domain).initial
    if(creation.version!==2)throw Error('fixture')
    const reader=new ExecutionDomainDeletionSource(f.input.plans,domain,plan,creation,creator.receipt(creation)!.initial,f.input.assertCurrent,f.input.egressImage)
    const source=reader.capture(f.objects)
    f.objects.splice(count)
    const ids=f.objects.map(row=>row.Id)
    f.platform.containers.mockImplementation(async()=>ids.map(Id=>({Id})))
    f.platform.sandboxContainers.mockImplementation(async()=>ids.map(Id=>({Id})))
    f.inventory.object_ids=ids;f.replaceInventory()
    const proof=await readExecutionPriorBootObjects(f.input)
    expect(proof.domains[0].objects).toHaveLength(count)
    expect(proof.domains[0].deletion_source).toEqual(source)
    expect(f.platform.container.mock.calls.map(([id])=>id).sort()).toEqual([workId,auxiliaryId])
    expect(()=>verifyExecutionPriorBootSavedObjects(f.input,proof)).not.toThrow()
    const scope={instance_id:instanceId,uid:f.input.account.uid,gid:f.input.account.gid,source_boot_id:oldBoot,core_id:coreId}
    const targets=executionPriorBootRemovalTargets(scope,proof),removed:string[]=[]
    expect(targets.map(row=>row.container_id)).toEqual([workId,auxiliaryId])
    const removeStoppedContainer=vi.fn(async(id:string)=>{removed.push(id);const at=f.objects.findIndex(row=>row.Id===id);if(at>=0)f.objects.splice(at,1);const listed=ids.indexOf(id);if(listed>=0)ids.splice(listed,1)})
    const result=await removeExecutionPriorBootObjects({scope,original:proof,targets,platform:{...f.platform,removeStoppedContainer},
      assertCurrent:f.input.assertCurrent,persist:()=>true})
    expect(result.map(row=>row.state)).toEqual(['absent','absent'])
    expect(removed).toHaveLength(count)
  })

  function pool(f:ReturnType<typeof fixture>) {
    const slot_id=f.slot
    const work=f.source.work_slots[0],c=f.source.commitments[0],pool_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const slot={baseline:{baseline_id:work.baseline_id,pool_id,slot_id,kind:'work' as const,resources:{memory_bytes:work.parent.memory_bytes,pids:work.parent.pids},
      commitment_resources:c.resources},parent:work.parent,identity:work.identity}
    const original={version:1 as const,slot,lease:{lease_id:work.lease!.lease_id,baseline_id:work.baseline_id,pool_id,slot_id,kind:'work' as const,
      boot_id:oldBoot,binding_sha256:'e'.repeat(64),uid:62179,gid:62179,owner:work.lease!.owner,domain_id:work.lease!.domain_id,
      execution_id:work.lease!.execution_id,commitment_id:work.lease!.commitment_id},core:null,work_slot:work,
      domain:f.source.domains[0],commitment:c,control_dispatch:null,work_dispatch:null}
    const helper={parent:{parent:'crabot-execution-helpers.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice',
        memory_bytes:128*1024*1024,pids:32,nano_cpus:1000000000},
      budget:{memory_bytes:1048576,pids:8,nano_cpus:500000000,timeout_ms:5000},slots_max_bytes:32768}
    // Private provenance and actual SQL are supplied by the qualified reader upstream; object observation has no store or writer.
    copyExecutionPoolBootSource(original,'/opt/crabot/node',helper)
    const source:ExecutionPoolInstancePriorBootSource={version:1,uid:62179,gid:62179,instance:{instance_id:instanceId,limit:{memory_bytes:8388608,pids:256}},
      provision:{version:1,operation_id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',uid:62179,instance_id:instanceId,binding_sha256:'e'.repeat(64),
        profile_sha256:f.input.context.binding.profile_sha256,phase:'prepared'},
      slots:[{stock:{...slot,identity:{boot_id:boot,cgroup_inode:'600',invocation_id:'f'.repeat(32)}},source:original}]}
    return {...f.input,source}
  }
  it.each([0,1,2])('preserves all original targets through pooled recovery with %s objects remaining',async count=>{
    const f=fixture(true);f.source.domains[0].stop_requested=true
    const plan=new PrivateExecutionJournal<OpenSandboxExecutionPlan>(f.input.plans,f.planFile,65536).initial
    const creator=new OpenSandboxCreationJournal(f.input.plans,plan),creation=creator.load(f.source.domains[0]).initial
    if(creation.version!==2)throw Error('fixture')
    new ExecutionDomainDeletionSource(f.input.plans,f.source.domains[0],plan,creation,creator.receipt(creation)!.initial,f.input.assertCurrent,f.input.egressImage).capture(f.objects)
    f.objects.splice(count)
    f.platform.containers.mockImplementation(async()=>f.objects.map(row=>({Id:row.Id})))
    f.platform.sandboxContainers.mockImplementation(async()=>f.objects.map(row=>({Id:row.Id})))
    f.inventory.object_ids=f.objects.map(row=>row.Id);f.replaceInventory()
    const input=pool(f),original=await readExecutionPoolPriorBootObjects(input),removed:string[]=[]
    verifyExecutionPoolPriorBootSavedPlans(input,original)
    const targets=executionPoolPriorBootRemovalTargets({...input,original})
    expect(targets.map(row=>row.container_id)).toEqual([workId,auxiliaryId])
    const assertMaterialCurrent=vi.fn()
    const result=await removeExecutionPoolPriorBootObjects({...input,original,targets,assertMaterialCurrent,persist:()=>true,
      platform:{...f.platform,removeStoppedContainer:async id=>{removed.push(id);f.objects.splice(f.objects.findIndex(row=>row.Id===id),1)}}})
    expect(assertMaterialCurrent).toHaveBeenCalled()
    expect(result.every(row=>row.state==='absent')).toBe(true);expect(removed).toHaveLength(count)
  })

  it.each(['source-owner','source-boot','source-receipt','extra-target','list-disagreement','404-conflict','wrong-image','running','missing-source'] as const)(
    'refuses a conflicting deletion source or current observation: %s',async fault=>{
      const f=fixture();f.source.domains[0].stop_requested=true
      const plan=new PrivateExecutionJournal<OpenSandboxExecutionPlan>(f.input.plans,f.planFile,65536).initial
      const creator=new OpenSandboxCreationJournal(f.input.plans,plan),creation=creator.load(f.source.domains[0]).initial
      if(creation.version!==2)throw Error('fixture')
      new ExecutionDomainDeletionSource(f.input.plans,f.source.domains[0],plan,creation,creator.receipt(creation)!.initial,f.input.assertCurrent,f.input.egressImage).capture(f.objects)
      f.objects.splice(1)
      const file='deletion-source-'+domainId+'.json'
      if(fault==='source-owner')f.changeFile(file,value=>{value.owner.instance_id='0'.repeat(64)})
      if(fault==='source-boot')f.changeFile(file,value=>{value.backend.boot_id=previousBoot})
      if(fault==='source-receipt')f.changeFile(file,value=>{value.create_receipt_sha256='0'.repeat(64)})
      if(fault==='missing-source')fs.unlinkSync(path.join(f.input.plans,file))
      if(fault==='wrong-image')f.objects[0].Image='sha256:'+'9'.repeat(64)
      if(fault==='running')f.objects[0].State.Running=true
      if(fault==='extra-target'){const stranger=structuredClone(f.objects[0]);stranger.Id='9'.repeat(64);f.objects.push(stranger)}
      f.platform.containers.mockImplementation(async()=>f.objects.map(row=>({Id:row.Id})))
      f.platform.sandboxContainers.mockImplementation(async()=>f.objects.map(row=>({Id:row.Id})))
      if(fault==='list-disagreement')f.platform.sandboxContainers.mockResolvedValue([])
      if(fault==='404-conflict')f.platform.container.mockResolvedValueOnce(null)
      f.inventory.object_ids=f.objects.map(row=>row.Id).sort();f.replaceInventory()
      await expect(readExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    })

  it('reads actual private creation files and both stopped roles from a real-shaped pool subject without permanent control geometry',async()=>{
    const f=fixture(true),input=pool(f),files=f.files(),source=structuredClone(input.source)
    const proof=await readExecutionPoolPriorBootObjects(input)
    expect(proof.domains).toHaveLength(1);expect(proof.not_dispatched).toEqual([])
    expect(proof.domains[0]).toMatchObject({baseline_id:baselineId,source_boot_id:oldBoot,objects:{domains:[{domain_id:domainId}]}})
    expect(input.source).toEqual(source);expect(f.files()).toEqual(files)
    for(const call of Object.values(f.platform))call.mockClear()
    verifyExecutionPoolPriorBootSavedPlans(input,proof)
    for(const call of Object.values(f.platform))expect(call).not.toHaveBeenCalled()
  })
  it('rechecks original created objects for sealed metadata whose C was already returned without inventing a commitment',async()=>{
    const f=fixture(true),input=pool(f),s=input.source.slots[0].source
    s.lease=null;s.commitment=null;s.domain={...s.domain!,state:'stopped',stop_requested:true}
    s.work_slot={...s.work_slot!,lease:{...s.work_slot!.lease!,state:'sealed',resource_floor:{baseline_id:baselineId,lease_id:s.work_slot!.lease!.lease_id,
      identity:s.slot.identity,limit:s.slot.baseline.resources,memory_current_bytes:0}}}
    const proof=await readExecutionPoolPriorBootObjects(input)
    expect(proof.domains).toHaveLength(1);expect(s.commitment).toBeNull();expect(s.lease).toBeNull()
    verifyExecutionPoolPriorBootSavedPlans(input,proof)
  })
  it.each(['empty','leftover','committed','expired','contradictory_record'] as const)('requires an original reserved never-dispatched C plus current empty listing: %s',async mode=>{
    const f=fixture(true),input=pool(f),s=input.source.slots[0].source
    s.work_slot=null;s.commitment={...s.commitment!,state:mode==='committed'?'committed':'reserved'}
    s.domain={...s.domain!,state:'preparing',sandbox_id:null,stop_requested:false};f.platform.containers.mockResolvedValue([])
    if(mode!=='contradictory_record')for(const file of [f.planFile,f.creationFile,f.receiptFile])fs.unlinkSync(path.join(input.plans,file))
    if(mode==='leftover')f.platform.containers.mockResolvedValue([{Id:workId}])
    if(mode==='expired'){
      let active=true;input.assertCurrent=()=>{if(!active)throw new Error('expired pool target')}
      f.platform.containers.mockImplementation(async()=>{active=false;return []})
    }
    if(mode==='empty'){
      const proof=await readExecutionPoolPriorBootObjects(input)
      expect(proof.domains).toEqual([]);expect(proof.not_dispatched).toEqual([{baseline_id:baselineId,source_boot_id:oldBoot,domain_id:domainId}])
      verifyExecutionPoolPriorBootSavedPlans(input,proof)
    }else await expect(readExecutionPoolPriorBootObjects(input)).rejects.toThrow(mode==='expired'?'expired pool target':'OUTCOME_UNKNOWN')
    expect(f.platform.container).not.toHaveBeenCalled();expect(f.platform.sandboxContainers).not.toHaveBeenCalled()
    if(mode==='committed'||mode==='contradictory_record')expect(f.platform.containers).not.toHaveBeenCalled()
  })
  it.each(['source_boot','limits','saved_list','creation_file','missing_object'] as const)('retains unknown for a mismatched original pool %s',async fault=>{
    const f=fixture(true),input=pool(f)
    if(fault==='source_boot')input.source.slots[0].source.slot.identity.boot_id=previousBoot
    if(fault==='limits')input.source.slots[0].source.commitment!.resources.memory_bytes++
    if(fault==='missing_object')f.platform.container.mockResolvedValue(null)
    if(['source_boot','limits','missing_object'].includes(fault))return expect(readExecutionPoolPriorBootObjects(input)).rejects.toThrow('OUTCOME_UNKNOWN')
    const proof=await readExecutionPoolPriorBootObjects(input)
    if(fault==='saved_list')proof.domains.push(structuredClone(proof.domains[0]))
    if(fault==='creation_file')f.changeFile(f.creationFile,value=>{value.backend.boot_id=previousBoot})
    expect(()=>verifyExecutionPoolPriorBootSavedPlans(input,proof)).toThrow('OUTCOME_UNKNOWN')
  })
  it('refuses a saved unstarted observation if creation material appears before settlement',async()=>{
    const f=fixture(true),input=pool(f),s=input.source.slots[0].source
    s.work_slot=null;s.commitment={...s.commitment!,state:'reserved'};s.domain={...s.domain!,state:'preparing',sandbox_id:null,stop_requested:false}
    for(const file of [f.planFile,f.creationFile,f.receiptFile])fs.unlinkSync(path.join(input.plans,file))
    f.platform.containers.mockResolvedValue([])
    const proof=await readExecutionPoolPriorBootObjects(input)
    PrivateExecutionJournal.initialize(input.plans,f.creationFile,{phase:'dispatching'})
    expect(()=>verifyExecutionPoolPriorBootSavedPlans(input,proof)).toThrow('OUTCOME_UNKNOWN')
  })
  it.each([false,true])('distinguishes a prior idle work row from this original reserved lease, has claim=%s',async claimed=>{
    const f=fixture(true),input=pool(f),s=input.source.slots[0].source,metadata=s.work_slot!
    s.work_slot={...metadata,instance_id:claimed?metadata.instance_id:'b'.repeat(64),lease:claimed?metadata.lease:null}
    s.commitment={...s.commitment!,state:'reserved'};s.domain={...s.domain!,state:'preparing',sandbox_id:null,stop_requested:false}
    for(const file of [f.planFile,f.creationFile,f.receiptFile])fs.unlinkSync(path.join(input.plans,file))
    f.platform.containers.mockResolvedValue([])
    const before=structuredClone(input.source)
    if(claimed)await expect(readExecutionPoolPriorBootObjects(input)).rejects.toThrow('OUTCOME_UNKNOWN')
    else{
      const proof=await readExecutionPoolPriorBootObjects(input)
      expect(proof.not_dispatched).toHaveLength(1);verifyExecutionPoolPriorBootSavedPlans(input,proof)
    }
    expect(input.source).toEqual(before)
  })
  type Lifecycle = 'preparing'|'prepared'|'closed_before_acceptance'|'rejected_before_effect'|'rolled_back'|'retired'
  function lifecycle(kind:Lifecycle) {
    const f=fixture(true),input=pool(f),s=input.source.slots[0].source
    s.domain={...s.domain!,state:'preparing',sandbox_id:null,stop_requested:false}
    if(kind==='closed_before_acceptance')s.domain={...s.domain,state:'stopping',stop_requested:true}
    f.platform.containers.mockResolvedValue([]);f.platform.sandboxContainers.mockResolvedValue([])
    if(kind==='preparing'||kind==='prepared'){
      s.work_slot=null
      f.changeFile(f.creationFile,value=>{value.phase=kind});fs.unlinkSync(path.join(input.plans,f.receiptFile))
    }else if(kind==='retired'){
      s.lease=null;s.commitment=null;s.domain={...s.domain,sandbox_id:sandboxId,state:'stopped',stop_requested:true}
      s.work_slot={...s.work_slot!,lease:{...s.work_slot!.lease!,state:'sealed',resource_floor:{baseline_id:baselineId,
        lease_id:s.work_slot!.lease!.lease_id,identity:s.slot.identity,limit:s.slot.baseline.resources,memory_current_bytes:0}}}
      f.changeFile(f.creationFile,value=>{value.phase='retired'});fs.unlinkSync(path.join(input.plans,f.receiptFile))
    }else f.changeFile(f.receiptFile,value=>{
      value.state=kind;value.sandbox_id=kind==='rolled_back'?sandboxId:null
      value.reason_code=kind==='rolled_back'?'backend_create_rolled_back':kind==='rejected_before_effect'?'preflight_failed':null
    })
    return {f,input,s}
  }
  it.each(['preparing','prepared','closed_before_acceptance','rejected_before_effect','rolled_back','retired'] as const)(
    'rechecks the original positive %s lifecycle without dispatch, fake work metadata or another resource return',async kind=>{
      const {f,input,s}=lifecycle(kind),source=structuredClone(input.source),files=f.files()
      const proof=await readExecutionPoolPriorBootObjects(input)
      expect(proof.domains).toEqual([]);expect(proof.not_dispatched).toEqual([])
      expect(proof.settled).toHaveLength(1);expect(proof.settled[0]).toMatchObject({baseline_id:baselineId,source_boot_id:oldBoot,disposition:kind})
      expect(input.source).toEqual(source);expect(f.files()).toEqual(files);expect(f.platform.container).not.toHaveBeenCalled()
      expect(f.platform.sandboxContainers).toHaveBeenCalledTimes(kind==='rolled_back'||kind==='retired'?1:0)
      if(kind==='preparing'||kind==='prepared')expect(s.work_slot).toBeNull()
      for(const call of Object.values(f.platform))call.mockClear()
      verifyExecutionPoolPriorBootSavedPlans(input,proof)
      for(const call of Object.values(f.platform))expect(call).not.toHaveBeenCalled()
    })
  function lateCreation() {
    const f = fixture(true), input = pool(f), row = input.source.slots[0].source
    const domain = row.domain!, commitment = row.commitment!
    domain.sandbox_id = null
    domain.state = 'unknown'
    commitment.state = 'unknown'
    const records = { domains: [domain], leases: [row.lease!], slots: [row.work_slot!], commitments: [commitment] }
    return { f, input, records, read: (ids = [domainId]) => readExecutionPoolBootDomains(input, new Set(ids), records) }
  }

  it('uses a verified late creation only for the pool inventory and preserves the original SQL graph for settlement', async () => {
    const { f, input, records, read } = lateCreation(), before = structuredClone(records), files = f.files()
    const [observed] = read()
    expect(observed).toEqual({ ...before.domains[0], sandbox_id: sandboxId })
    const plan = new PrivateExecutionJournal<OpenSandboxExecutionPlan>(input.plans, f.planFile, 65536).initial
    const journal = new OpenSandboxCreationJournal(input.plans, plan)
    journal.verifyOriginalForBoot(observed, boot, coreId)
    expect(() => journal.verifyOriginalForBoot(records.domains[0], boot, coreId)).toThrow('OUTCOME_UNKNOWN')
    expect(read([])).toEqual(before.domains)
    const proof = await readExecutionPoolPriorBootObjects(input)
    expect(proof.domains[0].objects.domains[0].receipt.sandbox_id).toBe(sandboxId)
    expect(records).toEqual(before)
    expect(f.files()).toEqual(files)
  })

  it.each(['accepted', 'missing', 'wrong boot', 'wrong owner', 'foreign slot', 'duplicate lease', 'reserved', 'stopped', 'other sandbox owner'] as const)(
    'does not derive an unattached pool identity from %s', fault => {
      const { f, records, read } = lateCreation()
      if (fault === 'accepted') f.changeFile(f.receiptFile, r => { r.state = 'accepted';r.sandbox_id = null })
      if (fault === 'missing') fs.unlinkSync(path.join(f.input.plans, f.receiptFile))
      if (fault === 'wrong boot') records.leases[0].boot_id = previousBoot
      if (fault === 'wrong owner') records.leases[0].uid++
      if (fault === 'foreign slot') records.slots[0].lease!.lease_id = previousBoot
      if (fault === 'duplicate lease') records.leases.push(structuredClone(records.leases[0]))
      if (fault === 'reserved') records.commitments[0].state = 'reserved'
      if (fault === 'stopped') records.domains[0].state = 'stopped'
      if (fault === 'other sandbox owner') records.domains.push({ ...records.domains[0], domain_id: previousBoot, sandbox_id: sandboxId })
      const before = structuredClone(records), files = f.files()
      expect(() => read()).toThrow('OUTCOME_UNKNOWN')
      expect(records).toEqual(before)
      expect(f.files()).toEqual(files)
    })

  it('uses only the exact persisted created ID when the original SQL attachment reply was lost',async()=>{
    const f=fixture(true),input=pool(f);input.source.slots[0].source.domain!.sandbox_id=null
    const source=structuredClone(input.source),proof=await readExecutionPoolPriorBootObjects(input)
    expect(proof.domains[0].objects.domains[0].receipt.sandbox_id).toBe(sandboxId)
    expect(f.platform.sandboxContainers).toHaveBeenCalledWith(sandboxId);expect(input.source).toEqual(source)
    verifyExecutionPoolPriorBootSavedPlans(input,proof)
  })
  it('requires the original stop intent for a Root closed-before-acceptance receipt',async()=>{
    const {f,input,s}=lifecycle('closed_before_acceptance');s.domain!.stop_requested=false
    await expect(readExecutionPoolPriorBootObjects(input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.platform.containers).not.toHaveBeenCalled()
  })
  it.each(['complete','missing_receipt','wrong_floor','live_object'] as const)(
    'checks the original return before retirement window without treating missing C as exit: %s',async fault=>{
      const {f,input,s}=lifecycle('retired')
      f.changeFile(f.creationFile,value=>{value.phase='dispatching'})
      if(fault!=='missing_receipt'){
        const {version:_version,phase:_phase,...identity}=JSON.parse(fs.readFileSync(path.join(input.plans,f.creationFile),'utf8'))
        PrivateExecutionJournal.initialize(input.plans,f.receiptFile,{version:1,...identity,state:'created',sandbox_id:sandboxId,reason_code:null})
      }
      if(fault==='wrong_floor')s.work_slot!.lease!.resource_floor!.lease_id=operation
      if(fault==='live_object'){
        f.objects[0].State.Running=true
        f.platform.containers.mockResolvedValue([{Id:workId},{Id:auxiliaryId}])
        f.platform.sandboxContainers.mockResolvedValue([{Id:workId},{Id:auxiliaryId}])
      }
      if(fault==='complete'){
        const source=structuredClone(input.source),proof=await readExecutionPoolPriorBootObjects(input)
        expect(proof.domains).toEqual([]);expect(proof.settled[0].disposition).toBe('resources_returned')
        verifyExecutionPoolPriorBootSavedPlans(input,proof);expect(input.source).toEqual(source)
      }else await expect(readExecutionPoolPriorBootObjects(input)).rejects.toThrow('OUTCOME_UNKNOWN')
    })
  it.each(['domain_objects','sandbox_objects','held_C','missing_floor','missing_stage','accepted_receipt','new_plan'] as const)(
    'retains unknown for inconsistent already-retired metadata: %s',async fault=>{
      const {f,input,s}=lifecycle('retired')
      if(fault==='domain_objects')f.platform.containers.mockResolvedValue([{Id:workId}])
      if(fault==='sandbox_objects')f.platform.sandboxContainers.mockResolvedValue([{Id:auxiliaryId}])
      if(fault==='held_C')s.commitment={...f.source.commitments[0]}
      if(fault==='missing_floor')s.work_slot!.lease!.resource_floor=null
      if(fault==='missing_stage')fs.unlinkSync(path.join(input.plans,f.creationFile))
      if(fault==='accepted_receipt'){
        const value=JSON.parse(fs.readFileSync(path.join(input.plans,f.planFile),'utf8'))
        const receipt={version:1,domain_id:domainId,owner:value.owner,execution_id:value.execution_id,commitment_id:value.commitment_id,
          plan_sha256:hash(JSON.stringify(value)+'\n'),backend:{boot_id:oldBoot,core_id:coreId,server_pid:1701,server_start_ticks:'1729'},
          state:'accepted',sandbox_id:null,reason_code:null}
        PrivateExecutionJournal.initialize(input.plans,f.receiptFile,receipt)
      }
      if(fault==='new_plan')f.changeFile(f.planFile,value=>{value.workload_uid++})
      await expect(readExecutionPoolPriorBootObjects(input)).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.platform.container).not.toHaveBeenCalled()
    })
  it.each(['accepted','missing_stage','wrong_id','leftover','changed_receipt'] as const)(
    'does not infer a completed rollback or close from %s',async fault=>{
      const {f,input,s}=lifecycle('rolled_back')
      if(fault==='accepted')f.changeFile(f.receiptFile,value=>{value.state='accepted';value.reason_code='backend_outcome_unknown'})
      if(fault==='missing_stage')fs.unlinkSync(path.join(input.plans,f.creationFile))
      if(fault==='wrong_id')s.domain!.sandbox_id=operation
      if(fault==='leftover')f.platform.sandboxContainers.mockResolvedValue([{Id:workId}])
      if(fault==='changed_receipt'){
        const proof=await readExecutionPoolPriorBootObjects(input)
        f.changeFile(f.receiptFile,value=>{value.backend.server_start_ticks='1800'})
        expect(()=>verifyExecutionPoolPriorBootSavedPlans(input,proof)).toThrow('OUTCOME_UNKNOWN');return
      }
      await expect(readExecutionPoolPriorBootObjects(input)).rejects.toThrow('OUTCOME_UNKNOWN')
    })
  it.each([1, 2])('bounds full rechecks around a saved batch of %i domains while confirming every journal', async count => {
    const f = fixture(true)
    const groups = [f]
    const input = pool(f)
    if (count === 2) {
      const second = fixture(true, {
        domainId: '55555555-5555-4555-8555-555555555556', sandboxId: '66666666-6666-4666-8666-666666666667',
        commitmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', leaseId: '99999999-9999-4999-8999-999999999992',
        baselineId: '77777777-7777-4777-8777-777777777778', workId: '1'.repeat(64), auxiliaryId: '2'.repeat(64), slot: 2,
      })
      groups.push(second)
      input.source.slots.push(pool(second).source.slots[0])
      for (const file of [second.planFile, second.creationFile, second.receiptFile]) {
        fs.renameSync(path.join(second.input.plans, file), path.join(input.plans, file))
      }
    }
    f.inventory.object_ids = groups.flatMap(g => g.objects.map(o => o.Id)).sort()
    f.replaceInventory()
    const list = (group?: typeof f) => group!.objects.map(o => ({ Id: o.Id }))
    const platform = {
      containers: async (id: string) => list(groups.find(g => g.source.domains[0].domain_id === id)),
      sandboxContainers: async (id: string) => list(groups.find(g => g.source.domains[0].sandbox_id === id)),
      container: async (id: string) => groups.flatMap(g => g.objects).find(o => o.Id === id) ?? null,
      removeStoppedContainer: vi.fn(async (id: string) => {
        const objects = groups.find(g => g.objects.some(o => o.Id === id))!.objects
        objects.splice(objects.findIndex(o => o.Id === id), 1)
      }),
    }
    const request = { ...f.input, source: input.source, platform, assertCurrent: vi.fn(), assertMaterialCurrent: vi.fn() }
    const original = await readExecutionPoolPriorBootObjects(request)
    request.assertCurrent.mockClear()
    request.assertMaterialCurrent.mockClear()
    const confirmed = vi.spyOn(PrivateExecutionJournal.prototype, 'confirmDurable')
    try {
      verifyExecutionPoolPriorBootSavedPlans(request, original)
      expect(confirmed).toHaveBeenCalledTimes(6 * count)
      expect(request.assertCurrent).toHaveBeenCalledTimes(2)
      expect(request.assertMaterialCurrent.mock.calls.length).toBeGreaterThanOrEqual(6 * count)
      const targets = executionPoolPriorBootRemovalTargets({ ...request, original })
      const result = await removeExecutionPoolPriorBootObjects({ ...request, original, targets, persist: () => true })
      expect(result.every(t => t.state === 'absent')).toBe(true)
      expect(platform.removeStoppedContainer).toHaveBeenCalledTimes(2 * count)
      // Each pass reads the creation evidence and checks the saved plan, confirming three journals each time.
      const passes = confirmed.mock.calls.length / (6 * count)
      expect(request.assertCurrent).toHaveBeenCalledTimes(2 * passes)
    } finally { confirmed.mockRestore() }
  })

  async function removal() {
    const f=fixture(true),input=pool(f),original=await readExecutionPoolPriorBootObjects(input)
    const targets=executionPoolPriorBootRemovalTargets({...input,original}),remaining=new Map(f.objects.map(o=>[o.Id,o]))
    f.platform.containers.mockImplementation(async()=>[...remaining.keys()].map(Id=>({Id})))
    f.platform.sandboxContainers.mockImplementation(async()=>[...remaining.keys()].map(Id=>({Id})))
    f.platform.container.mockImplementation(async id=>remaining.get(id)??null)
    const removeStoppedContainer=vi.fn(async(id:string)=>{remaining.delete(id)})
    const file='pool-delete-intent.json',record={version:1,source:input.source,original,targets}
    PrivateExecutionJournal.initialize(input.plans,file,record)
    let journal=new PrivateExecutionJournal<typeof record>(input.plans,file,1048576)
    const active={value:true}
    const current=()=>{if(!active.value)throw new Error('original pool request expired')}
    const request={...input,original,targets,platform:{...f.platform,removeStoppedContainer},
      assertCurrent:current,assertMaterialCurrent:current,
      persist:(next:readonly typeof targets[number][])=>{journal.write({...record,targets:structuredClone([...next])});return true as const}}
    return {f,input,original,targets,remaining,request,removeStoppedContainer,active,
      reopen:()=>{journal=new PrivateExecutionJournal(input.plans,file,1048576);return journal.initial}}
  }
  it.each(['permission', 'source'] as const)('refuses a changed %s during a synchronous receipt check before any side effect', async fault => {
    const f = await removal(), persist = vi.fn(f.request.persist)
    let changed = false
    const request = { ...f.request, persist,
      assertMaterialCurrent: () => { changed = true; if (fault === 'permission') throw new Error('request expired') },
      assertCurrent: () => { if (fault === 'source' && changed) throw new Error('source changed') },
    }
    await expect(removeExecutionPoolPriorBootObjects(request)).rejects.toThrow(fault === 'source' ? 'source changed' : 'OUTCOME_UNKNOWN')
    expect(changed).toBe(true)
    expect(persist).not.toHaveBeenCalled()
    expect(f.removeStoppedContainer).not.toHaveBeenCalled()
  })
  it.each(['normal','lost_delete_ack'] as const)('removes only the two original full IDs with actual durable intent checkpoints: %s',async mode=>{
    const f=await removal(),source=structuredClone(f.input.source)
    if(mode==='lost_delete_ack')f.removeStoppedContainer.mockImplementation(async id=>{f.remaining.delete(id);throw new Error('lost original delete reply')})
    const result=await removeExecutionPoolPriorBootObjects(f.request)
    expect(result.every(t=>t.state==='absent')).toBe(true);expect(f.reopen().targets).toEqual(result)
    expect(f.removeStoppedContainer.mock.calls.map(c=>c[0])).toEqual([workId,auxiliaryId]);expect(f.input.source).toEqual(source)
  })
  it('resumes a persisted dispatch after deletion but before absence acknowledgment, without deleting the gone ID again',async()=>{
    const f=await removal(),persist=f.request.persist
    let fail=true
    f.request.persist=next=>{if(fail&&next.some(t=>t.state==='absent')){fail=false;throw new Error('writer exited before absence persistence')};return persist(next)}
    await expect(removeExecutionPoolPriorBootObjects(f.request)).rejects.toThrow('OUTCOME_UNKNOWN')
    const saved=f.reopen();expect(saved.targets[0].state).toBe('dispatching');expect(f.remaining.has(workId)).toBe(false)
    f.request.persist=persist
    const result=await removeExecutionPoolPriorBootObjects({...f.request,source:saved.source,original:saved.original,targets:saved.targets})
    expect(result.every(t=>t.state==='absent')).toBe(true)
    expect(f.removeStoppedContainer.mock.calls.map(c=>c[0])).toEqual([workId,auxiliaryId])
  })
  it.each(['running','new_object','expired','changed_plan','missing_before_dispatch','async_persist'] as const)(
    'keeps original targets and performs no deletion for %s',async fault=>{
      const f=await removal(),persist=f.request.persist
      if(fault==='running')f.f.objects[0].State.Running=true
      if(fault==='new_object')f.remaining.set('e'.repeat(64),{...f.f.objects[0],Id:'e'.repeat(64)})
      if(fault==='missing_before_dispatch')f.remaining.delete(workId)
      if(fault==='expired'||fault==='changed_plan')f.request.persist=next=>{
        const result=persist(next)
        if(fault==='expired')f.active.value=false
        else f.f.changeFile(f.f.planFile,value=>{value.workload_gid++})
        return result
      }
      if(fault==='async_persist')f.request.persist=(()=>Promise.reject(new Error('asynchronous persistence is forbidden'))) as any
      await expect(removeExecutionPoolPriorBootObjects(f.request)).rejects.toThrow(fault==='expired'?'original pool request expired':'OUTCOME_UNKNOWN')
      expect(f.removeStoppedContainer).not.toHaveBeenCalled()
    })
  it('rechecks a positive retired outcome before any final completion instead of accepting a late object',async()=>{
    const {f,input}=lifecycle('retired'),original=await readExecutionPoolPriorBootObjects(input)
    f.platform.containers.mockResolvedValue([{Id:workId}])
    const removeStoppedContainer=vi.fn(async()=>{})
    await expect(removeExecutionPoolPriorBootObjects({...input,original,targets:[],platform:{...f.platform,removeStoppedContainer},persist:()=>true})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(removeStoppedContainer).not.toHaveBeenCalled()
  })
  function neutral(f: ReturnType<typeof fixture>): Parameters<typeof readExecutionOriginalBackendObjects>[0] {
    return {...f.input,source:{source_boot_id:f.source.source_boot_id,instance_id:f.source.control.instance_id,uid:f.source.control.uid,
      subjects:f.source.domains.map(domain=>({domain,parent:f.source.work_slots.find(s=>s.lease?.domain_id===domain.domain_id)!.parent,
        resources:f.source.commitments.find(c=>c.commitment_id===domain.commitment_id)!.resources}))}}
  }
  it('observes identical original objects with no Core, control parent, commitment record or SQL geometry in the input',async()=>{
    const f=fixture(),input=neutral(f),files=f.files(),source=structuredClone(input.source)
    expect(input.source).not.toHaveProperty('control');expect(input.source).not.toHaveProperty('commitments')
    const actual=await readExecutionOriginalBackendObjects(input),legacy=await readExecutionPriorBootObjects(f.input)
    expect(actual).toEqual(legacy);expect(f.files()).toEqual(files);expect(input.source).toEqual(source)
    for(const call of Object.values(f.platform))call.mockClear()
    expect(verifyExecutionOriginalBackendSavedObjects(input,actual)).toBeUndefined()
    for(const call of Object.values(f.platform))expect(call).not.toHaveBeenCalled()
  })
  it.each(['domain','slot','resources','uid','boot'] as const)('refuses an inconsistent neutral %s before engine inspection',fault=>{
    const f=fixture(),input=neutral(f)
    if(fault==='domain')input.source.subjects[0].domain.owner.instance_id='0'.repeat(64)
    if(fault==='slot')input.source.subjects[0].parent.cgroup_path='/crabot.slice/different-parent.slice'
    if(fault==='resources')input.source.subjects[0].resources.memory_bytes++
    if(fault==='uid')input.source.uid++
    if(fault==='boot')input.source.source_boot_id=boot
    return expect(readExecutionOriginalBackendObjects(input)).rejects.toThrow('OUTCOME_UNKNOWN').then(()=>{
      for(const call of Object.values(f.platform))expect(call).not.toHaveBeenCalled()
    })
  })
  it.each(['duplicate','capacity'] as const)('refuses %s original subjects before querying the engine',fault=>{
    const f=fixture(),input=neutral(f),subject=input.source.subjects[0]
    input.source.subjects=Array.from({length:fault==='duplicate'?2:202},()=>structuredClone(subject))
    return expect(readExecutionOriginalBackendObjects(input)).rejects.toThrow('OUTCOME_UNKNOWN').then(()=>{
      for(const call of Object.values(f.platform))expect(call).not.toHaveBeenCalled()
    })
  })
  it('proves both original stopped roles even when their boot predates the previous shared boot', async () => {
    const f = fixture(), files = f.files(), source = structuredClone(f.source), objects = structuredClone(f.objects)
    const proof = await readExecutionPriorBootObjects(f.input)
    expect(proof.boot_inventory_sha256).toBe(f.input.inventory_sha256)
    expect(proof.domains).toHaveLength(1)
    expect(proof.domains[0].creation).toMatchObject({ phase: 'dispatching', backend: { boot_id: oldBoot } })
    expect(proof.domains[0].receipt).toMatchObject({ state: 'created', sandbox_id: sandboxId })
    expect(proof.domains[0].objects.map(row => row.id)).toEqual([workId, auxiliaryId])
    expect(f.files()).toEqual(files);expect(f.source).toEqual(source);expect(f.objects).toEqual(objects)
    expect(proof).not.toHaveProperty('settled');expect(proof).not.toHaveProperty('exit_verified')
    expect(JSON.parse(JSON.stringify(proof))).toEqual(proof)
  })

  it('omits engine environments, arbitrary labels, errors and the original plan request from proof', async () => {
    const proof = JSON.stringify(await readExecutionPriorBootObjects(fixture().input))
    for (const secret of ['private-plan-token', 'private-engine-env', 'private-label', 'private-engine-error', 'request_json', 'Config']) {
      expect(proof).not.toContain(secret)
    }
  })

  it.each(['hash', 'boot', 'operation', 'profile', 'duplicate', 'unsorted', 'capacity', 'short_id', 'extra_key', 'missing_target', 'oversized'] as const)(
    'rejects untrusted boot inventory: %s before engine queries', async issue => {
      const f = fixture()
      if (issue === 'boot') f.inventory.binding.boot_id = oldBoot
      if (issue === 'operation') f.inventory.operation_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      if (issue === 'profile') f.inventory.binding.profile_sha256 = '0'.repeat(64)
      if (issue === 'duplicate') f.inventory.object_ids.push(workId)
      if (issue === 'unsorted') f.inventory.object_ids.reverse()
      if (issue === 'capacity') f.inventory.object_ids = Array.from({ length: 12673 }, (_value, index) => index.toString(16).padStart(64, '0'))
      if (issue === 'short_id') f.inventory.object_ids[0] = workId.slice(0, 12)
      if (issue === 'extra_key') Object.assign(f.inventory, { prepared: true })
      if (issue === 'missing_target') f.inventory.object_ids.shift()
      f.replaceInventory()
      if (issue === 'hash') f.input.inventory_sha256 = '0'.repeat(64)
      if (issue === 'oversized') { f.input.inventory = Buffer.alloc(1048577);f.input.inventory_sha256 = hash(f.input.inventory) }
      await expect(readExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.platform.container).not.toHaveBeenCalled()
      if (issue !== 'missing_target') expect(f.platform.containers).not.toHaveBeenCalled()
    })

  it.each(['uid', 'gid', 'source_boot', 'creation_core', 'creation_phase', 'receipt_boot', 'receipt_state', 'receipt_sandbox', 'plan'] as const)(
    'refuses mismatched original %s without changing files or querying the engine', async issue => {
      const f = fixture()
      if (issue === 'uid') f.input.account.uid++
      if (issue === 'gid') f.input.account.gid++
      if (issue === 'source_boot') f.changeFile(f.creationFile, value => { value.backend.boot_id = previousBoot })
      if (issue === 'creation_core') f.changeFile(f.creationFile, value => { value.backend.core_id = '0'.repeat(64) })
      if (issue === 'creation_phase') f.changeFile(f.creationFile, value => { value.phase = 'prepared' })
      if (issue === 'receipt_boot') f.changeFile(f.receiptFile, value => { value.backend.boot_id = previousBoot })
      if (issue === 'receipt_state') f.changeFile(f.receiptFile, value => { value.state = 'accepted' })
      if (issue === 'receipt_sandbox') f.changeFile(f.receiptFile, value => { value.sandbox_id = operation })
      if (issue === 'plan') f.changeFile(f.planFile, value => { value.roles.work.memory_bytes++ })
      const before = f.files()
      await expect(readExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.files()).toEqual(before);expect(f.platform.containers).not.toHaveBeenCalled()
    })

  it('does not accept missing creation receipt or inspect 404 as an exit proof', async () => {
    const missingReceipt = fixture()
    fs.unlinkSync(path.join(missingReceipt.input.plans, missingReceipt.receiptFile))
    await expect(readExecutionPriorBootObjects(missingReceipt.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(missingReceipt.platform.container).not.toHaveBeenCalled()
    const missingObject = fixture();missingObject.platform.container.mockResolvedValueOnce(null)
    await expect(readExecutionPriorBootObjects(missingObject.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(missingObject.platform.container).toHaveBeenCalledTimes(1)
  })

  it.each(['version', 'extra_key', 'unlimited_work', 'excess_cpu'] as const)(
    'requires supported bounded plan semantics even when original receipt hashes match: %s', async issue => {
      const f = fixture()
      f.changeFile(f.planFile, value => {
        if (issue === 'version') value.version = 2
        if (issue === 'extra_key') value.unknown = true
        if (issue === 'unlimited_work') { value.roles.work.memory_bytes = 0;value.roles.auxiliary.memory_bytes = 2097152 }
        if (issue === 'excess_cpu') value.roles.work.nano_cpus = 1000000000
      })
      const sha = hash(fs.readFileSync(path.join(f.input.plans, f.planFile)))
      for (const file of [f.creationFile, f.receiptFile]) f.changeFile(file, value => { value.plan_sha256 = sha })
      for (const object of f.objects) object.Config.Labels['crabot.plan_sha256'] = sha
      await expect(readExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.platform.containers).not.toHaveBeenCalled()
    })

  it.each(['missing_role', 'duplicate_id', 'short_id', 'different_lists', 'duplicate_role'] as const)(
    'rejects incomplete or conflicting original engine listings: %s', async issue => {
      const f = fixture()
      if (issue === 'missing_role') f.platform.containers.mockResolvedValueOnce([{ Id: workId }])
      if (issue === 'duplicate_id') f.platform.containers.mockResolvedValueOnce([{ Id: workId }, { Id: workId }])
      if (issue === 'short_id') f.platform.containers.mockResolvedValueOnce([{ Id: workId.slice(0, 12) }, { Id: auxiliaryId }])
      if (issue === 'different_lists') f.platform.sandboxContainers.mockResolvedValueOnce([{ Id: workId }, { Id: 'e'.repeat(64) }])
      if (issue === 'duplicate_role') {
        Object.assign(f.objects[1].Config.Labels, f.objects[0].Config.Labels)
        delete f.objects[1].Config.Labels['opensandbox.io/egress-sidecar-for']
      }
      await expect(readExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    })

  it.each(['running', 'pid', 'paused', 'restarting', 'dead', 'status', 'missing_flag', 'restart_policy', 'restart_count',
    'privileged', 'cgroup', 'memory', 'swap', 'cpu', 'pids', 'image', 'plan', 'runtime', 'inspect_id', 'user', 'missing_user'] as const)(
    'rejects unsafe or foreign inspect fact: %s and preserves the original input', async issue => {
      const f = fixture(), object = f.objects[0]
      if (issue === 'running') object.State.Running = true
      if (issue === 'pid') object.State.Pid = 17
      if (issue === 'paused') object.State.Paused = true
      if (issue === 'restarting') object.State.Restarting = true
      if (issue === 'dead') object.State.Dead = true
      if (issue === 'status') object.State.Status = 'removing'
      if (issue === 'missing_flag') delete (object.State as Partial<typeof object.State>).Paused
      if (issue === 'restart_policy') object.HostConfig.RestartPolicy.Name = 'always'
      if (issue === 'restart_count') object.HostConfig.RestartPolicy.MaximumRetryCount = 1
      if (issue === 'privileged') object.HostConfig.Privileged = true
      if (issue === 'cgroup') object.HostConfig.CgroupParent = 'unrelated.slice'
      if (issue === 'memory') object.HostConfig.Memory++
      if (issue === 'swap') object.HostConfig.MemorySwap++
      if (issue === 'cpu') object.HostConfig.NanoCpus++
      if (issue === 'pids') object.HostConfig.PidsLimit++
      if (issue === 'image') object.Image = 'sha256:' + '0'.repeat(64)
      if (issue === 'plan') object.Config.Labels['crabot.plan_sha256'] = '0'.repeat(64)
      if (issue === 'runtime') object.Config.Labels['crabot.runtime_id'] = 'replacement-runtime'
      if (issue === 'inspect_id') object.Id = 'e'.repeat(64)
      if (issue === 'user') object.Config.User = '0:0'
      if (issue === 'missing_user') delete (object.Config as Partial<typeof object.Config>).User
      const before = structuredClone(f.source)
      await expect(readExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.source).toEqual(before)
    })

  it.each(['domain', 'sandbox', 'inspect'] as const)('stops further queries when the original authority expires after %s', async stage => {
    const f = fixture();let current = true
    f.input.assertCurrent = () => { if (!current) throw new Error('original-authority-expired') }
    const expire = async () => { current = false;return [{ Id: workId }, { Id: auxiliaryId }] }
    if (stage === 'domain') f.platform.containers.mockImplementationOnce(expire)
    if (stage === 'sandbox') f.platform.sandboxContainers.mockImplementationOnce(expire)
    if (stage === 'inspect') f.platform.container.mockImplementationOnce(async () => { current = false;return f.objects[0] })
    await expect(readExecutionPriorBootObjects(f.input)).rejects.toThrow('original-authority-expired')
    if (stage === 'domain') expect(f.platform.sandboxContainers).not.toHaveBeenCalled()
    expect(f.platform.container).toHaveBeenCalledTimes(stage === 'inspect' ? 1 : 0)
  })

  it.each(['planFile', 'creationFile', 'receiptFile'] as const)('refuses a changed original %s during engine inspection', async file => {
    const f = fixture()
    f.platform.container.mockImplementationOnce(async () => {
      f.changeFile(f[file], value => { value.external_change = true });return f.objects[0]
    })
    await expect(readExecutionPriorBootObjects(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
  })

  it('revalidates the saved original proof against private plans without pretending to make a current engine observation', async () => {
    const f = fixture(), proof = await readExecutionPriorBootObjects(f.input), files = f.files()
    for (const call of Object.values(f.platform)) call.mockClear()
    f.platform.container.mockResolvedValue(null)
    expect(verifyExecutionPriorBootSavedObjects(f.input, proof)).toBeUndefined()
    for (const call of Object.values(f.platform)) expect(call).not.toHaveBeenCalled()
    expect(f.files()).toEqual(files)
  })

  it.each(['planFile', 'creationFile', 'receiptFile'] as const)('refuses a changed original %s when resuming a saved proof', async file => {
    const f = fixture(), proof = await readExecutionPriorBootObjects(f.input)
    f.changeFile(f[file], value => { value.external_change = true })
    expect(() => verifyExecutionPriorBootSavedObjects(f.input, proof)).toThrow('OUTCOME_UNKNOWN')
  })

  it.each(['inventory', 'domain', 'receipt', 'limits', 'object_hash', 'user', 'image', 'missing_role', 'creation'] as const)(
    'refuses a conflicting saved original proof: %s', async issue => {
      const f = fixture(), proof = await readExecutionPriorBootObjects(f.input), domain = proof.domains[0]
      if (issue === 'inventory') proof.boot_inventory_sha256 = 'e'.repeat(64)
      if (issue === 'domain') domain.domain_id = sandboxId
      if (issue === 'receipt') domain.receipt.sandbox_id = domainId
      if (issue === 'limits') domain.limits.work.memory_bytes++
      if (issue === 'object_hash') domain.objects_sha256 = 'e'.repeat(64)
      if (issue === 'user') domain.objects[0].user = '0:0'
      if (issue === 'image') domain.objects[0].image = 'sha256:' + 'e'.repeat(64)
      if (issue === 'missing_role') domain.objects.pop()
      if (issue === 'creation') domain.creation.backend.boot_id = previousBoot
      expect(() => verifyExecutionPriorBootSavedObjects(f.input, proof)).toThrow('OUTCOME_UNKNOWN')
    })
})
