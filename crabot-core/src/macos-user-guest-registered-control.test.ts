import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { macGuestRegisteredControl } from './macos-user-guest-registered-control.js'
import { executionAccountBinding } from './execution-account-binding.js'

const uid = 62001, gid = 62010, data_dir = '/home/private/.crabot/data'
const instance_id = createHash('sha256').update(uid + '\0' + data_dir).digest('hex')
const id = 'f2adddce-b13d-4279-a19d-8c2ebb10f832'
const boot = 'ba0332b1-176c-4de3-a126-a3e79adae411'
const account = { uid, gid, user: 'personal', home: '/home/private', data_dir, port_offset: 0,
  registration_binding: 'c'.repeat(64), enabled: true, autostart: false }
const limits = { nano_cpus: 500000000, memory_bytes: 268435456, pids: 64 }
const parent = { ...limits, parent: 'crabot-execution-u62001-control.slice',
  cgroup_path: '/crabot.slice/crabot-execution.slice/crabot-execution-u62001.slice/crabot-execution-u62001-control.slice' }
const identity = { boot_id: boot, cgroup_inode: '1133', invocation_id: 'd'.repeat(32) }
const control = { instance_id, baseline_id: id, account, wait_ms: 5000, launch: { parent, parent_identity: identity, limits } }
const baseline = { baseline_id: id, instance_id, resources: { memory_bytes: limits.memory_bytes, pids: limits.pids } }
const slot = { instance_id, baseline_id: id, uid, parent, identity }
const provision = {version:1,operation_id:id,uid,instance_id,binding_sha256:executionAccountBinding(account),profile_sha256:'e'.repeat(64),phase:'prepared'}
const selected = { uid, gid, dataDir: data_dir, guestBoot: boot, cgroupInode: '8877', limits }
const workspace = { path: '/run/crabot-execution-workspaces/' + instance_id, volume: '/run/crabot-execution-workspaces' }
function fixture() {
  const source = { current: vi.fn(), accounts: vi.fn(() => [structuredClone(account)]), verify: vi.fn(() => true),
    slot: vi.fn(() => structuredClone(slot)), baseline: vi.fn(() => structuredClone(baseline)), provision:vi.fn(() => structuredClone(provision)),
    core: vi.fn(() => ({ phase: 'idle', launch: null, birth: null, baseline_id: id, instance_id, uid, version: 1 })),
    workspace: vi.fn(() => structuredClone(workspace)), observeWorkspace: vi.fn(() => true), inspectParent: vi.fn(() => true),
  }
  return { source, bind: () => macGuestRegisteredControl(control, selected, source as any) }
}
describe('Mac private guest original single-instance control', () => {
  it('requires the charged parent to be empty before creating the original child and occupied for work', () => {
    const { source } = fixture()
    const binding = macGuestRegisteredControl(control, selected, source as any, 0)
    expect(source.inspectParent).toHaveBeenLastCalledWith(parent, identity, 0)
    binding.requireCurrent()
    expect(source.inspectParent).toHaveBeenLastCalledWith(parent, identity, 1)
  })
  it('derives the only child group from the charged original parent and rechecks the account, workspace, and unused Linux Core slot', () => {
    const t = fixture(), binding = t.bind()
    expect(binding.group).toBe(parent.cgroup_path + '/guest-work')
    expect(binding.requireCurrent()).toBeUndefined()
    expect(t.source.observeWorkspace).toHaveBeenCalledWith({ source: data_dir + '/workspaces/default', target: workspace.path, uid, gid }, expect.any(Function))
    expect(t.source.inspectParent).toHaveBeenCalledWith(parent, identity, 1)
    expect(t.source.current).toHaveBeenCalled()
    t.source.verify.mockReturnValue(false)
    expect(() => binding.requireCurrent()).toThrow()
  })
  it('requires the exact prepared operation and its paired persisted Core row for every request', () => {
    const t=fixture(), current=t.bind()
    t.source.provision.mockReturnValue({ ...provision, operation_id:'3fea2aae-e562-40b4-9909-a95ef126a7e8' })
    expect(() => current.requireCurrent()).toThrow()
    t.source.provision.mockReturnValue(provision)
    t.source.core.mockReturnValue(null as any)
    expect(() => current.requireCurrent()).toThrow()
  })
  it.each([{phase:'unknown'},{version:2},{binding_sha256:'6'.repeat(64)},{profile_sha256:'invalid'},{operation_id:'invalid'}])('refuses an unverified initial provision', change => {
    const t=fixture()
    t.source.provision.mockReturnValue({...provision,...change})
    expect(() => t.bind()).toThrow()
  })
  it.each(['duplicate','rebound','inactive','baseline','slot','limits','other-boot','active-core','mount','parent','changed-workspace','wrong-group'] as const)('refuses %s before dispatch', wrong => {
    const t = fixture(), chosen = structuredClone(selected), c = structuredClone(control)
    if (wrong === 'duplicate') t.source.accounts.mockReturnValue([account, account])
    if (wrong === 'rebound') t.source.accounts.mockReturnValue([{ ...account, data_dir: '/other' }])
    if (wrong === 'inactive') t.source.accounts.mockReturnValue([{ ...account, enabled: false }])
    if (wrong === 'baseline') t.source.baseline.mockReturnValue({ ...baseline, resources: { ...baseline.resources, pids: 3 } })
    if (wrong === 'slot') t.source.slot.mockReturnValue({ ...slot, identity: { ...identity, cgroup_inode: '221' } })
    if (wrong === 'limits') chosen.limits.pids++
    if (wrong === 'other-boot') chosen.guestBoot = '16993fa8-1f0d-4b43-84e5-63cf3fa4b2d1'
    if (wrong === 'active-core') t.source.core.mockReturnValue({ ...t.source.core(), phase: 'running' })
    if (wrong === 'mount') t.source.observeWorkspace.mockReturnValue(false)
    if (wrong === 'parent') t.source.inspectParent.mockReturnValue(false)
    if (wrong === 'changed-workspace') t.source.workspace.mockReturnValue({ ...workspace, path: '/tmp/other' })
    if (wrong === 'wrong-group') c.launch.parent.cgroup_path = '/unrelated'
    expect(() => macGuestRegisteredControl(c, chosen, t.source as any)).toThrow()
  })
})
