import { afterEach,describe,expect,it,vi } from 'vitest'
import { ExecutionDomainRetirementClient } from './execution-domain-retirement-client.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionControlClient } from './execution-control-client.js'
import type { ExecutionControlDomain } from './execution-control-types.js'

const owner={instance_id:'a'.repeat(64),runtime_id:'b'.repeat(64)}
const uuid=(n:number)=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0')
const stopped=(n=1):ExecutionControlDomain=>({domain_id:uuid(n),execution_id:'work-'+n,state:'stopped',stop_requested:true,prior_runtime:false})
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks()})
function fixture(capacity=4) {
  const call=vi.fn<Parameters<ExecutionControlClient['call']>,ReturnType<ExecutionControlClient['call']>>(async command=>
    command.method==='get_status'?{owner:{...owner},state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE']}:null)
  const close=vi.fn(),open=vi.fn(async()=>({call,close})),queue=new ExecutionDomainRetirementClient(owner,capacity,open)
  return {call,close,open,queue,acks:()=>call.mock.calls.filter(([command])=>command.method==='retire_domain').map(([command])=>command)}
}

describe('Core-lifetime bounded retirement confirmations, transport mocked',()=>{
  it('remembers at an expired close budget and flushes only metadata on a later authenticated connection',async()=>{
    const f=fixture(),client=await f.queue.connect()
    await client.consumeStopped!(stopped(),Date.now())
    expect(f.call).not.toHaveBeenCalled()
    await f.queue.connect()
    expect(f.call.mock.calls.map(([r])=>r.method)).toEqual(['get_status','retire_domain'])
    expect(f.acks()).toEqual([{method:'retire_domain',domain_id:uuid(1)}])
    await f.queue.connect();expect(f.acks()).toHaveLength(1)
  })

  it('accepts only null and forgets a successful terminal handle instead of querying or replaying it forever',async()=>{
    const f=fixture(),client=await f.queue.connect()
    await client.consumeStopped!(stopped(),Date.now()+100)
    await f.queue.connect();expect(f.acks()).toHaveLength(1)
    expect(f.call.mock.calls.some(([r])=>['create_domain','stop_domain','write_input','inspect_execution'].includes(r.method))).toBe(false)
  })

  it.each(['NOT_READY','OUTCOME_UNKNOWN','SERVICE_UNAVAILABLE','invalid-result'] as const)('retains a finite handle after %s without an idle retry',async fault=>{
    vi.useFakeTimers()
    const f=fixture(),client=await f.queue.connect(),original=f.call.getMockImplementation()!
    f.call.mockImplementation(async command=>{
      if(command.method!=='retire_domain')return original(command)
      if(fault==='invalid-result')return {accepted:true,input_sequence:1}
      throw new ExecutionControlError(fault)
    })
    await client.consumeStopped!(stopped(),Date.now()+100)
    expect(vi.getTimerCount()).toBe(0);expect(f.acks()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(10000);expect(f.acks()).toHaveLength(1)
    f.call.mockImplementation(original);await f.queue.connect();expect(f.acks()).toHaveLength(2)
    await f.queue.connect();expect(f.acks()).toHaveLength(2)
  })

  it('ends an unauthorized metadata session without inventing a stop proof or retrying business',async()=>{
    const f=fixture(),client=await f.queue.connect(),original=f.call.getMockImplementation()!
    vi.spyOn(console,'warn').mockImplementation(()=>{})
    f.call.mockImplementation(command=>command.method==='retire_domain'?Promise.reject(new ExecutionControlError('UNAUTHORIZED')):original(command))
    await client.consumeStopped!(stopped(),Date.now()+100)
    await f.queue.connect();expect(f.acks()).toHaveLength(1)
    expect(f.call.mock.calls.map(([r])=>r.method)).toEqual(['get_status','retire_domain'])
  })

  it('refuses a changed runtime before dispatching original metadata',async()=>{
    const f=fixture(),client=await f.queue.connect()
    await client.consumeStopped!(stopped(),Date.now())
    f.call.mockResolvedValueOnce({owner:{...owner,runtime_id:'c'.repeat(64)},state:'ready',reason_codes:[]})
    await f.queue.connect();expect(f.acks()).toEqual([])
    await f.queue.connect();expect(f.acks()).toHaveLength(1)
  })

  it.each([40,1000])('bounds an unresponsive metadata attempt to %s ms without forgetting the original',async budget=>{
    vi.useFakeTimers()
    const f=fixture(),client=await f.queue.connect(),original=f.call.getMockImplementation()!
    f.call.mockImplementation(command=>command.method==='retire_domain'?new Promise(()=>{}):original(command))
    let settled=false
    const pending=client.consumeStopped!(stopped(),Date.now()+budget+ (budget===1000?10000:0)).then(()=>{settled=true})
    await vi.advanceTimersByTimeAsync(budget-1);expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1);await pending
    expect(settled).toBe(true);expect(f.close).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0)
    f.call.mockImplementation(original);await f.queue.connect();expect(f.acks()).toHaveLength(2)
  })

  it.each([{state:'unknown'},{prior_runtime:true},{stop_requested:false},{domain_id:'not-a-uuid'}])('rejects a non-consumable handle %j',async fault=>{
    const f=fixture(),client=await f.queue.connect()
    await expect(client.consumeStopped!({...stopped(),...fault} as ExecutionControlDomain,Date.now()+100)).rejects.toThrow('NOT_READY')
    await f.queue.connect();expect(f.call).not.toHaveBeenCalled()
  })

  it('counts existing pending handles once and refuses new business before overflowing the fixed budget',async()=>{
    const f=fixture(2),client=await f.queue.connect()
    await client.consumeStopped!(stopped(1),Date.now());await client.consumeStopped!(stopped(1),Date.now())
    await client.consumeStopped!(stopped(2),Date.now())
    await expect(client.call({method:'create_domain',execution_id:'new',profile_id:'mcp-stdio-v1',workspace_id:'default'})).rejects.toThrow('CAPACITY_WAIT')
    expect(f.call).not.toHaveBeenCalled()
    await f.queue.connect()
    expect(f.acks()).toEqual([1,2].map(n=>({method:'retire_domain',domain_id:uuid(n)})))
    await expect(client.call({method:'create_domain',execution_id:'new',profile_id:'mcp-stdio-v1',workspace_id:'default'})).resolves.toBeNull()
  })

  it('explains a full personal confirmation queue once until the next successful drain',async()=>{
    const f=fixture(),warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    const queue=new ExecutionDomainRetirementClient(owner,2,f.open,true)
    for(let cycle=1;cycle<=2;cycle++){
      const client=await queue.connect()
      await client.consumeStopped!(stopped(2*cycle),Date.now())
      await client.consumeStopped!(stopped(2*cycle+1),Date.now())
      for(let i=0;i<2;i++)await expect(client.call({method:'create_domain',execution_id:'new',profile_id:'mcp-stdio-v1',workspace_id:'default'})).rejects.toThrow('CAPACITY_WAIT')
      expect(warn).toHaveBeenCalledTimes(cycle)
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/记录.*crabot-execution\.service.*正常停止/))
    }
    expect(f.acks()).toHaveLength(2)
    expect(f.call.mock.calls.some(([command])=>command.method==='create_domain')).toBe(false)
  })

  it('keeps only one metadata flush in flight while allowing another ordinary connection',async()=>{
    const f=fixture(),client=await f.queue.connect(),original=f.call.getMockImplementation()!
    let finish!:(value:null)=>void
    f.call.mockImplementation(command=>command.method==='retire_domain'?new Promise(resolve=>{finish=resolve}):original(command))
    const first=client.consumeStopped!(stopped(),Date.now()+1000)
    await vi.waitFor(()=>expect(finish).toBeTypeOf('function'))
    const second=await f.queue.connect()
    await second.call({method:'get_domain',domain_id:uuid(2)})
    expect(f.acks()).toHaveLength(1)
    finish(null);await first
    await f.queue.connect();expect(f.acks()).toHaveLength(1)
  })

  it('survives many completed turns with no retained terminal lookup or idle work',async()=>{
    const f=fixture()
    for(let n=1;n<=100;n++) {
      const client=await f.queue.connect()
      await client.consumeStopped!(stopped(n),Date.now()+100)
      client.close()
    }
    expect(f.acks()).toHaveLength(100)
    await f.queue.connect();expect(f.acks()).toHaveLength(100)
    expect(f.call.mock.calls.every(([r])=>r.method==='get_status'||r.method==='retire_domain')).toBe(true)
  })
})
