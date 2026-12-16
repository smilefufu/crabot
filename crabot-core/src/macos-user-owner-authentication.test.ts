import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { RuntimeRpcError, type WorkerProcessIdentity } from 'crabot-shared'
import type { UserSandboxChange } from 'crabot-shared/dist/user-sandbox-setting.js'
import { createMacUserOwnerAuthentication, MacUserOwnerAuthentication } from './macos-user-owner-authentication.js'
import { originalMacOwnerProgram } from './macos-managed-core.js'

const mocks = vi.hoisted(() => ({ execFile: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile: mocks.execFile }))
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

function fixture(options: { holdClose?: boolean; alter?: (frames: any[]) => void; stderr?: string } = {}) {
  const parent: WorkerProcessIdentity = { pid: process.pid, parent: 1, owner: '502', started: '100:2', executable: '/fixed/node' }
  const peer: WorkerProcessIdentity = { pid: 12345, parent: process.pid, owner: '502', started: '200:3', executable: '/fixed/crabot-user-sandbox-owner' }
  const change: UserSandboxChange = { challenge_id: '11111111-1111-4111-8111-111111111111',
    installation_id: '22222222-2222-4222-8222-222222222222', owner: '502', admin_runtime_id: 'admin-original',
    human_session: 'human-original', desired_policy: 'disabled', expected_revision: 0, expires_at: Date.now() + 30_000 }
  const requireCurrent = vi.fn(async (_change: Readonly<UserSandboxChange>, _signal: AbortSignal) => {})
  let child: EventEmitter & { pid: number; stdin: PassThrough; kill: ReturnType<typeof vi.fn> }
  let callback: (error: Error | null, stdout: string, stderr: string) => void
  let input = '', request: any, launch: any
  mocks.execFile.mockReset().mockImplementation((program, args, config, cb) => {
    callback = cb; launch = { program, args, config }
    child = Object.assign(new EventEmitter(), { pid: peer.pid, stdin: new PassThrough(), kill: vi.fn(() => {
      callback(new Error('stopped'), '', ''); child.emit('close')
    }) })
    child.stdin.on('data', bytes => { input += bytes })
    child.stdin.on('finish', () => {
      request = JSON.parse(input)
      const subject = { pid: peer.pid, parent_pid: parent.pid, parent_started: '100:2', owner_uid: 502,
        audit_session: 123, security_session: 123 }
      const frames = [{ version: 1, stage: 'ready', available: true, subject },
        { version: 1, stage: 'result', challenge_sha256: request.challenge_sha256, outcome: 'authenticated', subject: { ...subject } }]
      options.alter?.(frames)
      callback(null, frames.map(frame => JSON.stringify(frame)).join('\n') + '\n', options.stderr || '')
      if (!options.holdClose) child.emit('close')
    })
    config.signal.addEventListener('abort', () => { callback(new Error('aborted'), '', ''); if (!options.holdClose) child.emit('close') }, { once: true })
    setImmediate(() => child.emit('spawn'))
    return child
  })
  const host = { assertOwner: vi.fn(), requireCurrent, program: () => peer.executable,
    inspectProcess: vi.fn((pid: number) => pid === parent.pid ? parent : pid === peer.pid ? peer : null) }
  const auth = new MacUserOwnerAuthentication(host)
  return { auth, host, parent, peer, change, requireCurrent, get child() { return child },
    get request() { return request }, get launch() { return launch } }
}

describe.skipIf(process.platform !== 'darwin')('fixed macOS owner authentication caller', () => {
  it('preserves the original owner facility methods and their receiver', () => {
    const owner = new class {
      checks = 0
      assertOwner() { this.checks++ }
      async requireCurrent() {}
    }()
    createMacUserOwnerAuthentication(fileURLToPath(new URL('../../', import.meta.url)), owner)
    expect(owner.checks).toBe(1)
  })
  it('binds all challenge values to one fixed native request and rechecks the original human', async () => {
    const f = fixture()
    await f.auth.authenticate(f.change, new AbortController().signal)
    expect(f.requireCurrent).toHaveBeenCalledTimes(3)
    expect(f.request).toMatchObject({ version: 1, purpose: 'disable_user_sandbox', owner_uid: 502, expires_at: f.change.expires_at })
    expect(f.request.challenge_sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(f.launch).toMatchObject({ program: '/fixed/crabot-user-sandbox-owner', args: [], config: {
      env: { PATH: '/usr/bin:/bin', LANG: 'C' }, cwd: '/', killSignal: 'SIGKILL', maxBuffer: 16384,
    } })
    expect(Object.isFrozen(f.requireCurrent.mock.calls[0][0])).toBe(true)
  })

  it('binds an installed helper to the physical original observed across the full release check', () => {
    mocks.execFile.mockClear()
    const root = fs.realpathSync(fs.mkdtempSync('/private/tmp/crabot-mac-owner-sealed-'))
    const file = path.join(root, 'crabot-native/build/Release/crabot-user-sandbox-owner')
    const host = { assertOwner() {}, async requireCurrent() {} }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      expect(originalMacOwnerProgram(root)).toBeUndefined()
      fs.writeFileSync(file, 'original', { mode: 0o700 })
      const observed = originalMacOwnerProgram(root)!
      expect(observed()).toBe(file)
      expect(() => createMacUserOwnerAuthentication(root, host, observed)).not.toThrow()
      expect(() => createMacUserOwnerAuthentication(root, host)).toThrow()
      const secondRoot = path.join(root, 'second'), other = path.join(secondRoot, path.relative(root, file))
      fs.mkdirSync(path.dirname(other), { recursive: true })
      fs.copyFileSync(file, other)
      expect(() => createMacUserOwnerAuthentication(secondRoot, host, observed)).toThrow()
      fs.writeFileSync(file, 'changed!')
      expect(observed()).toBeUndefined()
      expect(() => createMacUserOwnerAuthentication(root, host, observed)).toThrow()
      fs.unlinkSync(file)
      fs.writeFileSync(file, 'original', { mode: 0o700 })
      expect(observed()).toBeUndefined()
      expect(mocks.execFile).not.toHaveBeenCalled()
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it('rejects changes to the original authentication executable while rechecking the human before launch', async () => {
    const f = fixture(), root = fs.realpathSync(fs.mkdtempSync('/private/tmp/crabot-mac-auth-original-'))
    f.change.owner = String(process.getuid!())
    const directory = path.join(root, 'crabot-native/build/Release'), program = path.join(directory, 'crabot-user-sandbox-owner')
    try {
      fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(program, 'original', { mode: 0o700 })
      for (const replace of [true, false]) {
        let checks = 0
        const host = { assertOwner() {}, async requireCurrent() {
          if (checks++) return
          if (replace) { fs.renameSync(program, program + '.saved'); fs.copyFileSync(program + '.saved', program) }
          else fs.writeFileSync(program, 'modified')
        } }
        const auth = createMacUserOwnerAuthentication(root, host, originalMacOwnerProgram(root))
        await expect(auth.authenticate(f.change, new AbortController().signal)).rejects.toMatchObject({ code: 'NOT_READY' })
        expect(mocks.execFile).not.toHaveBeenCalled()
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it.each(['owner', 'expires_at', 'extra'] as const)('rejects invalid %s before dispatch', async field => {
    const f = fixture(), input = { ...f.change, [field]: field === 'owner' ? '0' : field === 'expires_at' ? 0 : true }
    await expect(f.auth.authenticate(input, new AbortController().signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it('does not spawn after human verification is revoked', async () => {
    const f = fixture(); f.requireCurrent.mockRejectedValue(new Error('revoked-private-detail'))
    await expect(f.auth.authenticate(f.change, new AbortController().signal)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it('keeps the attempt occupied until actual close, after the result callback', async () => {
    const f = fixture({ holdClose: true }), signal = new AbortController().signal
    let finished = false
    const result = f.auth.authenticate(f.change, signal).then(() => { finished = true })
    await tick(); await tick()
    expect(finished).toBe(false)
    await expect(f.auth.authenticate(f.change, signal)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    f.child.emit('close'); await result; expect(finished).toBe(true)
  })

  it('does not release an aborted attempt before its original child closes', async () => {
    const f = fixture({ holdClose: true }), controller = new AbortController()
    const result = f.auth.authenticate(f.change, controller.signal)
    await tick(); await tick(); controller.abort()
    await expect(f.auth.authenticate(f.change, new AbortController().signal)).rejects.toMatchObject({ code: 'NOT_READY' })
    f.child.emit('close')
    await expect(result).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(mocks.execFile).toHaveBeenCalledTimes(1)
  })

  it.each(['nonce', 'subject', 'extra', 'unknown-outcome'] as const)('refuses %s in the native result', async kind => {
    const f = fixture({ alter: frames => {
      if (kind === 'nonce') frames[1].challenge_sha256 = 'b'.repeat(64)
      if (kind === 'subject') frames[1].subject.audit_session++
      if (kind === 'extra') frames[1].unsafe = true
      if (kind === 'unknown-outcome') frames[1].outcome = 'anything'
    } })
    await expect(f.auth.authenticate(f.change, new AbortController().signal)).rejects.toMatchObject({ code: 'NOT_READY' })
  })

  it('captures the original parent identity instead of a mutable observation object', async () => {
    const f = fixture(); f.requireCurrent.mockImplementation(async () => {
      if (f.requireCurrent.mock.calls.length === 3) f.parent.started = 'replacement:9'
    })
    await expect(f.auth.authenticate(f.change, new AbortController().signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('bounds stdout and stderr together without exposing raw diagnostics', async () => {
    const f = fixture({ stderr: 'x'.repeat(16000) })
    await expect(f.auth.authenticate(f.change, new AbortController().signal)).rejects.toMatchObject({ code: 'NOT_READY' })
  })

  it('does not send a request after the inspected child identity changes', async () => {
    const f = fixture(); f.requireCurrent.mockImplementation(async () => {
      if (f.requireCurrent.mock.calls.length === 2) f.peer.started = 'replacement:4'
    })
    await expect(f.auth.authenticate(f.change, new AbortController().signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.request).toBeUndefined(); expect(f.child.kill).toHaveBeenCalledOnce()
  })

  it('does not accept an authenticated result after the original human was revoked', async () => {
    const f = fixture(); f.requireCurrent.mockImplementation(async () => {
      if (f.requireCurrent.mock.calls.length === 3) throw new RuntimeRpcError('FORBIDDEN', 'revoked')
    })
    await expect(f.auth.authenticate(f.change, new AbortController().signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('binds the result digest to the original human login, not only the challenge ID', async () => {
    const first = fixture(); await first.auth.authenticate(first.change, new AbortController().signal)
    const old = first.request.challenge_sha256
    const second = fixture({ alter: frames => { frames[1].challenge_sha256 = old } })
    second.change.human_session = 'another-human'
    await expect(second.auth.authenticate(second.change, new AbortController().signal)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(second.request.challenge_sha256).not.toBe(old)
  })

  it('ignores a late pre-dispatch human check after the original child closed', async () => {
    const f = fixture(); let finish!: () => void, entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    f.requireCurrent.mockImplementation(async () => {
      if (f.requireCurrent.mock.calls.length === 2) {
        entered(); await new Promise<void>(resolve => { finish = resolve })
      }
    })
    const result = f.auth.authenticate(f.change, new AbortController().signal)
    await waiting; f.child.emit('close')
    await expect(result).rejects.toMatchObject({ code: 'NOT_READY' })
    finish(); await tick()
    expect(f.request).toBeUndefined(); expect(f.child.kill).not.toHaveBeenCalled()
  })
})
