import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { MacUserSandboxVmCarrier } from './macos-user-vm-carrier.js'
import type { MacUserSandboxVmTerminalBinding } from './macos-user-vm-types.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function fixture(event: 'stopped' | 'not_started' = 'stopped') {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-cold-carrier-')))
  const fd = fs.openSync(path.join(directory, 'original'), 'wx+', 0o600)
  cleanups.push(() => { fs.closeSync(fd); fs.rmSync(directory, { recursive: true }) })
  const id = fs.fstatSync(fd, { bigint: true })
  const core: WorkerProcessIdentity = { pid: 3401, parent: 1, owner: String(process.getuid!()), started: '450:23', executable: '/fixture/node' }
  const native: WorkerProcessIdentity = { pid: 3402, parent: core.pid, owner: core.owner, started: '451:24', executable: '/fixture/crabot-user-sandbox-vm' }
  const binding: MacUserSandboxVmTerminalBinding = {
    vm_id: '11111111-1111-4111-8111-111111111111',
    subject: { pid: native.pid, parent_pid: core.pid, parent_started: core.started, owner_uid: Number(core.owner) },
    started: native.started, host_boot_id: '22222222-2222-4222-8222-222222222222',
    terminal: { device: String(id.dev), inode: String(id.ino) },
  }
  fs.writeSync(fd, JSON.stringify({ version: 1, event, vm_id: event === 'stopped' ? binding.vm_id : null,
    subject: binding.subject, started: binding.started, host_boot_id: binding.host_boot_id }))
  const nativeSha256 = 'a'.repeat(64)
  const prior = { nativeSha256, core: { ...core }, native: { ...native }, binding: structuredClone(binding), terminalFd: fd }
  const owner = {
    assertOwner: vi.fn(), requireCurrent: vi.fn(async () => {}), hostBootId: vi.fn(() => binding.host_boot_id),
    bindOriginal: vi.fn(), confirmTerminalDirectory: vi.fn((_binding: MacUserSandboxVmTerminalBinding) => {}),
    previousForRecovery: vi.fn((): typeof prior | null => prior), program: vi.fn((expected?: string) => {
      if (expected !== undefined && expected !== nativeSha256) throw Error('different installed bytes')
      return native.executable
    }),
    inspectProcess: vi.fn(() => null), originalExited: vi.fn((_identity: WorkerProcessIdentity) => true), terminate: vi.fn(),
  }
  const carrier = new MacUserSandboxVmCarrier(owner)
  return { carrier, owner, prior, binding, core, native, fd }
}

describe.skipIf(process.platform !== 'darwin')('macOS VM recovery of the two original process generations', () => {
  it.each(['stopped', 'not_started'] as const)('confirms an original %s with both OS exit observations and the durable terminal', event => {
    const f = fixture(event)
    expect(f.carrier.reobservePrevious(f.binding)).toBe(event)
    expect(f.owner.originalExited.mock.calls.map(([identity]) => identity)).toEqual([f.core, f.native, f.core, f.native])
    expect(f.owner.program.mock.calls).toEqual([[f.prior.nativeSha256], [f.prior.nativeSha256]])
    expect(f.owner.confirmTerminalDirectory).toHaveBeenCalledOnce()
    expect(f.owner.requireCurrent).not.toHaveBeenCalled()
    expect(f.owner.terminate).not.toHaveBeenCalled()
    expect(f.owner.bindOriginal).not.toHaveBeenCalled()
  })

  it.each(['missing', 'requested-vm', 'boot', 'wrong-core', 'wrong-child', 'wrong-owner', 'wrong-image', 'same-path-other-digest', 'wrong-fd',
    'live-core', 'unknown-native', 'writer-lost', 'late-replacement', 'truncated'] as const)('retains the prior reservation on %s', fault => {
    const f = fixture()
    if (fault === 'missing') f.owner.previousForRecovery.mockReturnValue(null)
    if (fault === 'requested-vm') f.binding.vm_id = '33333333-3333-4333-8333-333333333333'
    if (fault === 'boot') f.owner.hostBootId.mockReturnValue('44444444-4444-4444-8444-444444444444')
    if (fault === 'wrong-core') f.prior.core.started = '440:23'
    if (fault === 'wrong-child') f.prior.native.parent = 3403
    if (fault === 'wrong-owner') f.prior.native.owner = '0'
    if (fault === 'wrong-image') f.prior.native.executable = '/fixture/other'
    if (fault === 'same-path-other-digest') f.prior.nativeSha256 = 'b'.repeat(64)
    if (fault === 'wrong-fd') f.prior.terminalFd = 1
    if (fault === 'live-core') f.owner.originalExited.mockImplementation(identity => identity.pid !== f.core.pid)
    if (fault === 'unknown-native') f.owner.originalExited.mockImplementation(identity => identity.pid === f.core.pid)
    if (fault === 'writer-lost') f.owner.confirmTerminalDirectory.mockImplementation(() => { f.owner.assertOwner.mockImplementation(() => { throw Error('lost') }) })
    if (fault === 'late-replacement') f.owner.confirmTerminalDirectory.mockImplementation(() => { f.prior.core.started = '490:23' })
    if (fault === 'truncated') fs.ftruncateSync(f.fd, 0)
    expect(f.carrier.reobservePrevious(f.binding)).toBe('unknown')
    expect(f.owner.terminate).not.toHaveBeenCalled()
    expect(f.owner.bindOriginal).not.toHaveBeenCalled()
  })
})
