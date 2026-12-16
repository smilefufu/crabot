import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require=createRequire(import.meta.url)
let make
try { ({ createWindowsWorkObserver:make }=require('../windows-work-observer.cjs')) } catch {}
const budget=Object.freeze({memory_bytes:128*1024*1024,pids:4,cpu_rate:250})
const peer={pid:19,parent:17,started:'130000000000001111',owner:'S-1-5-21-41-61-83-1001',executable:'C:\\Release\\bin\\crabot.exe'}
const mx={pid:18,parent:20,started:'130000000000001100',owner:peer.owner,executable:'C:\\Release\\wxc-exec.exe'}
const id='12:'+'a'.repeat(32), ticket=Object.freeze({slot:0,work_id:'a5132510-052f-42cd-ae92-7d83a9d3136a',boot_id:'42e65dcc-da36-4871-90a1-b6f2239aae69'})
function fixture(options={}){
  const steps=[],server={},end={},journal={},work={},packet=Buffer.alloc(128)
  const refs=[]
  const n={createPipeServer(name){assert.match(name,/^\\\\\.\\pipe\\crabot-desktop-[\da-f]{64}$/);steps.push('listen');return server},
    async acceptPipe(s){assert.equal(s,server);return end},
    closePipeServer(s){assert.equal(s,server);steps.push('server closed')},closeWindowsMxcPipe(x){assert.equal(x,end);steps.push('end closed')},
    inspectPeer(){return options.peer??peer},
    startWindowsWorkObserver(j,w,slot,workId,bootId,mem,pids,cpu,key){assert.equal(j,journal);assert.equal(w,work);assert.deepEqual([slot,workId,bootId,mem,pids,cpu],[0,ticket.work_id,ticket.boot_id,budget.memory_bytes,budget.pids,budget.cpu_rate]);assert.match(key,/^[0-9a-f]{64}$/);steps.push('started');return {mxc:mx,process:peer,result_id:id,packet}},
    async writePipe(e,data){assert.equal(e,end);assert.equal(data,packet);steps.push('limited handles sent')},
    async readPipe(e){assert.equal(e,end);return options.ready??Buffer.from('CQWR')},
    readWindowsWorkObservation(j,slot,original){assert.equal(j,journal);assert.equal(slot,0);refs.push(['read',original]);return options.outcome??null},
    retireWindowsWorkObservation(j,slot,original){assert.equal(j,journal);assert.equal(slot,0);refs.push(['retire',original]);steps.push('removed');return true}}
  return {provider:make(budget,n),steps,refs,req:{work,journal,ticket,signal:new AbortController().signal}}
}
test('the original observer receives only its own fixed transfer and complete ready acknowledgement',async()=>{
  assert.equal(typeof make,'function')
  for(const [values,ok] of [[{},true],[{peer:{...peer,started:'130000000000001112'}},false],[{ready:Buffer.from('wrong')},false]]){
    const {provider,req,steps}=fixture(values)
    if(ok){
      assert.deepEqual(await provider.bind(req),{mxc:mx,observer:{...peer,result_id:id}})
      assert.deepEqual(steps,['listen','started','server closed','limited handles sent','end closed'])
    }else{
      await assert.rejects(provider.bind(req));assert.equal(steps.at(-1),'end closed')
      assert.equal(steps.includes('limited handles sent'),!values.peer)
    }
  }
})
test('only an original persisted result with the exact retired witness can confirm or recycle its slot',()=>{
  assert.equal(typeof make,'function')
  const row={...ticket,core:{pid:17,started:"1100000000"},mxc:mx,observer:{...peer,result_id:id},phase:'observing'}
  const done={core_pid:17,core_started:"1100000000",file_id:id,work_id:ticket.work_id,boot_id:ticket.boot_id,mxc_pid:mx.pid,mxc_started:mx.started,observer_pid:peer.pid,observer_started:peer.started,active_processes:0,exit_code:31,observer_exited:true}
  for(const change of [null,{file_id:'12:'+'b'.repeat(32)},{work_id:ticket.boot_id},{observer_exited:false},{active_processes:1},{mxc_started:peer.started},{observer_pid:mx.pid}]){
    const {provider,steps,req}=fixture({outcome:{...done,...change}})
    const result=provider.confirm(row,req.journal,0)
    assert.equal(result?.exit_code,change?undefined:31)
    assert.equal(provider.retire(row,req.journal,0),false)
    assert.equal(provider.retire({...row,phase:'settled',proof:31},req.journal,0),!change)
    assert.equal(steps.includes('removed'),!change)
  }
})

test('every recovery and retirement lookup supplies its ledger row to the native owner', () => {
  const row={...ticket,core:{pid:17,started:'1100000000'},mxc:mx,observer:{...peer,result_id:id},phase:'settled',proof:0}
  const outcome={core_pid:17,core_started:row.core.started,file_id:id,work_id:ticket.work_id,boot_id:ticket.boot_id,
    mxc_pid:mx.pid,mxc_started:mx.started,observer_pid:peer.pid,observer_started:peer.started,active_processes:0,exit_code:0,observer_exited:true}
  const {provider,req,refs}=fixture({outcome})
  assert.equal(provider.confirm(row,req.journal,0).exit_code,0)
  assert.equal(provider.retire(row,req.journal,0),true)
  assert.deepEqual(refs,[['read',row],['read',row],['retire',row]])
})
