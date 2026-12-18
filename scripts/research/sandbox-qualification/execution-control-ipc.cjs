// Disposable Linux VM only. The domain backend below is synthetic, not an isolation runtime.
const fs=require('node:fs')
const path=require('node:path')
const assert=require('node:assert/strict')
const {spawn}=require('node:child_process')
const root='/var/lib/crabot-qualification'
const directory='/run/crabot-control-birth-20261126a'
const fixture=path.dirname(__filename)
const native=require(path.join(fixture,'native.node'))
const {connectExecutionControl}=require(path.join(fixture,'modules/execution-control-client.js'))
const limits={inFlight:4,frameBytes:65536,pendingBytes:131080,requestMs:2000}

async function actor() {
  const role=process.env.CQ_CONTROL_ROLE
  const client=await connectExecutionControl(directory,native.inspectPeerCredentials,limits)
  try {
    if(role==='owner') {
      const {readExecutionControlDescriptor}=require(path.join(fixture,'modules/execution-control-listener.js'))
      const descriptor=readExecutionControlDescriptor(directory)
      const probe=require('node:net').createConnection(path.join(directory,descriptor.socket_name))
      await new Promise((resolve,reject)=>{probe.once('connect',resolve);probe.once('error',reject)})
      try {
        const fd=probe._handle.fd,credentials=native.inspectPeerCredentials(fd)
        assert.equal(credentials.owner,'0');assert.equal(credentials.pid,descriptor.server.pid);assert.equal(credentials.started,descriptor.server.started)
        assert.throws(()=>native.inspectPeer(fd),{code:'CRABOT_PEER_IDENTITY'})
      }finally{probe.destroy()}
      const status=await client.call({method:'get_status'})
      assert.equal(status.owner.instance_id,process.env.CQ_CONTROL_INSTANCE)
      assert.equal(status.state,'not_ready')
      const domain=await client.call({method:'create_domain',execution_id:'fixture-work',profile_id:'fixture',workspace_id:'default'})
      const input={method:'write_input',domain_id:domain.domain_id,input_sequence:1,data_base64:Buffer.from('fixture-input').toString('base64')}
      assert.equal((await client.call(input)).accepted,true)
      await assert.rejects(client.call(input),{code:'OUTCOME_UNKNOWN'})
      assert.throws(()=>fs.writeFileSync(path.join(directory,'service.json'),'forged'),{code:'EACCES'})
      return {domain_id:domain.domain_id,owner:true,sequence_replay_rejected:true,publication_write_rejected:true,
        root_socket_credentials_verified:true,unprivileged_root_exe_read_refused:true}
    }
    if(role==='cross') {
      for(const method of ['get_domain','stop_domain','write_input','read_output']) {
        const request={method,domain_id:process.env.CQ_CONTROL_DOMAIN}
        if(method==='write_input')Object.assign(request,{input_sequence:1,data_base64:'eA=='})
        if(method==='read_output')Object.assign(request,{offset:0,max_bytes:10})
        await assert.rejects(client.call(request),{code:'UNAUTHORIZED'})
      }
      return {cross_uid_rejected:true}
    }
    if(role==='successor') {
      const domain_id=process.env.CQ_CONTROL_DOMAIN
      assert.equal((await client.call({method:'get_domain',domain_id})).prior_runtime,true)
      await assert.rejects(client.call({method:'write_input',domain_id,input_sequence:2,data_base64:'eA=='}),{code:'NOT_READY'})
      assert.equal((await client.call({method:'stop_domain',domain_id})).state,'stopped')
      return {prior_runtime_observed:true,prior_input_rejected:true,own_prior_stopped:true}
    }
    await client.call({method:'get_status'})
    throw new Error('Unexpected authorization')
  }finally{client.close()}
}

async function main() {
  if(process.platform!=='linux' || process.getuid()!==0)throw new Error('Authorized Linux VM root required')
  assert.equal(fs.readFileSync(root+'/.guest-authorization','utf8'),'crabot-sandbox-qualification-phase1\n'+fs.readFileSync('/etc/machine-id','utf8').trim()+'\n')
  assert(fixture.startsWith(root+'/control-ipc-'))
  fs.mkdirSync(directory,{mode:0o755})
  const {createHash}=require('node:crypto')
  const {ExecutionControlAuthority}=require(path.join(fixture,'modules/execution-control-authority.js'))
  const {ExecutionControlDispatch}=require(path.join(fixture,'modules/execution-control-dispatch.js'))
  const {ExecutionControlServer}=require(path.join(fixture,'modules/execution-control-server.js'))
  const {listenExecutionControl}=require(path.join(fixture,'modules/execution-control-listener.js'))
  const core=path.join(fixture,'actor.cjs'),boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()
  const accounts=[{uid:62001,data_dir:'/nonexistent/cq-a/data-100',enabled:true},{uid:62002,data_dir:'/nonexistent/cq-b/data-200',enabled:true}]
  const domains=new Map(),effects={create:0,stop:0,write:0,read:0},observed=new Set()
  // This fixture's trusted producer records real child generations; installed-Core unit birth is separate.
  const births=new Map()
  const authority=new ExecutionControlAuthority(native,()=>accounts,process.execPath,core,boot,peer=>{
    const birth=births.get(peer.pid)
    return !!birth&&peer.parent===process.pid&&peer.started===birth.started&&peer.owner===birth.owner
  })
  const operations={
    status:async()=>({state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE']}),
    // Internal fixture seam only. There is no production service entrypoint or backend readiness claim.
    assertWorkAllowed:async()=>{},
    create:async(context,request)=>{
      effects.create++
      const record={domain_id:'fixture-domain',execution_id:request.execution_id,owner:context.owner,commitment_id:'fixture',sandbox_id:'synthetic',state:'ready',stop_requested:false}
      domains.set(record.domain_id,record);return record
    },
    findDomain:async id=>domains.get(id)||null,
    findExecution:async(context,id)=>Array.from(domains.values()).find(record=>record.owner.instance_id===context.owner.instance_id&&record.execution_id===id)||null,
    stop:async(_context,record)=>{effects.stop++;record.state='stopped';record.stop_requested=true;return record},
    write:async()=>{effects.write++},read:async()=>{effects.read++;return {chunks:[],next_offset:0,eof:false,exit_code:null}},
    unknown:(context,request)=>{for(const record of domains.values())if(record.owner.instance_id===context.owner.instance_id&&record.state!=='stopped'&&(record.domain_id===request.domain_id||record.execution_id===request.execution_id))record.state='unknown'},
    disconnected:(context,ids)=>{for(const id of ids){const record=domains.get(id);if(record&&record.owner.instance_id===context.owner.instance_id&&record.state!=='stopped')record.state='unknown'}},
  }
  const serverLimits={...limits,connections:8,connectionsPerUid:4,inFlightPerUid:4,inFlightPerConnection:4,idleMs:5000,requestsPerSecond:80,requestsPerUidSecond:40}
  const make=generation=>new ExecutionControlServer(generation,authority,fd=>{
    const peer=native.inspectPeer(fd);observed.add(peer.owner);return peer
  },new ExecutionControlDispatch(operations),serverLimits)
  let listener
  const report={scope:'native_cross_uid_ipc_only',synthetic_backend:true,boot,checks:{}}
  try {
    listener=await listenExecutionControl(directory,native,make)
    await assert.rejects(listenExecutionControl(directory,native,make),/already owns/)
    report.checks.singleton_lock=true
    const run=(uid,role,extra={},entry=core,allowBirth=true)=>new Promise((resolve,reject)=>{
      const child=spawn('/usr/bin/setpriv',['--reuid='+uid,'--regid='+uid,'--clear-groups',process.execPath,entry],{
        env:{PATH:'/usr/bin:/bin',CQ_CONTROL_ACTOR:'1',CQ_CONTROL_ROLE:role,...extra},stdio:['ignore','pipe','pipe']})
      const identity=native.inspectProcess(child.pid);assert(identity)
      if(allowBirth)births.set(child.pid,{started:identity.started,owner:String(uid)})
      let output='',error=''
      const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('Fixture actor deadline'))},5000)
      child.stdout.on('data',bytes=>{output+=bytes;if(output.length>4096)child.kill('SIGKILL')})
      child.stderr.on('data',bytes=>{error+=bytes;if(error.length>4096)child.kill('SIGKILL')})
      child.on('error',reject)
      child.on('exit',code=>{births.delete(child.pid);clearTimeout(timer);try{assert.equal(code,0,'Fixture actor failed: '+error.slice(0,200));resolve(JSON.parse(output))}catch(failure){reject(failure)}})
    })
    const instance=createHash('sha256').update('62001\0'+accounts[0].data_dir).digest('hex')
    const own=await run(62001,'owner',{CQ_CONTROL_INSTANCE:instance})
    Object.assign(report.checks,own);delete report.checks.domain_id
    const before={...effects}
    Object.assign(report.checks,await run(62002,'cross',{CQ_CONTROL_DOMAIN:own.domain_id}))
    assert.deepEqual(effects,before);report.checks.no_foreign_side_effects=true
    Object.assign(report.checks,await run(62001,'successor',{CQ_CONTROL_DOMAIN:own.domain_id}))
    const beforeUnmanaged={...effects}
    assert.equal((await run(62001,'denied',{},core,false)).denied,true);report.checks.same_argv_without_registered_birth_rejected=true
    assert.deepEqual(effects,beforeUnmanaged);report.checks.unmanaged_peer_has_no_business_effects=true
    accounts[1].enabled=false
    assert.equal((await run(62002,'denied')).denied,true);report.checks.disabled_binding_rejected=true
    accounts[1].enabled=true
    assert.equal((await run(62001,'denied',{},path.join(fixture,'untrusted.cjs'))).denied,true);report.checks.wrong_entrypoint_rejected=true
    assert(observed.has('62001')&&observed.has('62002'));report.checks.native_two_uids=true
    const first=listener.descriptor.generation
    await listener.close();listener=await listenExecutionControl(directory,native,make)
    assert.notEqual(listener.descriptor.generation,first);report.checks.restart_generation_changed=true
    await listener.close();listener=null
    assert(!fs.existsSync(path.join(directory,'service.json')));report.checks.publication_removed=true
    const cg=fs.readFileSync('/proc/self/cgroup','utf8').trim().split(':').pop(),cgRoot='/sys/fs/cgroup'+cg
    report.budget={memory_max:fs.readFileSync(cgRoot+'/memory.max','utf8').trim(),swap_max:fs.readFileSync(cgRoot+'/memory.swap.max','utf8').trim(),pids_max:fs.readFileSync(cgRoot+'/pids.max','utf8').trim(),cpu_max:fs.readFileSync(cgRoot+'/cpu.max','utf8').trim()}
    fs.unlinkSync(path.join(directory,'service.lock'));fs.rmdirSync(directory)
    report.checks.fixture_runtime_removed=true
    fs.writeFileSync(path.join(fixture,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})
    console.log(JSON.stringify({passed:true,checks:Object.keys(report.checks).length,synthetic_backend:true}))
  }finally{if(listener)await listener.close()}
}

if(process.env.CQ_CONTROL_ACTOR==='1')actor().then(result=>console.log(JSON.stringify(result)),error=>{
  if(process.env.CQ_CONTROL_ROLE==='denied'&&['SERVICE_UNAVAILABLE','STALE_INSTANCE'].includes(error.code))console.log(JSON.stringify({denied:true}))
  else{console.error('Fixture actor rejected: '+(error.code||error.message));process.exitCode=1}
})
else main().catch(error=>{console.error(error.stack);process.exitCode=1})
