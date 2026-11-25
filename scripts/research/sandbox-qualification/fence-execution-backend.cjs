// Explicit administrator maintenance of this disposable fixture only; no business replay.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{execFileSync}=require('node:child_process'),{createHash}=require('node:crypto')
const root='/var/lib/crabot-qualification',fixture=path.dirname(__filename),state=fixture+'/state'
const native=require(fixture+'/native.node'),load=name=>require(fixture+'/bridge/'+name+'.js')
const command=args=>execFileSync('/usr/bin/systemctl',args,{encoding:'utf8',timeout:10000,maxBuffer:16384}).trim()
function status(unit){
  try{return command(['show',unit,'--property=MainPID','--property=ActiveState','--property=LoadState'])}
  catch(error){const text=String(error.stdout||'');if(error.status===1&&text.includes('LoadState=not-found')&&text.includes('MainPID=0')&&text.includes('ActiveState=inactive'))return text;throw error}
}
async function main(){
  assert.equal(process.getuid(),0);assert.equal(fixture,root+'/execution-backend-20261125')
  assert.equal(fs.readFileSync(root+'/.guest-authorization','utf8'),'crabot-sandbox-qualification-phase1\n'+fs.readFileSync('/etc/machine-id','utf8').trim()+'\n')
  const prepared=JSON.parse(fs.readFileSync(state+'/prepared.json','utf8'))
  assert.equal(prepared.boot,fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim())
  const units=['cqbackend20261125-server.service','cqbackend20261125-engine.service','cqbackend20261125-network.service']
  assert.deepEqual([...prepared.units].sort(),[...units].sort())
  for(const unit of units){const value=status(unit);if(!value.includes('MainPID=0')||!value.includes('ActiveState=inactive'))command(['stop',unit])}
  for(const unit of units){const value=status(unit);assert(value.includes('MainPID=0')&&value.includes('ActiveState=inactive'))}
  const infrastructure='/sys/fs/cgroup/cqbackend20261125.slice/cqbackend20261125-infrastructure.slice'
  assert(fs.readFileSync(infrastructure+'/cgroup.events','utf8').split('\n').includes('populated 0'),'Original creator tree still populated')
  const config=JSON.parse(fs.readFileSync(state+'/fixture.json','utf8')),capacity={memory_bytes:1536*1024*1024,pids:512}
  const instance=uid=>createHash('sha256').update(String(uid)+'\0'+state+'/user-'+uid).digest('hex')
  const {DurableExecutionResourceLedger}=load('durable-execution-resource-ledger'),{DurableExecutionDomainRegistry}=load('durable-execution-domain-registry')
  const {LinuxExecutionResources}=load('execution-linux-resources'),{ExecutionOpenSandboxClient}=load('execution-opensandbox-client'),{LinuxExecutionObserver}=load('execution-linux-observer')
  const ledger=new DurableExecutionResourceLedger(state,capacity,new Map([62001,62002].map(uid=>[instance(uid),capacity])),1048576)
  const domains=new DurableExecutionDomainRegistry(state,ledger,1048576)
  const platform=new ExecutionOpenSandboxClient({port:18011,apiKey:config.api_key,engineSocket:root+'/docker.sock',timeoutMs:1000,maxResponseBytes:65536,maxRequests:1})
  const resources=new LinuxExecutionResources({runtime_directory:'/run/cq-backend-domains-20261125',image:config.image,arch:'arm64'}, {account:()=>undefined,profile:()=>undefined},platform,native)
  const observer=new LinuxExecutionObserver(platform,native,()=>[],()=>{})
  const before=ledger.used(),results=[]
  for(const record of domains.snapshot().domains){
    if(record.state==='stopped')continue
    const plan=JSON.parse(fs.readFileSync(state+'/plans/domain-'+record.domain_id+'.json','utf8'))
    let evidence=await observer.inspect(record,plan,[])
    assert.equal(evidence.state,'stopped');assert(evidence.ownership_verified)
    // Both original creators have been fenced, and the actual original trees are empty.
    await resources.dispose(record,plan)
    evidence=await observer.inspect(record,plan,[])
    const stopped=domains.confirmStopped({...evidence,creation_settled:true})
    await resources.retire(stopped,plan)
    results.push({domain_id:record.domain_id,state:stopped.state})
  }
  platform.close()
  assert.equal(ledger.used().memory_bytes,0);assert.equal(ledger.used().pids,0)
  const report={scope:'explicit_disposable_maintenance_fence',boot:prepared.boot,original_creators_stopped:true,original_trees_empty:true,
    temporary_mounts_removed_before_durable_stopped:true,kernel_anchors_retired_after_durable_return:true,before,after:ledger.used(),domains:results}
  fs.writeFileSync(state+'/maintenance-fence-report.json',JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})
  console.log(JSON.stringify({fenced:true,domains:results.length,held:ledger.used()}))
}
void main().catch(error=>{process.stderr.write(JSON.stringify({fenced:false,code:error.code||error.message})+'\n');process.exitCode=1})
