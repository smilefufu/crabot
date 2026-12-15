import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { MacUserSandboxVmCarrier } from './macos-user-vm-carrier.js'

import type { MacUserSandboxVmTerminalBinding } from './macos-user-vm-types.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const clean of cleanups.splice(0)) clean() })
const mocks = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const id = '11111111-1111-4111-8111-111111111111'

function fixture(options: { holdClose?: boolean; omitStopped?: boolean; neverStarted?: boolean; alter?: (event: any) => void } = {}) {
  const parent: WorkerProcessIdentity = { pid: process.pid, parent: 1, owner: String(process.getuid!()), started: '100:2', executable: '/fixed/node' }
  const peer: WorkerProcessIdentity = { pid: 12345, parent: process.pid, owner: parent.owner, started: '200:3', executable: '/fixed/crabot-user-sandbox-vm' }
  const child = Object.assign(new EventEmitter(), { pid: peer.pid, stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), stdio: [null, null, null, null, null, null, new PassThrough()] })
  const boot = '22222222-2222-4222-8222-222222222222'
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-carrier-test-'))
  const fd = fs.openSync(path.join(directory, 'terminal'), 'wx+', 0o600)
  cleanups.push(() => { fs.closeSync(fd); fs.rmSync(directory, { recursive: true }) })
  const info = fs.fstatSync(fd, { bigint: true })
  const terminal = { device: String(info.dev), inode: String(info.ino) }
  const materials = [100001, 100002, 100003, fd] as const
  const terminalRecord = (event: 'stopped' | 'not_started', vmId: string | null) => {
    fs.ftruncateSync(fd, 0)
    fs.writeSync(fd, JSON.stringify({ version: 1, event, vm_id: vmId, started: peer.started, host_boot_id: boot,
      subject: { pid: peer.pid, parent_pid: parent.pid, parent_started: parent.started, owner_uid: Number(parent.owner) } }), 0)
  }
  const commands: any[] = []
  let exited = false, input = '', spawned = false
  const close = () => {
    if (options.neverStarted && !commands.some(row => row.command === 'configure')) terminalRecord('not_started', null)
    exited = true; child.emit('close', 0, null)
  }
  const event = (frame: any) => {
    if (frame.event === 'stopped') terminalRecord('stopped', frame.vm_id)
    options.alter?.(frame); child.stdout.write(JSON.stringify(frame) + '\n')
  }
  child.stdin.on('data', bytes => {
    input += bytes
    for (;;) {
      const end = input.indexOf('\n'); if (end < 0) return
      const request = JSON.parse(input.slice(0, end)); input = input.slice(end + 1); commands.push(request)
      if (request.command === 'configure') event({ version: 1, event: 'running', vm_id: id, cpu_count: 1, memory_bytes: 1024 ** 3 })
      if (request.command === 'connect') event({ version: 1, event: 'connected', vm_id: id })
      if (request.command === 'stop') {
        if (!options.omitStopped) event({ version: 1, event: 'stopped', vm_id: id })
        if (!options.holdClose) close()
      }
    }
  })
  child.stdin.on('finish', () => { if (!options.holdClose && !exited) close() })
  mocks.spawn.mockReset().mockImplementation(() => {
    spawned = true
    setImmediate(() => {
      child.emit('spawn')
      event({ version: 1, event: 'ready', available: true, subject: {
        pid: peer.pid, parent_pid: parent.pid, parent_started: parent.started, owner_uid: Number(parent.owner),
      } })
    })
    return child
  })
  const host = { assertOwner: vi.fn(), requireCurrent: vi.fn(async () => {}), program: vi.fn(() => peer.executable),
    inspectProcess: vi.fn((pid: number) => pid === parent.pid ? parent : pid === peer.pid && !exited ? peer : null),
    hostBootId: vi.fn(() => boot), bindOriginal: vi.fn((_binding: MacUserSandboxVmTerminalBinding) => {}),
    commitPhysicalOutcome: vi.fn((_binding: MacUserSandboxVmTerminalBinding, _outcome: 'stopped' | 'not_started') => {}),
    confirmTerminalDirectory: vi.fn((_binding: MacUserSandboxVmTerminalBinding) => {
      const dir = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
      try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
    }),
    originalExited: vi.fn(() => exited), terminate: vi.fn(() => { close() }) }
  const carrier = new MacUserSandboxVmCarrier(host)
  const profile = { vm_id: id, cpu_count: 1, memory_bytes: 1024 ** 3, kernel_sha256: 'a'.repeat(64), initrd_sha256: 'b'.repeat(64),
    disk: { device: '1', inode: '2', bytes: 1024 ** 2 }, terminal }
  return { carrier, host, parent, peer, child, commands, profile, materials, terminalRecord, event, close, get spawned() { return spawned } }
}

function nextProducer(previous: ReturnType<typeof fixture>) {
  const next = fixture()
  next.peer.started = '300:4'
  previous.host.inspectProcess.mockImplementation(next.host.inspectProcess)
  previous.host.originalExited.mockImplementation(next.host.originalExited)
  previous.host.confirmTerminalDirectory.mockImplementation(next.host.confirmTerminalDirectory)
  return next
}

describe.skipIf(process.platform !== 'darwin')('Core fixed macOS VM carrier', () => {
  it('binds the real process subject and fixed inherited descriptors; transport is not execution readiness', async () => {
    const f = fixture(), session = await f.carrier.launch(f.profile, f.materials)
    expect(mocks.spawn).toHaveBeenCalledWith('/fixed/crabot-user-sandbox-vm', [], expect.objectContaining({
      cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['pipe', 'pipe', 'pipe', ...f.materials.slice(0, 3), 'pipe', f.materials[3]],
    }))
    expect(f.commands.map(x => x.command)).toEqual(['configure', 'connect'])
    expect(f.commands[0]).toMatchObject({ version: 1, parent_started: f.parent.started, vm_id: id })
    expect(session.transport).toBe(f.child.stdio[6])
    expect(session).not.toHaveProperty('execution_ready')
    expect(await session.stop()).toBe('stopped')
  })
  it('does not dispatch before the original owner and installation are current', async () => {
    const f = fixture(); f.host.requireCurrent.mockRejectedValue(new Error('revoked'))
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.spawned).toBe(false)
  })
  it.each(['pid', 'parent_pid', 'parent_started', 'owner_uid', 'extra'])('rejects a false ready subject %s before configure', async key => {
    const f = fixture({ alter: frame => { if (frame.event === 'ready') frame.subject[key] = key === 'parent_started' ? 'wrong' : 0 } })
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.commands).toEqual([])
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
  })
  it.each(['vm_id', 'memory_bytes', 'cpu_count', 'extra'])('rejects mismatched running %s before connect', async key => {
    const f = fixture({ alter: frame => { if (frame.event === 'running') frame[key] = key === 'vm_id' ? '22222222-2222-4222-8222-222222222222' : 2 } })
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.commands.some(x => x.command === 'connect')).toBe(false)
  })
  it('requires actual close as well as stopped and retains the unique attempt meanwhile', async () => {
    const f = fixture({ holdClose: true }), session = await f.carrier.launch(f.profile, f.materials)
    let finished = false
    const result = session.stop().then(value => { finished = true; return value })
    await tick(); expect(finished).toBe(false)
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    f.close(); expect(await result).toBe('stopped')
  })
  it('keeps a closed process without stopped unknown; closing a transport never returns resources', async () => {
    const f = fixture({ omitStopped: true }), session = await f.carrier.launch(f.profile, f.materials)
    expect(await session.stop()).toBe('unknown')
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
  })
  it('holds the attempt after a failed durable settlement and retries the original once without issuing a new command', async () => {
    const f = fixture(), current = await f.carrier.launch(f.profile, f.materials)
    f.host.commitPhysicalOutcome.mockImplementationOnce(() => { throw Error('storage unavailable') })
    expect(await current.stop()).toBe('unknown')
    const bound = f.host.bindOriginal.mock.calls[0][0]
    expect(f.host.commitPhysicalOutcome).toHaveBeenCalledWith(bound, 'stopped')
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.carrier.reobserve({ ...bound, started: '999:1' })).toBe('unknown')
    expect(f.host.commitPhysicalOutcome).toHaveBeenCalledTimes(1)
    expect(f.carrier.reobserve(bound)).toBe('stopped')
    expect(f.host.commitPhysicalOutcome).toHaveBeenCalledTimes(2)
    expect(f.commands.map(frame => frame.command)).toEqual(['configure', 'connect', 'stop'])
  })
  it('cannot certify exit from a close callback when the original OS generation remains unknown', async () => {
    const f = fixture(), session = await f.carrier.launch(f.profile, f.materials)
    f.host.originalExited.mockReturnValue(false)
    expect(await session.stop()).toBe('unknown')
  })
  it('can observe an original stopped VM after a native failure without writing to its ended control input', async () => {
    const f = fixture({ holdClose: true }), session = await f.carrier.launch(f.profile, f.materials)
    f.event({ version: 1, event: 'failed', vm_id: id, code: 'CONTROL_LOST' })
    const stopping = session.stop(); await tick()
    f.event({ version: 1, event: 'stopped', vm_id: id }); f.close()
    expect(await stopping).toBe('stopped')
    expect(f.commands.map(x => x.command)).toEqual(['configure', 'connect'])
  })
  it('stops the original carrier after ownership is revoked without launching a replacement', async () => {
    const f = fixture(), session = await f.carrier.launch(f.profile, f.materials)
    f.host.requireCurrent.mockRejectedValue(new Error('revoked'))
    expect(await session.stop()).toBe('stopped')
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
  })
  it('cannot release a newer live attempt by stopping the already-stopped old session again', async () => {
    const f = fixture(), old = await f.carrier.launch(f.profile, f.materials)
    expect(await old.stop()).toBe('stopped')
    const next = nextProducer(f)
    const current = await f.carrier.launch(next.profile, next.materials)
    expect(await old.stop()).toBe('stopped')
    await expect(f.carrier.launch(next.profile, next.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(await current.stop()).toBe('stopped')
  })
  it('rechecks original authority before connect and still closes that original VM', async () => {
    const f = fixture()
    f.host.requireCurrent.mockResolvedValueOnce().mockResolvedValueOnce().mockRejectedValue(new Error('revoked'))
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.commands.map(x => x.command)).toEqual(['configure', 'stop'])
    const [original] = f.host.bindOriginal.mock.calls[0]
    expect(f.host.commitPhysicalOutcome.mock.calls).toEqual([[original, 'stopped']])
  })
  it('holds the original VM across control loss before connect until its exit and receipt are confirmed', async () => {
    const f = fixture({ holdClose: true })
    const inputClosed = once(f.child.stdin, 'finish')
    f.host.requireCurrent.mockResolvedValueOnce().mockResolvedValueOnce().mockImplementationOnce(async () => {
      f.event({ version: 1, event: 'failed', vm_id: id, code: 'CONTROL_LOST' })
    })
    const opening = expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    await inputClosed
    const [original] = f.host.bindOriginal.mock.calls[0]
    f.terminalRecord('stopped', id)
    expect(f.carrier.reobserve(original)).toBe('unknown')

    const later = { ...f.profile, vm_id: '33333333-3333-4333-8333-333333333333' }
    await expect(f.carrier.launch(later, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    f.host.originalExited.mockReturnValue(false)
    f.close()
    await opening
    expect(f.carrier.reobserve(original)).toBe('unknown')
    await expect(f.carrier.launch(later, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(mocks.spawn).toHaveBeenCalledTimes(1)

    f.host.originalExited.mockReturnValue(true)
    expect(f.carrier.reobserve({ ...original, vm_id: later.vm_id })).toBe('unknown')
    expect(f.host.commitPhysicalOutcome).not.toHaveBeenCalled()
    expect(f.carrier.reobserve(original)).toBe('stopped')
    expect(f.host.commitPhysicalOutcome.mock.calls).toEqual([[original, 'stopped']])
    expect(f.commands.map(frame => frame.command)).toEqual(['configure'])
  })
  it('captures the original producer before configure and refuses an unconfirmed binding', async () => {
    const f = fixture({ neverStarted: true })
    f.host.bindOriginal.mockImplementation(() => { throw Error('original binding not saved') })
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.host.bindOriginal).toHaveBeenCalledOnce()
    expect(f.commands).toEqual([])
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
  })
  it('preserves startup failure and clears the attempt when the original closed without starting', async () => {
    const f = fixture({ neverStarted: true })
    f.host.requireCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error('stale installation'))
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.commands).toEqual([])
    expect(f.host.confirmTerminalDirectory).toHaveBeenCalledOnce()
    const next = nextProducer(f)
    const session = await f.carrier.launch(next.profile, next.materials)
    expect(await session.stop()).toBe('stopped')
  })
  it('reobserves only the exact original binding and never sends another control request', async () => {
    const f = fixture({ neverStarted: true })
    f.host.requireCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error('changed'))
    f.host.originalExited.mockReturnValue(false)
    await expect(f.carrier.launch(f.profile, f.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    const binding = f.host.bindOriginal.mock.calls[0][0]
    expect(f.carrier.reobserve(binding)).toBe('unknown')
    f.host.originalExited.mockReturnValue(true)
    expect(f.carrier.reobserve({ ...binding, started: '999:1' })).toBe('unknown')
    expect(f.carrier.reobserve(binding)).toBe('not_started')
    expect(f.commands).toEqual([])
    expect(f.host.terminate).not.toHaveBeenCalled()
    const next = nextProducer(f)
    const live = await f.carrier.launch(next.profile, next.materials)
    expect(f.carrier.reobserve(binding)).toBe('unknown')
    await expect(f.carrier.launch(next.profile, next.materials)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(await live.stop()).toBe('stopped')
  })
  it('requires original close and rejects not_started after the host observed running', async () => {
    const f = fixture({ holdClose: true, omitStopped: true })
    const live = await f.carrier.launch(f.profile, f.materials)
    const binding = f.host.bindOriginal.mock.calls[0][0]
    const stopping = live.stop()
    f.terminalRecord('stopped', id)
    expect(f.carrier.reobserve(binding)).toBe('unknown')
    f.close()
    expect(await stopping).toBe('unknown')
    f.terminalRecord('not_started', id)
    expect(f.carrier.reobserve(binding)).toBe('unknown')
    f.terminalRecord('stopped', id)
    expect(f.carrier.reobserve(binding)).toBe('stopped')
    expect(f.commands.map(x => x.command)).toEqual(['configure', 'connect', 'stop'])
  })
  it('rejects invalid material and profile input without creating a child', async () => {
    const f = fixture()
    await expect(f.carrier.launch(f.profile, [31, 31, 33, 34])).rejects.toMatchObject({ code: 'NOT_READY' })
    await expect(f.carrier.launch({ ...f.profile, disk: { ...f.profile.disk, inode: '1'.repeat(8193) } }, [31, 32, 33, 34]))
      .rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.spawned).toBe(false)
  })
  it('bounds stdout and refuses unsolicited duplicate facts', async () => {
    for (const bytes of [Buffer.alloc(8193, 0x61), Buffer.from(JSON.stringify({ version: 1, event: 'connected', vm_id: id }) + '\n')]) {
      const f = fixture(), session = await f.carrier.launch(f.profile, f.materials)
      f.child.stdout.write(bytes)
      expect(await session.stop()).toBe('unknown')
      expect(f.commands.filter(x => x.command === 'connect')).toHaveLength(1)
    }
  })
})
