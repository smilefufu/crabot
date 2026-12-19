// Disposable VM integration fixture. This is not the production Core/service entrypoint.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const {spawn}=require('node:child_process'),{createHash}=require('node:crypto'),readline=require('node:readline')
const root='/var/lib/crabot-qualification',fixture=path.dirname(__filename),state=path.join(fixture,'state')
const native=require(path.join(fixture,'native.node')),moduleAt=name=>require(path.join(fixture,'core',name+'.js'))
const control='/run/cqplat-control-20261126h',runtime='/run/cqplat-domains-20261126h'
const limits={inFlight:4,frameBytes:65536,pendingBytes:131080,requestMs:45000}

function guard(){assert.equal(process.platform,'linux');assert.equal(fs.readFileSync(root+'/.guest-authorization','utf8'),'crabot-sandbox-qualification-phase1\n'+fs.readFileSync('/etc/machine-id','utf8').trim()+'\n');assert.equal(fixture,root+'/platform-runtime-20261126h')}
async function actor() {
  let client=await moduleAt('execution-control-client').connectExecutionControl(control,native.inspectPeerCredentials,limits)
  const lines=readline.createInterface({input:process.stdin,crlfDelay:Infinity});let domain,sequence=0,offset=0
  const call=command=>client.call(command)
  const output=async marker=>{
    let content='';const until=Date.now()+10000
    while(Date.now()<until) {
      const result=await call({method:'read_output',domain_id:domain,offset,max_bytes:32768});offset=result.next_offset
      for(const chunk of result.chunks)content+=Buffer.from(chunk.data_base64,'base64').toString('utf8')
      if(content.includes(marker))return content
      await new Promise(resolve=>setTimeout(resolve,40))
    }
    throw new Error('OUTPUT_NOT_OBSERVED')
  }
  try {
    for await(const line of lines) {
      try {
        assert(line.length<2048);const command=JSON.parse(line);let result
        if(command.action==='reconnect') {
          client.close();client=await moduleAt('execution-control-client').connectExecutionControl(control,native.inspectPeerCredentials,limits)
          result={fresh_connection_same_actor:true}
        }else if(command.action==='create') {
          const created=await call({method:'create_domain',execution_id:'fixture-work',profile_id:'fixture',workspace_id:'default'})
          assert.equal(created.state,'ready');domain=created.domain_id
          const launch=moduleAt('execution-workload').encodeExecutionWorkloadRequest({version:1,argv:['/bin/bash','--noprofile','--norc','-s'],cwd:'/workspace',env:{}})
          await call({method:'write_input',domain_id:domain,input_sequence:++sequence,data_base64:launch.toString('base64')})
          const script="id -u; id -g; /usr/local/bin/python3 -c 'import pwd,grp,os; assert pwd.getpwuid(os.getuid()).pw_name == \"crabot\"; assert grp.getgrgid(os.getgid()).gr_name == \"crabot\"; print(\"NATIVE_IDENTITY_MARKER\")' && printf 'human-visible-result\\n' > /workspace/result.txt && printf 'READY_MARKER\\n'\n"
          await call({method:'write_input',domain_id:domain,input_sequence:++sequence,data_base64:Buffer.from(script).toString('base64')})
          const text=await output('READY_MARKER');assert(text.includes(String(process.getuid()))&&text.includes('NATIVE_IDENTITY_MARKER'))
          result={domain_id:domain,identity_and_output:true}
        }else if(command.action==='network') {
          assert(Array.isArray(command.targets)&&command.targets.length<=12)
          const program='import socket,json\ntargets='+JSON.stringify(command.targets).replace(/true/g,'True').replace(/false/g,'False')+'\nfor host,port,expected in targets:\n s=socket.socket(); s.settimeout(0.6)\n try:\n  s.connect((host,port)); actual=True\n except OSError: actual=False\n finally: s.close()\n assert actual==expected,(host,port,actual,expected)\nprint("NETWORK_PROBE_OK")\n'
          const script="/usr/local/bin/python3 -c 'import base64; exec(base64.b64decode(\""+Buffer.from(program).toString('base64')+"\"))' && printf 'NETWORK_COMPLETE_MARKER\\n'\n"
          await call({method:'write_input',domain_id:domain,input_sequence:++sequence,data_base64:Buffer.from(script).toString('base64')})
          assert((await output('NETWORK_COMPLETE_MARKER')).includes('NETWORK_PROBE_OK'))
          result={private_management_and_cross_container_ports_blocked:true}
        }else if(command.action==='host_ports') {
          for(const port of command.ports) {
            assert(Number.isInteger(port)&&port>1024&&port<=65535)
            const reachable=await new Promise(resolve=>{const socket=require('node:net').connect({host:'127.0.0.1',port});const finish=value=>{socket.destroy();resolve(value)};socket.setTimeout(600,()=>finish(false));socket.once('connect',()=>finish(true));socket.once('error',()=>finish(false))})
            assert.equal(reachable,false)
          }
          result={host_cannot_reach_published_execd_ports:true}
        }else if(command.action==='cross') {
          for(const method of ['get_domain','stop_domain','read_output','write_input']) {
            const request={method,domain_id:command.domain_id}
            if(method==='read_output')Object.assign(request,{offset:0,max_bytes:32})
            if(method==='write_input')Object.assign(request,{input_sequence:1,data_base64:'eA=='})
            await assert.rejects(call(request),{code:'UNAUTHORIZED'})
          }
          result={four_cross_user_operations_rejected:true}
        }else if(command.action==='background') {
          const daemon='import os,time; marker="CQ_DOUBLEFORK_MARKER"; p=os.fork(); os._exit(0) if p else None; os.setsid(); p=os.fork(); os._exit(0) if p else None; open("/workspace/bg.pid","w").write(str(os.getpid())); time.sleep(45)'
          const script="rm -f /workspace/bg.pid\nsetsid /usr/local/bin/python3 -c '"+daemon+"' </dev/null >/dev/null 2>&1 &\nwhile [ ! -s /workspace/bg.pid ]; do sleep 0.05; done\nprintf 'BACKGROUND_MARKER\\n'\n"
          await call({method:'write_input',domain_id:domain,input_sequence:++sequence,data_base64:Buffer.from(script).toString('base64')});await output('BACKGROUND_MARKER')
          result={background_started:true}
        }else if(command.action==='human_edit') {
          const file=path.join(fixture,'workspaces',String(process.getuid()),'work/result.txt')
          assert.equal(fs.readFileSync(file,'utf8'),'human-visible-result\n')
          fs.appendFileSync(file,'human-edit\n')
          await call({method:'write_input',domain_id:domain,input_sequence:++sequence,data_base64:Buffer.from("cat /workspace/result.txt; printf 'HUMAN_EDIT_READ\\n'\n").toString('base64')})
          assert((await output('HUMAN_EDIT_READ')).includes('human-edit'))
          assert.throws(()=>fs.readFileSync(path.join(state,'fixture.json')),{code:'EACCES'})
          result={host_uid_reads_edits_agent_reads_back:true,platform_key_inaccessible:true}
        }else if(command.action==='continue') {
          await call({method:'write_input',domain_id:domain,input_sequence:++sequence,data_base64:Buffer.from("printf 'BROTHER_CONTINUES\\n'\n").toString('base64')});await output('BROTHER_CONTINUES')
          result={brother_continues:true}
        }else if(command.action==='stop') {
          result=await call({method:'stop_domain',domain_id:domain});assert.equal(result.state,'stopped')
        }else throw new Error('UNKNOWN_FIXTURE_ACTION')
        process.stdout.write(JSON.stringify({ok:true,result})+'\n')
      }catch(error){process.stdout.write(JSON.stringify({ok:false,code:error.code||error.message||'FIXTURE_FAILED'})+'\n')}
    }
  }finally{client.close()}
}

async function main() {
  guard();assert.equal(process.getuid(),0)
  const {ExecutionControlAuthority}=moduleAt('execution-control-authority'),{ExecutionControlServer}=moduleAt('execution-control-server')
  const {ExecutionControlDispatch}=moduleAt('execution-control-dispatch'),{listenExecutionControl}=moduleAt('execution-control-listener')
  const {ExecutionOpenSandboxClient}=moduleAt('execution-opensandbox-client'),{LinuxExecutionResources}=moduleAt('execution-linux-resources')
  const {ExecutionOpenSandboxBackend}=moduleAt('execution-opensandbox-backend'),{ExecutionDomainCoordinator}=moduleAt('execution-domain-coordinator')
  const {DurableExecutionResourceLedger}=moduleAt('durable-execution-resource-ledger'),{DurableExecutionDomainRegistry}=moduleAt('durable-execution-domain-registry')
  const {ExecutionResourceAdmission}=moduleAt('execution-resource-admission')
  const config=JSON.parse(fs.readFileSync(state+'/fixture.json','utf8')),boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()
  const accounts=[62001,62002].map(uid=>({uid,data_dir:state+'/user-'+uid,enabled:true}))
  const instance=uid=>createHash('sha256').update(String(uid)+'\0'+state+'/user-'+uid).digest('hex')
  const baselines=config.slots.map(slot=>({baseline_id:slot.baseline_id,instance_id:slot.instance_id,resources:{memory_bytes:slot.parent.memory_bytes,pids:slot.parent.pids}}))
  const capacity={memory_bytes:1296*1024*1024,pids:386},instanceLimits=new Map(accounts.map(value=>[instance(value.uid),capacity]))
  DurableExecutionResourceLedger.initialize(state,baselines);DurableExecutionDomainRegistry.initialize(state)
  const ledger=new DurableExecutionResourceLedger(state,capacity,instanceLimits,1048576,baselines),domains=new DurableExecutionDomainRegistry(state,ledger,1048576)
  const admission=new ExecutionResourceAdmission(ledger,8,4)
  const platform=new ExecutionOpenSandboxClient({port:18011,apiKey:config.api_key,engineSocket:fixture+'/engine.sock',timeoutMs:30000,maxResponseBytes:1048576,maxRequests:8})
  const platformCalls={create:0,delete:0}
  for(const [name,kind]of [['createSandbox','create'],['deleteSandbox','delete']]){const original=platform[name].bind(platform);platform[name]=async(...args)=>{platformCalls[kind]++;return original(...args)}}
  const resourceAccounts=new Map(accounts.map(({uid})=>[instance(uid),{uid,gid:uid,parent:config.parents[String(uid)],workspaces:new Map([['default',config.workspaces[String(uid)]]])}]))
  const {LinuxExecutionSlots}=moduleAt('execution-linux-slots'),{LinuxExecutionResourceSupervisor}=moduleAt('execution-linux-resource-supervisor')
  LinuxExecutionSlots.initialize(state,config.slots)
  const slots=new LinuxExecutionSlots(state,ledger,config.slots,65536)
  const supervisor=new LinuxExecutionResourceSupervisor(state,slots,config.helper_policy)
  const resources=new LinuxExecutionResources({runtime_directory:runtime,image:config.image,arch:'arm64'},
    {account:id=>resourceAccounts.get(id),profile:id=>id==='fixture'?{work:{memory_bytes:512*1024*1024,nano_cpus:1000000000,pids:128},
      auxiliary:{memory_bytes:128*1024*1024,nano_cpus:250000000,pids:64},disk_bytes:256*1024*1024,runtime_bytes:64*1024*1024}:undefined},platform,native,slots,supervisor)
  const unknown=record=>{const current=domains.snapshot().domains.find(value=>value.domain_id===record.domain_id);if(current&&current.state!=='stopped')domains.markUnknown(current)}
  const backend=new ExecutionOpenSandboxBackend(state+'/plans',platform,resources,unknown)
  // This fixture qualifies the assembled backend. Full installed-Core birth/readiness is a separate acceptance item.
  const coordinator=new ExecutionDomainCoordinator(ledger,domains,admission,backend,async()=>({state:'ready',reason_codes:[]}),10000)
  // Test producer birth only; this is not the installed root-managed Core controller.
  const births=new Map()
  const authority=new ExecutionControlAuthority(native,()=>accounts,process.execPath,__filename,boot,peer=>{const birth=births.get(peer.pid);return !!birth&&peer.parent===process.pid&&peer.started===birth.started&&peer.owner===birth.owner})
  process.umask(0o077) // The public descriptor must remain readable without exposing root-private state.
  const service=await listenExecutionControl(control,native,generation=>new ExecutionControlServer(generation,authority,native.inspectPeer,new ExecutionControlDispatch(coordinator),
    {...limits,connections:8,connectionsPerUid:4,inFlightPerUid:4,inFlightPerConnection:4,idleMs:60000,requestsPerSecond:120,requestsPerUidSecond:60}))
  const actors=[],report={scope:'fixed_slot_backend_private_management_network_not_full_crabot',boot,checks:[],domains:[]}
  const check=(name,value)=>{assert(value,name);report.checks.push(name)}
  function start(uid) {
    const child=spawn('/usr/bin/nsenter',['--net=/proc/1/ns/net','--','/usr/bin/setpriv','--reuid='+uid,'--regid='+uid,'--clear-groups',process.execPath,__filename],{env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',CQ_BACKEND_ACTOR:'1'},stdio:['pipe','pipe','pipe']})
    const identity=native.inspectProcess(child.pid);assert(identity);births.set(child.pid,{started:identity.started,owner:String(uid)})
    actors.push(child);const replies=readline.createInterface({input:child.stdout}),queue=[];let failure=''
    child.stderr.on('data',bytes=>{if(failure.length<2048)failure+=bytes.toString('utf8').slice(0,2048-failure.length)})
    replies.on('line',line=>{const waiter=queue.shift();if(waiter)waiter(JSON.parse(line))})
    child.on('error',()=>{for(const waiter of queue.splice(0))waiter({ok:false,code:'FIXTURE_ACTOR_SPAWN_FAILED'})})
    child.on('exit',()=>{births.delete(child.pid);for(const waiter of queue.splice(0))waiter({ok:false,code:'FIXTURE_ACTOR_EXIT:'+failure.slice(0,256)})})
    const request=message=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('FIXTURE_ACTOR_TIMEOUT')),50000)
      queue.push(value=>{clearTimeout(timer);if(value.ok)resolve(value.result);else reject(new Error(String(value.code)))})
      child.stdin.write(JSON.stringify(message)+'\n')
    })
    return {child,request}
  }
  async function stopAndRepair(actor,id,onPending) {
    try{return await actor.request({action:'stop'})}
    catch(error){
      if(error.message!=='OUTCOME_UNKNOWN')throw error
      const record=domains.snapshot().domains.find(value=>value.domain_id===id)
      assert.equal(record.state,'stopped')
      assert(!ledger.snapshot().commitments.some(value=>value.commitment_id===record.commitment_id))
      const slot=slots.lookup(record);assert(slot&&slot.lease.resource_floor)
      if(onPending)await onPending()
      const started=Date.now(),deadline=started+90000;let nextSample=0,nextHeartbeat=Date.now()+10000
      for(;;){
        const fields=Object.fromEntries(fs.readFileSync('/sys/fs/cgroup'+slot.parent.cgroup_path+'/cgroup.stat','utf8').trim().split('\n').map(line=>line.split(' ')))
        if(Date.now()>=nextSample){(report.retirement_observations??=[]).push({domain_id:id,elapsed_ms:Date.now()-started,dying:Number(fields.nr_dying_descendants),memory_bytes:Number(fs.readFileSync('/sys/fs/cgroup'+slot.parent.cgroup_path+'/memory.current','utf8'))});nextSample=Date.now()+1000}
        if(fields.nr_descendants==='0'&&fields.nr_dying_descendants==='0')break
        if(onPending&&Date.now()>=nextHeartbeat){await onPending();nextHeartbeat=Date.now()+10000}
        assert(Date.now()<deadline,'original controller retirement did not settle');await new Promise(resolve=>setTimeout(resolve,50))
      }
      ;(report.explicit_terminal_repairs??=[]).push({domain_id:id,stopped_and_C_returned_before_retry:true,observed_retirement_wait_ms:Date.now()-started})
      assert((await actor.request({action:'reconnect'})).fresh_connection_same_actor)
      return actor.request({action:'stop'})
    }
  }
  let failed
  try {
    const a=start(62001),b=start(62002),first=await a.request({action:'create'}),second=await b.request({action:'create'})
    check('two_actual_domains_and_native_uids',first.identity_and_output&&second.identity_and_output&&first.domain_id!==second.domain_id)
    check('both_peak_commitments_held',ledger.used().memory_bytes===1296*1024*1024&&ledger.used().pids===386)
    const foreign=[],published=[]
    for(const summary of await platform.containers(first.domain_id)) {
      const detail=await platform.container(summary.Id)
      for(const value of Object.values(detail.NetworkSettings.Networks))if(value.IPAddress)foreign.push(value.IPAddress)
      for(const binding of detail.NetworkSettings.Ports?.['44772/tcp']??[]){assert.equal(binding.HostIp,'127.0.0.1');published.push(Number(binding.HostPort))}
    }
    assert.equal(published.length,1);const publishedPort=published[0]
    check('host_uid_cannot_reach_actual_published_execd',(await b.request({action:'host_ports',ports:[18011,publishedPort]})).host_cannot_reach_published_execd_ports)
    assert(foreign.length>0&&foreign.length<=2)
    const targets=[['127.0.0.1',44772,true],['10.0.2.100',18011,false],['172.17.0.1',18011,false],['10.0.2.100',publishedPort,false],...foreign.map(ip=>[ip,44772,false])]
    check('workload_cannot_reach_platform_or_sibling_container_execd',(await b.request({action:'network',targets})).private_management_and_cross_container_ports_blocked)

    check('cross_uid_four_operations_refused',(await b.request({action:'cross',domain_id:first.domain_id})).four_cross_user_operations_rejected)
    for(const {uid} of accounts) {
      const file=config.workspaces[String(uid)].path+'/result.txt'
      check('stable_file_owner_'+uid,fs.statSync(file).uid===uid&&fs.readFileSync(file,'utf8')==='human-visible-result\n')
    }
    check('human_file_roundtrip_and_platform_key_protection',(await a.request({action:'human_edit'})).host_uid_reads_edits_agent_reads_back)
    await a.request({action:'background'})
    const plan=JSON.parse(fs.readFileSync(state+'/plans/domain-'+first.domain_id+'.json','utf8'))
    const group='/sys/fs/cgroup'+plan.roles.work.cgroup_path,leaf=fs.readdirSync(group).filter(name=>/^docker-[a-f0-9]{64}\.scope$/.test(name))
    assert.equal(leaf.length,1)
    const pids=fs.readFileSync(group+'/'+leaf[0]+'/cgroup.procs','utf8').trim().split('\n').map(Number);assert(pids.length<=128)
    // Match a unique literal in the actual daemon argv, not shell acknowledgement or its reported PID.
    const daemonProcess=pids.map(pid=>{try{return {identity:native.inspectProcess(pid),args:native.inspectProcessArguments(pid)}}catch{return null}}).find(value=>value&&value.args.some(arg=>arg.includes('CQ_DOUBLEFORK_MARKER')))
    check('doublefork_really_running_in_original_cgroup',!!daemonProcess&&daemonProcess.identity.owner==='62001'&&fs.readFileSync(config.workspaces['62001'].path+'/bg.pid','utf8').trim().length>0)
    const stopped=await stopAndRepair(a,first.domain_id,async()=>check('brother_continues_while_original_slot_retirement_pending',(await b.request({action:'continue'})).brother_continues));check('whole_original_domain_stopped',stopped.state==='stopped')
    let replacement=null;try{replacement=native.inspectProcess(daemonProcess.identity.pid)}catch{assert(native.isProcessExited(daemonProcess.identity.pid))}
    check('observed_doublefork_generation_exited',!replacement||replacement.started!==daemonProcess.identity.started||native.isProcessExited(daemonProcess.identity.pid))
    check('only_original_commitment_released',ledger.used().memory_bytes===656*1024*1024&&ledger.used().pids===194)
    check('brother_domain_continues',(await b.request({action:'continue'})).brother_continues)
    check('stopping_preserves_human_result',fs.readFileSync(config.workspaces['62001'].path+'/result.txt','utf8')==='human-visible-result\nhuman-edit\n')
    await stopAndRepair(b,second.domain_id);check('two_creates_two_deletes_without_business_replay',platformCalls.create===2&&platformCalls.delete===2);check('all_confirmed_commitments_released',ledger.used().memory_bytes===16*1024*1024&&ledger.used().pids===2)
  }catch(error){failed=error;report.failed_code=error.code||error.message||'FIXTURE_FAILED';report.failed_location=String(error.stack||'').split('\n').slice(0,5).join('\n')}
  finally {
    for(const record of domains.snapshot().domains)if(record.state!=='stopped') {
      try {domains.requestStop(record);const actual=domains.snapshot().domains.find(value=>value.domain_id===record.domain_id);const evidence=await backend.stop(actual);const stopped=domains.confirmStopped(evidence);await backend.retire(stopped)}catch{report.cleanup_unknown=true}
    }
    for(const child of actors)child.stdin.end()
    await service.close();admission.close();backend.close()
    report.platform_calls=platformCalls
    report.domains=domains.snapshot().domains.map(({domain_id,state,stop_requested})=>({domain_id,state,stop_requested}))
    report.held=ledger.used();report.passed=!failed&&!report.cleanup_unknown
    fs.writeFileSync(state+'/report.json',JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})
  }
  if(failed)throw failed
  console.log(JSON.stringify({passed:true,checks:report.checks.length,held:report.held}))
}

if(process.env.CQ_BACKEND_ACTOR==='1')void actor().catch(error=>{process.stderr.write('FIXTURE_ACTOR_FAILED:'+String(error.code||error.message).slice(0,128)+'\n');process.exitCode=1})
else void main().catch(error=>{process.stderr.write(JSON.stringify({failed:true,code:error.code||error.message||'FIXTURE_FAILED'})+'\n');process.exitCode=1})
