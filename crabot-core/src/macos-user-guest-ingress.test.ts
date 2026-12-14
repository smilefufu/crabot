import fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isInstalledMacPrivateGuest } from './macos-user-guest-ingress.js'

const root = '/opt/crabot-user-sandbox/releases/' + 'a'.repeat(64)
describe('only a measured private guest boot can select the guest Root graph', () => {
  const original = Object.getOwnPropertyDescriptor(process,'platform')!
  beforeEach(() => {
    Object.defineProperty(process,'platform',{...original,value:'linux'})
    vi.spyOn(process,'getuid').mockReturnValue(0)
    vi.spyOn(process,'geteuid').mockReturnValue(0)
  })
  afterEach(() => { Object.defineProperty(process,'platform',original); vi.restoreAllMocks() })
  it('does not change a standard Linux Root even when it has the marker or a VSOCK', () => {
    vi.spyOn(fs,'existsSync').mockReturnValue(false)
    const read = vi.spyOn(fs,'readFileSync').mockReturnValue('crabot.mac_guest=1')
    expect(isInstalledMacPrivateGuest(root)).toBe(false)
    expect(read).not.toHaveBeenCalled()
  })
  it('does not select guest work from similarly named files, a wrong scope, or a misspelled marker', () => {
    vi.spyOn(fs,'existsSync').mockReturnValue(true)
    vi.spyOn(fs,'readFileSync').mockReturnValue('rdinit=/init crabot.mac_guest=11\n')
    expect(isInstalledMacPrivateGuest(root)).toBe(false)
    expect(isInstalledMacPrivateGuest('/opt/crabot/releases/'+'a'.repeat(64))).toBe(false)
  })
  it('refuses a claimed but incomplete private guest before opening a work service', () => {
    vi.spyOn(fs,'existsSync').mockReturnValue(true)
    vi.spyOn(fs,'readFileSync').mockReturnValue('rdinit=/init crabot.mac_guest=1')
    vi.spyOn(fs,'readlinkSync').mockReturnValue('/different')
    vi.spyOn(fs,'realpathSync').mockReturnValue('/usr/lib/systemd/systemd')
    expect(()=>isInstalledMacPrivateGuest(root)).toThrow('NOT_READY')
  })
})
