import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { PersonalExternalSourceCheck, PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import type { RuntimeRpcCall } from 'crabot-shared/dist/runtime-rpc.js'
import { OriginalWorkerRequestSources, PersonalExternalWorkerSourceChecks, type OriginalWorkerPermissionRead } from './user-external-worker-private-check.js'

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
  return {checks,original,call,reply,expected,adminRead, signal,peers,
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

describe('the independently identified original group or friend', () => {
  const source = { source_id: randomUUID(), channel_id: 'qa-channel', session_id: 'qa-group', session_type: 'group' as const,
    platform_message_id: 'qa-message', platform_user_id: 'qa-sender', sender_friend_id: 'qa-friend' }
  const group = { kind: 'group' as const, subject_id: 'qa-channel::qa-group', is_master: false }
  const friend = { kind: 'friend' as const, subject_id: 'qa-friend', is_master: false }
  const rights = { mayRun: true }
  function fixtureFor(scope: 'request' | 'group' = 'request', knownFriend: typeof friend | null = friend) {
    const f = fixture()
    const allows = vi.fn((kind: 'friend' | 'group', result: unknown) =>
      (result as { resolved?: typeof rights }).resolved?.mayRun === true)
    const sources = new OriginalWorkerRequestSources(source, scope, { group, friend: knownFriend }, allows)
    const permission: OriginalWorkerPermissionRead = { deadlineAt: Date.now()+3000, sources }
    let reply: unknown
    const readAdmin = vi.fn(async () => reply)
    const verify = (kind: 'friend' | 'group', from = source, answer: unknown = {source: {...(kind === 'group' ? group : friend), resolved: rights}}) => {
      reply = answer
      f.set(async c => {
        await f.checks.read(c.challenge_id, f.original, {...f.call, params: {source: from, kind}})
        return {verified: true, challenge_id: c.challenge_id}
      })
      return f.checks.verify(request, 'claim', permission, {...f.peers,readAdmin}, f.signal.signal)
    }
    return {sources, verify, allows, readAdmin}
  }

  it.each(['group', 'friend'] as const)('pins the actual %s read even when both sources grant identical rights', async kind => {
    const f = fixtureFor()
    await f.verify(kind)
    const other = kind === 'friend' ? 'group' : 'friend'
    await expect(f.verify(other)).rejects.toMatchObject({code:'FORBIDDEN'})
    await f.verify(kind)
    expect(f.readAdmin).toHaveBeenCalledTimes(2)
    expect(f.allows.mock.calls.map(([picked])=>picked)).toEqual([kind,kind])
  })

  it('requires the original scope, message and subject, and fresh authority on every claim', async () => {
    for (const f of [fixtureFor('group'), fixtureFor('request', null)]) {
      await expect(f.verify('friend')).rejects.toMatchObject({code:'FORBIDDEN'})
      expect(f.readAdmin).not.toHaveBeenCalled()
    }
    const f = fixtureFor()
    await expect(f.verify('group', {...source, platform_message_id:'another'})).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(f.readAdmin).not.toHaveBeenCalled()
    await expect(f.verify('group', source, {source:{...friend,resolved:rights}})).rejects.toMatchObject({code:'FORBIDDEN'})
    await expect(f.verify('friend', source, {source:{...friend,subject_id:'another',resolved:rights}})).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(f.allows).not.toHaveBeenCalled()
    await f.verify('friend')
    await expect(f.verify('friend', source, {source:{...friend,resolved:{mayRun:false}}})).rejects.toMatchObject({code:'FORBIDDEN'})
    await expect(f.verify('group')).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(f.readAdmin).toHaveBeenCalledTimes(4)
  })

  it('pins only after both replies and rejects conflicting concurrent claims for the same original', async () => {
    const {sources, verify} = fixtureFor()
    const f = fixture(), seen = Promise.withResolvers<void>(), decide = Promise.withResolvers<void>()
    const peers = { ...f.peers, readAdmin: async () => ({source:{...group,resolved:rights}}) }
    f.set(async c => {
      await f.checks.read(c.challenge_id, f.original, {...f.call, params:{kind:'group',source}})
      seen.resolve()
      await decide.promise
      return {verified:true,challenge_id:c.challenge_id}
    })
    const pending = f.checks.verify(request, 'check', {deadlineAt:Date.now()+3000,sources}, peers, f.signal.signal)
    await seen.promise
    await verify('friend')
    const rejected = expect(pending).rejects.toMatchObject({code:'FORBIDDEN'})
    decide.resolve()
    await rejected
    await verify('friend')
  })
})
