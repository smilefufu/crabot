import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { createWindowsMxcStreams } = require('../windows-mxc-streams.cjs')
const launch = { pid: 12, parent: 10, started: '134000000000000000', owner: 'S-1-5-21-10', executable: 'C:\\release\\bin\\crabot.exe' }
async function fixture(t, override={}) {
  const work={}, active=new Set(), connections=[], log=[], frames=[Buffer.from('CQH1'),Buffer.alloc(12)]
  frames[1].writeUInt32LE(44); frames[1].writeBigUInt64LE(134000000000000100n,4)
  const native={
    createPipeServer(name){const h={name,index:connections.length};connections.push(h);log.push('host open');return h},
    async acceptPipe(h){return {index:h.index}},
    closePipeServer(){log.push('host close')}, closeWindowsMxcPipe(h){active.delete(h.index);log.push('close '+h.index)},
    inspectPeer(h){active.add(h.index);return launch},
    async readPipe(h){assert.equal(h.index,1);return frames.shift()??null},
    async writePipe(h,buf){assert.equal(h.index,0);assert.deepEqual(buf,Buffer.from('A'));log.push('grant')},
    bindWindowsMxcHandoff(h,buffer){assert.equal(h,work);assert.equal(buffer.length,16);assert.equal(buffer.readUInt32LE(4),44);log.push('bind')},
    verifyWindowsMxcHandoff(h){assert.equal(h,work);log.push('verify original')},
    windowsMxcLauncherExited(h){assert.equal(h,work);log.push('clean original exit');return true},
    async readWindowsMxcPipe(h){return h.end?null:(h.end=true,Buffer.from(h.index===1?'result':'diagnostic'))},
    async writeWindowsMxcPipe(h,buf){assert.equal(h.index,0);log.push('input '+buf.toString())},
    ...override
  }
  const receiver=createWindowsMxcStreams(native)
  t.after(()=>receiver.close())
  return { native,receiver,work,connections,log,active,frames,
    async start(signal=new AbortController().signal,check=async()=>{log.push('authorised')}) {
      return receiver.accept(work,launch,check,signal)
    } }
}
test('each byte stream belongs to the original launcher; business starts after original MXC binding and current authorization',async t=>{
  const f=await fixture(t)
  assert.equal(f.receiver.names.length,3);assert.equal(new Set(f.receiver.names).size,3)
  assert.ok(f.receiver.names.every(n=>/^[a-f0-9]{64}$/.test(n)))
  const channel=await f.start()
  assert.deepEqual(f.log.filter(x=>['bind','verify original','authorised','grant','clean original exit'].includes(x)),['bind','authorised','verify original','grant','clean original exit'])
  const error=once(channel.stderr,'data'),out=once(channel.stdout,'data')
  channel.stdin.write('ping')
  assert.equal((await out)[0].toString(),'result');assert.equal((await error)[0].toString(),'diagnostic')
  assert.ok(f.log.includes('input ping'));f.receiver.close();assert.equal(f.active.size,0)
})
test('wrong peer generation on any one original stream refuses all three before business',async t=>{
  const f=await fixture(t,{inspectPeer(h){return h.index===2?{...launch,started:'134000000000000001'}:launch}})
  await assert.rejects(f.start(),/peer|launcher/i)
  assert.ok(!f.log.includes('grant')&&!f.log.includes('bind'))
})
test('a changed admission after reading the suspended MXC never grants business',async t=>{
  const f=await fixture(t)
  await assert.rejects(f.start(undefined,async()=>{throw Error('work revoked')}),/revoked/)
  assert.ok(f.log.includes('bind'));assert.ok(!f.log.includes('grant'))
})
test('invalid frame or unavailable original MXC identity never dispatches',async t=>{
  const f=await fixture(t);f.frames[0]=Buffer.from('BAD!')
  await assert.rejects(f.start(),/handoff/);assert.ok(!f.log.includes('grant'))
  const g=await fixture(t,{bindWindowsMxcHandoff(){throw Error('original job unconfirmed')}})
  await assert.rejects(g.start(),/unconfirmed/);assert.ok(!g.log.includes('grant'))
})
test('aborting pending accepts closes only this work and releases a late endpoint',async t=>{
  let release, obtained
  const f=await fixture(t,{async acceptPipe(h){if(h.index===1){await new Promise(r=>{release=r})};return h},closeWindowsMxcPipe(h){if(h.index===1)obtained=true}})
  const g=await fixture(t);const signal=new AbortController()
  const pending=f.start(signal.signal);await Promise.resolve();signal.abort(Error('original work cancelled'));release()
  await assert.rejects(pending,/cancelled/);await Promise.resolve();assert.equal(obtained,true)
  const other=await g.start();assert.ok(other.stdin.writable);assert.ok(!f.log.includes('grant'))
})

test('long business reads and writes use Windows I/O completions and leave the shared Node worker pool available',async t=>{
  let completed=false
  const f=await fixture(t,{
    readPipeStream(){assert.fail('long MXC reads must not hold general Node worker threads')},
    writePipeStream(){assert.fail('long MXC writes must not hold general Node worker threads')},
    async readWindowsMxcPipe(end){if(end.done)return null;end.done=true;return Buffer.from('original')},
    async writeWindowsMxcPipe(){completed=true},
    closeWindowsMxcPipe(){},
  })
  const channel=await f.start();assert.equal((await once(channel.stdout,'data'))[0].toString(),'original')
  await new Promise((resolve,reject)=>channel.stdin.write('one',error=>error?reject(error):resolve()))
  assert.equal(completed,true)
})

test('a witnessed work cannot receive the grant before its own observation is durable and its authority is checked again', async t => {
  for (const outcome of ['durable', 'write failed', 'cancelled', 'authority changed']) {
    const f = await fixture(t)
    const controller = new AbortController()
    let authorised = true
    const waiting = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const current = () => { if (!authorised) throw Error('old authority') }
    const start = f.receiver.accept(f.work, launch, current, controller.signal, async (work, signal) => {
      assert.equal(work, f.work)
      assert.equal(signal.aborted, false)
      assert.ok(f.log.includes('bind'))
      entered.resolve('observer waiting')
      await waiting.promise
      if (outcome === 'write failed') throw Error('original receipt write failed')
    })
    const point = await Promise.race([entered.promise, start.then(() => 'premature grant')])
    assert.equal(point, 'observer waiting')
    assert.ok(!f.log.includes('grant'))
    if (outcome === 'cancelled') controller.abort(Error('cancelled original'))
    if (outcome === 'authority changed') authorised = false
    waiting.resolve()
    if (outcome === 'durable') {
      const channel = await start
      assert.ok(channel.stdin.writable)
      assert.equal(f.log.filter(x => x === 'grant').length, 1)
    } else {
      await assert.rejects(start, /write failed|cancelled original|old authority/)
      assert.ok(!f.log.includes('grant'))
    }
  }
})
