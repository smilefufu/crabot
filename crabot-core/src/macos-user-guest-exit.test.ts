import { describe, expect, it } from 'vitest'
import { macGuestOriginalChildGone } from './macos-user-guest-ordinary.js'

const original = {pid:27,parent:3,owner:'65131',started:'born',executable:'/original/node'}
describe('the charged Mac guest child can settle only after its original close and actual exit', () => {
  const cases = [
    [false,original,true,false], [true,original,true,false], [true,{...original,executable:'/different'},true,false],
    [true,null,false,false], [true,null,true,true], [true,{...original,started:'new-birth'},false,true],
    [true,{...original,started:''},true,false], [true,{...original,pid:28,started:'new-birth'},true,false],
  ] as const
  it.each(cases)('checks close=%s, current=%j, exited=%s', (closed,current,exited,expected) => {
    expect(macGuestOriginalChildGone(closed,original.pid,original,{inspectProcess:()=>current,isProcessExited:()=>exited})).toBe(expected)
  })
  it('holds the original group when kernel inspection fails', () => {
    const unavailable = () => { throw new Error('kernel observation unavailable') }
    expect(macGuestOriginalChildGone(true,27,original,{inspectProcess:unavailable,isProcessExited:()=>true})).toBe(false)
    expect(macGuestOriginalChildGone(true,27,original,{inspectProcess:()=>null,isProcessExited:unavailable})).toBe(false)
  })
  it('holds a PID without an original image until the kernel proves the PID gone', () => {
    expect(macGuestOriginalChildGone(true,27,undefined,{inspectProcess:()=>original,isProcessExited:()=>true})).toBe(false)
    expect(macGuestOriginalChildGone(true,27,undefined,{inspectProcess:()=>null,isProcessExited:()=>true})).toBe(true)
  })
})
