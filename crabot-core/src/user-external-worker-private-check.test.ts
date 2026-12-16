import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { PersonalExternalSourceCheck, PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import type { RuntimeRpcCall } from 'crabot-shared/dist/runtime-rpc.js'
import { PersonalExternalWorkerSourceChecks } from './user-external-worker-private-check.js'

const request: PersonalExternalWorkerRequest={operation:'open',worker_id:'synthetic-worker',incarnation_id:randomUUID(),impl:'codex',source:{kind:'spawn'}}
const params={ kind:'friend',source:{source_id:'synthetic-original'} }
function fixture() {
  const checks=new PersonalExternalWorkerSourceChecks()
  const original={}, signal=new AbortController(), reply={source:{granted:true}}
  const expected={ method:'resolve_request_permission_source' as const,params,deadlineAt:Date.now()+3000,
    permits:vi.fn((value:unknown)=>value===reply) }
  const call:RuntimeRpcCall={target:19801,source:'crabot-agent',method:expected.method,params,metadata:{authorizationBearer:'synthetic'}}
  const adminRead=vi.fn(async ()=>reply)
  let consume:(challenge:PersonalExternalSourceCheck)=>Promise<unknown> = async c => ({verified:true,challenge_id:c.challenge_id})
  let current=true
  const peers={ child:original, bearer:'synthetic', adminPort:19801, current:()=>{ if(!current)throw Error() },
    readAdmin:adminRead, askAgent:(challenge:PersonalExternalSourceCheck)=>consume(challenge) }
  return {checks,original,call,reply,expected,adminRead, signal,
    set: (fn:typeof consume)=>{consume=fn}, replace:()=>{current=false},
    run:()=>checks.verify(request,'claim',expected,peers,signal.signal)}
}

describe('exact original Agent and Admin replies for a personal external Worker',()=>{
  it('requires the actual permission read for this particular check before accepting a verified reply',async()=>{
    const f=fixture()
    await expect(f.run()).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(f.adminRead).not.toHaveBeenCalled()
    f.set(async c=>{
      expect(f.checks.read(randomUUID(),f.original,f.call)).toBeUndefined()
      for (const [child,call] of [[{},f.call], [f.original,{...f.call,params:{...params,kind:'group'}}],
        [f.original,{...f.call,target:19802}], [f.original,{...f.call,metadata:{authorizationBearer:'other'}}]] as const) {
        await expect(f.checks.read(c.challenge_id,child,call)).rejects.toMatchObject({code:'FORBIDDEN'})
      }
      await expect(f.checks.read(c.challenge_id,f.original,f.call)).resolves.toBe(f.reply)
      await expect(f.checks.read(c.challenge_id,f.original,f.call)).rejects.toMatchObject({code:'FORBIDDEN'})
      return {verified:true,challenge_id:c.challenge_id}
    })
    await f.run()
    expect(f.adminRead).toHaveBeenCalledOnce()
    expect(f.expected.permits).toHaveBeenCalledWith(f.reply)
  })

  it('rejects missing or revoked authority, switched peers, lost claims and late Admin replies',async()=>{
    for (const failure of ['revoked','replaced','cancelled','wrong-challenge','lost','late'] as const) {
      const f=fixture(), released=Promise.withResolvers<void>()
      let late:Promise<unknown>|undefined
      f.set(async c=>{
        if (failure==='revoked') f.expected.permits.mockReturnValue(false)
        if (failure==='late') f.adminRead.mockImplementationOnce(async()=>{await released.promise;return f.reply})
        late=f.checks.read(c.challenge_id,f.original,f.call)
        if(failure!=='late') await late
        if(failure==='replaced') f.replace()
        if(failure==='cancelled') f.signal.abort()
        if(failure==='lost') throw Error('synthetic disconnect')
        return {verified:true,challenge_id:failure==='wrong-challenge'?randomUUID():c.challenge_id}
      })
      await expect(f.run()).rejects.toMatchObject({code:'FORBIDDEN'})
      if(failure==='late') {released.resolve(); await expect(late).rejects.toMatchObject({code:'FORBIDDEN'})}
      expect(f.adminRead).toHaveBeenCalledOnce()
    }
  })
})
