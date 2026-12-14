import { describe, expect, it } from 'vitest'
import { macGuestOrdinaryIdentity } from './macos-user-guest-work-authority.js'
const zero = '0000000000000000'
function status(groups: string, override?: string) {
  return ['Uid:\t62001\t62001\t62001\t62001','Gid:\t62010\t62010\t62010\t62010','Groups:\t'+groups,
    'NoNewPrivs:\t1','CapEff:\t'+zero,'CapPrm:\t'+zero,'CapAmb:\t'+zero,'CapInh:\t'+zero]
    .map(line => override && line.startsWith(override.split(':')[0]+':') ? override : line).join('\n')
}
describe('Mac private Linux guest ordinary kernel identity', () => {
  it.each(['','62010','62010 '])('permits the original user with only its own groups', groups => {
    expect(macGuestOrdinaryIdentity(status(groups),62001,62010)).toBe(true)
  })
  it.each(['0','62010 987','987'])('rejects a supplementary privileged or unrelated group', groups => {
    expect(macGuestOrdinaryIdentity(status(groups),62001,62010)).toBe(false)
  })
  it.each(['NoNewPrivs:\t0','CapPrm:\t0000000000000001','CapInh:\t0000000000000200','Uid:\t62001\t0\t62001\t62001'])('rejects %s', changed => {
    expect(macGuestOrdinaryIdentity(status('62010',changed),62001,62010)).toBe(false)
  })
  it('requires the actual Groups field even for an empty supplementary group vector', () => {
    expect(macGuestOrdinaryIdentity(status('').replace('Groups:\t\n',''),62001,62010)).toBe(false)
  })
})
