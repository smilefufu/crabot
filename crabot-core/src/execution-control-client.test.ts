import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const mocks=vi.hoisted(()=>({connect:vi.fn(),descriptor:vi.fn()}))
vi.mock('node:net',()=>({createConnection:mocks.connect}))
vi.mock('./execution-control-listener.js',()=>({readExecutionControlDescriptor:mocks.descriptor}))
import { connectExecutionControl } from './execution-control-client.js'
import { createLinuxUserSandboxWriter } from './linux-user-sandbox-enable.js'

class ClientSocket extends EventEmitter {
  _handle={fd:101}
  packets:Buffer[]=[]
  destroyed=false
  write(bytes:Buffer,callback:()=>void){this.packets.push(bytes);callback();return true}
  destroy(){if(!this.destroyed){this.destroyed=true;this.emit('close')}return this}
  reply(value:unknown){const bytes=Buffer.from(JSON.stringify(value)),head=Buffer.alloc(4);head.writeUInt32BE(bytes.length);this.emit('data',Buffer.concat([head,bytes]))}
}
const server={pid:456,parent:1,owner:'0',started:'boot:start',executable:'/opt/crabot/node'}
const descriptor={version:1,generation:'aeeb87be-cab1-45c1-a0d0-55da19ba751e',socket_name:'test.sock',server}
const limits={inFlight:2,frameBytes:65536,pendingBytes:131080,requestMs:50}
let socket:ClientSocket
beforeEach(()=>{
  socket=new ClientSocket();mocks.descriptor.mockReturnValue(descriptor)
  mocks.connect.mockImplementation(()=>{queueMicrotask(()=>socket.emit('connect'));return socket})
})
afterEach(()=>{socket.destroy();vi.useRealTimers();vi.clearAllMocks()})

function enableFixture() {
  const runtime = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }
  const change = { installation_id: descriptor.generation, owner: '62001', desired_policy: 'enabled' as const,
    admin_runtime_id: 'admin', expected_revision: 1, expires_at: Date.now() + 5000, human_session: 'f'.repeat(64),
    challenge_id: '11111111-1111-4111-8111-111111111111' }
  const setting = { installation_id: change.installation_id, owner: change.owner, desired_policy: 'enabled',
    running_policy: 'disabled', settings_revision: 2 }
  const controller = new AbortController(), verify = vi.fn(async () => {})
  const current = vi.fn(() => runtime)
  const writer = createLinuxUserSandboxWriter(verify, current, () => server)
  const start = () => writer.save(change, undefined, controller.signal)
  const header = { version: 1, id: 1, generation: descriptor.generation, check_id: '22222222-2222-4222-8222-222222222222' }
  const ask = { ...header, method: 'verify_user_sandbox_human', params: { challenge_id: change.challenge_id } }
  const answer = { ...header, result: { verified: true, human_session: change.human_session } }
  const done = { version: 1, id: 1, ok: true, result: { runtime, setting } }
  const sent = () => socket.packets.map(frame => JSON.parse(frame.subarray(4).toString()))
  return { start, verify, current, change, controller, ask, answer, done, sent, setting, writer }
}

async function flush() { for (let i = 0; i < 15; i++) await Promise.resolve() }

it('sends only the current authenticated login proof after the original Root challenges it', async () => {
  const f = enableFixture(), saving = f.start()
  await flush()
  expect(f.sent()).toEqual([{ version: 1, id: 1, generation: descriptor.generation, method: 'save_user_sandbox_setting', change: f.change }])
  expect(f.verify).not.toHaveBeenCalled()
  socket.reply(f.ask); await flush()
  expect(f.verify).toHaveBeenCalledWith(f.change, f.controller.signal)
  expect(f.sent()[1]).toEqual(f.answer)
  socket.reply(f.done)
  await expect(saving).resolves.toEqual(f.setting)
  expect(socket.destroyed).toBe(true)
})

it.each(['wrong challenge','other target','old login','cancel','Root replaced','premature reply','late close','other runtime','bad error'])(
  'does not trust or retry a setting request after %s', async problem => {
    const f = enableFixture()
    if (problem === 'old login') f.verify.mockRejectedValueOnce(new Error('stale'))
    if (problem === 'cancel') f.verify.mockImplementationOnce(async () => f.controller.abort())
    const saving = f.start()
    await flush()
    if (problem === 'wrong challenge') f.ask.params.challenge_id = descriptor.generation
    if (problem === 'other target') Object.assign(f.ask, { target: 'agent' })
    if (problem === 'Root replaced') mocks.descriptor.mockReturnValue({ ...descriptor, generation: 'other' })
    socket.reply(problem === 'premature reply' ? f.done : f.ask)
    await flush()
    const afterProof = ['late close', 'other runtime', 'bad error'].includes(problem)
    if (problem === 'late close') socket.destroy()
    if (problem === 'other runtime') socket.reply({ ...f.done, result: { setting: f.setting, runtime: {} } })
    if (problem === 'bad error') socket.reply({ ...f.done, ok: false, error: { code: 'NOT_READY' } })
    await expect(saving).rejects.toMatchObject({ code: afterProof ? 'OUTCOME_UNKNOWN' : expect.stringMatching(/FORBIDDEN|NOT_READY/) })
    expect(f.sent()).toHaveLength(afterProof ? 2 : 1)
    expect(mocks.connect).toHaveBeenCalledTimes(1)
    expect(socket.destroyed).toBe(true)
  },
)

it.each(['success','wrong receipt','other login','other signal','abort','lost','same revision','duplicate check','early receipt'])(
  'keeps OS confirmation and save on one original socket (%s)', async cause => {
    const f = enableFixture(), signal = f.controller.signal
    const change = { ...f.change, desired_policy: 'disabled' as const }
    const confirmation = { challenge_id: change.challenge_id, receipt: 'private' }
    const header = { version: 1, id: 1, generation: descriptor.generation }
    const method = 'confirm_disable_user_sandbox'
    await expect(f.writer.save(change, confirmation, signal)).rejects.toThrow()
    expect(mocks.connect).not.toHaveBeenCalled()
    const pending = f.writer.confirmDisable(change, signal)
    await flush()
    expect(f.sent()).toEqual([{ ...header, method, change }])
    socket.reply(f.ask); await flush()
    if (cause === 'early receipt') socket.reply({ ...header, method, confirmation })
    else socket.reply(cause === 'duplicate check' ? f.ask : { ...f.ask, check_id: '3'.repeat(8) + f.ask.check_id.slice(8) })
    await flush()
    if (['duplicate check','early receipt'].includes(cause)) {
      await expect(pending).rejects.toThrow()
      expect(socket.destroyed).toBe(true)
      return
    }
    socket.reply({ ...header, method, confirmation })
    const issued = await pending
    expect(issued).toEqual(confirmation)
    expect(f.sent()).toHaveLength(3)
    if (cause === 'abort') f.controller.abort()
    const saving = f.writer.save(cause === 'other login' ? { ...change, human_session: 'e'.repeat(64) } : { ...change },
      cause === 'wrong receipt' ? { ...issued, receipt: 'wrong' } : issued,
      cause === 'other signal' ? new AbortController().signal : signal)
    if (!['success','lost','same revision'].includes(cause)) {
      await expect(saving).rejects.toThrow()
      expect(f.sent()).toHaveLength(3)
    } else {
      await flush()
      expect(f.sent()[3]).toEqual({ ...header, method: 'save_user_sandbox_setting', change, confirmation })
      socket.reply({ ...f.ask, check_id: '4'.repeat(8) + f.ask.check_id.slice(8) }); await flush()
      expect(f.verify).toHaveBeenCalledTimes(3)
      if (cause === 'same revision') {
        socket.reply({ ...f.done, result: { ...f.done.result, setting: { ...f.setting, desired_policy: 'disabled', settings_revision: 1 } } })
        await expect(saving).rejects.toHaveProperty('code','OUTCOME_UNKNOWN')
      } else if (cause === 'lost') {
        socket.destroy()
        await expect(saving).rejects.toHaveProperty('code','OUTCOME_UNKNOWN')
      } else {
        const setting = { ...f.setting, running_policy: 'enabled', desired_policy: 'disabled' }
        socket.reply({ ...f.done, result: { ...f.done.result, setting } })
        await expect(saving).resolves.toEqual(setting)
      }
    }
    await expect(f.writer.save(change, confirmation, signal)).rejects.toThrow()
    expect(socket.destroyed).toBe(true)
    expect(mocks.connect).toHaveBeenCalledTimes(1)
  })

it('authenticates exact root socket credentials before sending and preserves generation',async()=>{
  const peer=vi.fn(()=>server),client=await connectExecutionControl('/run/crabot',peer,limits)
  const result=client.call({method:'get_status'})
  expect(peer).toHaveBeenCalledWith(101)
  const request=JSON.parse(socket.packets[0].subarray(4).toString())
  expect(request).toEqual({method:'get_status',version:1,id:1,generation:descriptor.generation})
  socket.reply({version:1,id:1,ok:true,result:{state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE']}})
  await expect(result).resolves.toMatchObject({state:'not_ready'});client.close()
})
it('sends no payload to a peer with another UID or process generation',async()=>{
  for(const peer of [{...server,owner:'62001'},{...server,pid:789},{...server,started:'replacement'}]) {
    await expect(connectExecutionControl('/run/crabot',()=>peer,limits)).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(socket.packets).toHaveLength(0)
  }
})
it('invalidates an existing channel when protected publication changes',async()=>{
  const client=await connectExecutionControl('/run/crabot',()=>server,limits)
  mocks.descriptor.mockReturnValue({...descriptor,generation:'replacement'})
  await expect(client.call({method:'get_status'})).rejects.toThrow('STALE_INSTANCE')
  expect(socket.packets).toHaveLength(0);expect(socket.destroyed).toBe(true)
})
it('bounds pending requests and returns unknown on a mutating request timeout without retry',async()=>{
  const client=await connectExecutionControl('/run/crabot',()=>server,{...limits,inFlight:1})
  vi.useFakeTimers()
  const creating=client.call({method:'create_domain',execution_id:'work',profile_id:'mcp',workspace_id:'default'})
  const rejection=expect(creating).rejects.toThrow('OUTCOME_UNKNOWN')
  await expect(client.call({method:'get_status'})).rejects.toThrow('CAPACITY_WAIT')
  await vi.advanceTimersByTimeAsync(51);await rejection
  expect(socket.packets).toHaveLength(1);expect(socket.destroyed).toBe(true)
})
it('keeps a lost metadata write distinct from a read without replaying any business bytes',async()=>{
  const client=await connectExecutionControl('/run/crabot',()=>server,limits)
  vi.useFakeTimers()
  const pending=client.call({method:'retire_domain',domain_id:'original'}),rejected=expect(pending).rejects.toThrow('OUTCOME_UNKNOWN')
  await vi.advanceTimersByTimeAsync(51);await rejected
  expect(socket.packets).toHaveLength(1)
  expect(JSON.parse(socket.packets[0].subarray(4).toString()).method).toBe('retire_domain')
})
it('does not expose arbitrary server error text or accept a response for another request',async()=>{
  for(const response of [{version:1,id:1,ok:false,error:{code:'raw-secret'}},{version:1,id:2,ok:true,result:null}]) {
    socket=new ClientSocket()
    const client=await connectExecutionControl('/run/crabot',()=>server,limits)
    const result=client.call({method:'get_status'}),rejection=expect(result).rejects.toThrow('SERVICE_UNAVAILABLE')
    socket.reply(response)
    await rejection;expect(socket.destroyed).toBe(true)
  }
})
