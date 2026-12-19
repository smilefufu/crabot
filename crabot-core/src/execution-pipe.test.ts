import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const mocks=vi.hoisted(()=>({sockets:[] as any[]}))
vi.mock('ws',async()=>{
  const {EventEmitter}=await import('node:events')
  class Socket extends EventEmitter {
    static OPEN=1
    readyState=1
    paused=false
    destroyed=false
    hold=false
    writes:Array<{bytes:Buffer;callback:(error?:Error)=>void}>=[]
    constructor(readonly url:string,readonly options:any){super();mocks.sockets.push(this)}
    send(bytes:Buffer,_options:unknown,callback:(error?:Error)=>void){this.writes.push({bytes,callback});if(!this.hold)callback()}
    pause(){this.paused=true}
    resume(){this.paused=false}
    terminate(){if(!this.destroyed){this.destroyed=true;this.readyState=3;this.emit('close')}}
  }
  return {default:Socket}
})
import { ExecutionPipe, ExecutionPipeBudget } from './execution-pipe.js'

const session='70000000-0000-4000-8000-000000000001'
const endpoint={address:'http://127.0.0.1:41234',headers:{'X-EXECD-ACCESS-TOKEN':'private'}}
const limits={frameBytes:1024,bufferBytes:8192,pendingBytes:128,openMs:50,writeMs:50}
const pipes:ExecutionPipe[]=[]
const text=(socket:any,value:unknown)=>socket.emit('message',Buffer.from(JSON.stringify(value)),false)
const output=(socket:any,stream:number,bytes:Buffer)=>socket.emit('message',Buffer.concat([Buffer.from([stream]),bytes]),true)
async function fixture(overrides={},budget=new ExecutionPipeBudget(1e6,7e5)) {
  const unknown=vi.fn(),pending=ExecutionPipe.open(endpoint,session,'a',budget,{...limits,...overrides},unknown)
  const socket=mocks.sockets[mocks.sockets.length-1]
  text(socket,{type:'connected',session_id:session,mode:'pipe',role:'holder'})
  const pipe=await pending;pipes.push(pipe)
  return {pipe,socket,unknown,budget}
}
beforeEach(()=>{mocks.sockets.length=0})
afterEach(()=>{for(const pipe of pipes.splice(0))pipe.close();vi.useRealTimers()})

describe('bounded fresh execd pipe transport',()=>{
  it('sets finite websocket allocation/handshake limits and sends only raw stdin on its original holder',async()=>{
    const {pipe,socket}=await fixture()
    expect(socket.url).toBe('ws://127.0.0.1:41234/pty/'+session+'/ws?pty=0')
    expect(socket.options).toMatchObject({maxPayload:1024,perMessageDeflate:false,followRedirects:false,handshakeTimeout:50,maxHeaderSize:8192,headers:endpoint.headers})
    await pipe.write(Buffer.from('中文'))
    expect(socket.writes[0].bytes).toEqual(Buffer.concat([Buffer.from([0]),Buffer.from('中文')]))
    expect(socket.writes).toHaveLength(1)
  })
  it('preserves independent stdout/stderr raw offsets, split UTF8 and the observed leader exit code',async()=>{
    const {pipe,socket,unknown}=await fixture(),bytes=Buffer.from('你好')
    output(socket,1,bytes.subarray(0,2));output(socket,1,bytes.subarray(2));output(socket,2,Buffer.from('warn'))
    text(socket,{type:'exit',exit_code:7});socket.terminate()
    const first=pipe.read(0,3),rest=pipe.read(first.next_offset,32768)
    expect(first.next_offset).toBe(3)
    expect(Buffer.concat([...first.chunks,...rest.chunks].filter(chunk=>chunk.stream==='stdout').map(chunk=>Buffer.from(chunk.data_base64,'base64')))).toEqual(bytes)
    expect(rest.chunks[rest.chunks.length-1].stream).toBe('stderr')
    expect(rest).toMatchObject({next_offset:10,eof:true,exit_code:7})
    expect(unknown).not.toHaveBeenCalled()
  })
  it('handles repeated ring wrap and partial acknowledgements without loss, duplication or stream mixing',async()=>{
    const {pipe,socket,unknown}=await fixture(),model:Array<{byte:number;stream:string}>=[]
    let cursor=0,seed=7
    const next=()=>{seed=(seed*1664525+1013904223)>>>0;return seed}
    const read=()=>{
      const result=pipe.read(cursor,1+next()%53)
      let expected=cursor
      for(const chunk of result.chunks) {
        expect(chunk.offset).toBe(expected)
        for(const byte of Buffer.from(chunk.data_base64,'base64')) {
          expect({byte,stream:chunk.stream}).toEqual(model[expected]);expected++
        }
      }
      expect(result.next_offset).toBe(expected);cursor=expected
    }
    for(let n=0;n<4000;n++) {
      const stream=next()%2+1,bytes=Buffer.alloc(1+next()%47,next()%256)
      output(socket,stream,bytes)
      for(const byte of bytes)model.push({byte,stream:stream===1?'stdout':'stderr'})
      if(n%17===0)while(cursor<model.length)read()
    }
    while(cursor<model.length)read()
    text(socket,{type:'exit',exit_code:0})
    expect(pipe.read(cursor,1)).toMatchObject({chunks:[],next_offset:cursor,eof:true,exit_code:0})
    expect(unknown).not.toHaveBeenCalled()
  })
  it('bounds tiny alternating frame records and applies backpressure until acknowledged',async()=>{
    const {pipe,socket,unknown}=await fixture()
    for(let n=0;n<1200;n++)output(socket,n%2+1,Buffer.from([n%256]))
    expect(socket.paused).toBe(true)
    const first=pipe.read(0,32768)
    expect(first.chunks).toHaveLength(128);expect(first.next_offset).toBe(128)
    let cursor=first.next_offset
    while(cursor<1200)cursor=pipe.read(cursor,32768).next_offset
    pipe.read(cursor,1)
    expect(socket.paused).toBe(false);expect(unknown).not.toHaveBeenCalled()
    expect(()=>pipe.read(0,1)).toThrow('OUTCOME_UNKNOWN')
  })
  it('does not turn a channel close into EOF or successful domain termination',async()=>{
    const {pipe,socket,unknown}=await fixture()
    output(socket,1,Buffer.from('partial'));socket.terminate()
    expect(pipe.read(0,10)).toMatchObject({eof:false,exit_code:null,next_offset:7})
    expect(()=>pipe.read(7,10)).toThrow('OUTCOME_UNKNOWN')
    await expect(pipe.write(Buffer.from('retry'))).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(unknown).toHaveBeenCalledTimes(1)
  })
  it('rejects replay, oversized and invalid frames with one unknown notification',async()=>{
    for(const bytes of [Buffer.from([3,0,0]),Buffer.alloc(1025,1),Buffer.from([9,1])]) {
      const {pipe,socket,unknown}=await fixture()
      socket.emit('message',bytes,true);socket.emit('error',new Error('raw secret'))
      expect(unknown).toHaveBeenCalledTimes(1);expect(socket.destroyed).toBe(true)
      expect(()=>pipe.read(0,1)).toThrow('OUTCOME_UNKNOWN')
    }
  })
  it('does not attach as a viewer, take over another session, or silently retry the handshake',async()=>{
    const unknown=vi.fn(),pending=ExecutionPipe.open(endpoint,session,'a',new ExecutionPipeBudget(1e6,1e6),limits,unknown)
    const socket=mocks.sockets[0]
    text(socket,{type:'connected',session_id:session,mode:'pipe',role:'viewer'})
    await expect(pending).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(unknown).toHaveBeenCalledTimes(1);expect(mocks.sockets).toHaveLength(1)
  })
  it('settles timed-out writes once, ignores late callbacks and sends nothing again',async()=>{
    vi.useFakeTimers()
    const {pipe,socket,unknown}=await fixture();socket.hold=true
    const pending=pipe.write(Buffer.from('one')),rejected=expect(pending).rejects.toThrow('OUTCOME_UNKNOWN')
    await vi.advanceTimersByTimeAsync(51);await rejected
    socket.writes[0].callback()
    expect(socket.writes).toHaveLength(1);expect(unknown).toHaveBeenCalledTimes(1)
    await expect(pipe.write(Buffer.from('two'))).rejects.toThrow('OUTCOME_UNKNOWN')
  })
  it('keeps output memory charged after leader exit and returns the exact lease only on disposal',async()=>{
    const cost=limits.bufferBytes+limits.pendingBytes+2*limits.frameBytes+65536,budget=new ExecutionPipeBudget(cost,cost)
    const {pipe,socket}=await fixture({},budget);text(socket,{type:'exit',exit_code:0})
    expect(()=>budget.reserve('a',1)).toThrow('CAPACITY_WAIT')
    pipe.close();pipe.close()
    const release=budget.reserve('a',cost);release();release()
    const again=budget.reserve('b',cost);again()
  })
})
