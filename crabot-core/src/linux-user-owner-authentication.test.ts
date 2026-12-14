import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { LinuxUserOwnerAuthentication } from './linux-user-owner-authentication.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
afterEach(() => { vi.restoreAllMocks();vi.unstubAllGlobals() })

function fixture() {
  vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 0 })
  const peer = { pid: 230, parent: 1, owner: '1000', started: 'original-birth', executable: '/opt/crabot/node' }
  const subject = { bus_name: ':1.230', bus_id: 'a'.repeat(32), peer }, signal = new AbortController()
  const host = { assertOwner: vi.fn(), currentSubject: vi.fn(async () => structuredClone(subject)),
    inspectProcess: vi.fn(() => structuredClone(peer)) }
  const change = { challenge_id: '11111111-1111-4111-8111-111111111111', expires_at: Date.now() + 60_000,
    installation_id: '22222222-2222-4222-8222-222222222222', owner: '1000', admin_runtime_id: 'admin-1',
    human_session: 'human-1', desired_policy: 'disabled' as const, expected_revision: 0 }
  const checks: number[] = [], calls: { args: string[]; options: any }[] = []
  let mutate: (response: any, args: string[]) => any = response => response
  vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: any, callback: any) => {
    expect(file).toBe('/usr/bin/busctl');calls.push({ args, options })
    let type: string, value: any
    if (args.includes('CheckAuthorization')) {
      expect(args[9]).toBe('(sa{sv})sa{ss}us')
      const flags = Number(args.at(-2));checks.push(flags)
      type = '(bba{ss})';value = [flags === 1, flags === 0, {}]
    } else if (args.includes('get-property')) {
      const properties: Record<string, [string, any]> = {
        UID: ['u', 1000], Display: ['(so)', ['4', '/org/freedesktop/login1/session/_4']],
        User: ['(uo)', [1000, '/org/freedesktop/login1/user/_1000']], Id: ['s', '4'],
        Active: ['b', true], Remote: ['b', false], Seat: ['(so)', ['seat0', '/org/freedesktop/login1/seat/seat0']], Type: ['s', 'tty'], TimestampMonotonic: ['t', 123000],
      }
      ;[type, value] = properties[args.at(-1)!]!
    } else if (args.includes('GetId')) {
      type = 's';value = 'a'.repeat(32)
    } else {
      ;[type, value] = { GetNameOwner: ['s', ':1.230'], GetConnectionUnixUser: ['u', 1000],
        GetConnectionUnixProcessID: ['u', 230], GetUserByPID: ['o', '/org/freedesktop/login1/user/_1000'] }[args.at(-3)!]! as [string, any]
      if (args.includes('GetNameOwner') && args.at(-1) === 'org.freedesktop.login1') value = ':1.2'
    }
    const response = mutate({ type, data: args.includes('get-property') ? value : [value] }, args)
    const child = new EventEmitter()
    queueMicrotask(() => { callback(null, typeof response === 'string' ? response : JSON.stringify(response), '');child.emit('close') })
    return child as any
  }) as any)
  return { host, change, subject, signal, checks, calls,
    mutate: (fn: typeof mutate) => { mutate = fn }, auth: new LinuxUserOwnerAuthentication(host) }
}

describe('fixed native Linux owner authentication', () => {
  it.each(['current', 'original bus', 'local seat', 'helper birth', 'cancelled', 'expired'])(
    'rechecks the authenticated native subject before consuming the receipt (%s)', async cause => {
      const f = fixture()
      const verify = await f.auth.authenticate(f.change, f.signal.signal)
      if (cause === 'original bus') f.host.currentSubject.mockResolvedValueOnce({ ...f.subject, bus_id: 'b'.repeat(32) })
      if (cause === 'local seat') f.mutate((response, args) => {
        if (args.at(-1) === 'TimestampMonotonic') response.data = 123001
        return response
      })
      if (cause === 'helper birth') f.host.inspectProcess.mockReturnValueOnce({ ...f.subject.peer, started: 'replacement' })
      if (cause === 'cancelled') f.signal.abort()
      if (cause === 'expired') vi.spyOn(Date, 'now').mockReturnValue(f.change.expires_at)
      if (cause === 'current') await expect(verify()).resolves.toBeUndefined()
      else await expect(verify()).rejects.toHaveProperty('code', 'FORBIDDEN')
      expect(f.checks).toEqual([0, 1, 0])
    })
  it('requires explicit fixed-action authentication, the same native subject, and no retained grant', async () => {
    const f = fixture()
    await f.auth.authenticate(f.change, f.signal.signal)
    expect(f.checks).toEqual([0, 1, 0])
    expect(f.host.currentSubject).toHaveBeenCalledTimes(2)
    for (const { args, options } of f.calls) {
      expect(args.slice(0, 3)).toEqual(['--system', '--json=short', '--allow-interactive-authorization=no'])
      expect(options).toMatchObject({ env: { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' },
        cwd: '/', maxBuffer: 8192, killSignal: 'SIGKILL', signal: f.signal.signal })
      expect(options.timeout).toBeGreaterThan(0);expect(options.timeout).toBeLessThanOrEqual(55_000)
      expect(args[3]).toBe('--timeout=' + options.timeout + 'ms')
    }
    expect(f.calls.filter(x => x.args.includes('CheckAuthorization')).every(x => x.args.includes('org.crabot.user-sandbox.disable'))).toBe(true)
  })
  it.each(['Active', 'Remote', 'User', 'Seat', 'Type'])('refuses an invalid original native session %s', async property => {
    const f = fixture()
    f.mutate((response, args) => {
      if (args.includes('get-property') && args.at(-1) === property) response.data = { Active: false, Remote: true,
        User: [1001, '/org/freedesktop/login1/user/_1001'], Seat: ['', '/'], Type: 'unspecified' }[property]
      return response
    })
    await expect(f.auth.authenticate(f.change, f.signal.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.checks).toEqual([])
  })
  it.each(['preauthorized', 'retained', 'refused', 'missing-agent', 'cached-after'])('rejects native outcome %s', async scenario => {
    const f = fixture()
    f.mutate((response, args) => {
      if (args.includes('CheckAuthorization')) {
        const count = f.checks.length
        if (scenario === 'preauthorized' && count === 1 || scenario === 'cached-after' && count === 3) response.data = [[true, false, {}]]
        if (scenario === 'retained' && count === 2) response.data = [[true, false, { 'polkit.temporary_authorization_id': 'cached' }]]
        if (scenario === 'refused' && count === 2) response.data = [[false, true, {}]]
        if (scenario === 'missing-agent' && count === 1) response.data = [[false, false, {}]]
      }
      return response
    })
    await expect(f.auth.authenticate(f.change, f.signal.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
  })
  it.each(['uid', 'pid', 'birth', 'connection', 'bus-restart', 'session', 'session-birth', 'login-service', 'trusted-context'])('rejects changed native %s after the prompt', async kind => {
    const f = fixture()
    f.mutate((response, args) => {
      if (f.checks.length < 2) return response
      if (kind === 'uid' && args.includes('GetConnectionUnixUser')) response.data = [1001]
      if (kind === 'pid' && args.includes('GetConnectionUnixProcessID')) response.data = [231]
      if (kind === 'connection' && args.includes('GetNameOwner')) response.data = [':1.231']
      if (kind === 'bus-restart' && args.includes('GetId')) response.data = ['b'.repeat(32)]
      if (kind === 'session' && args.includes('get-property') && args.at(-1) === 'Id') response.data = '5'
      if (kind === 'session-birth' && args.includes('get-property') && args.at(-1) === 'TimestampMonotonic') response.data = 456000
      if (kind === 'login-service' && args.includes('GetNameOwner') && args.at(-1) === 'org.freedesktop.login1') response.data = [':1.3']
      return response
    })
    if (kind === 'birth') f.host.inspectProcess.mockImplementation(() => ({ ...f.subject.peer, started: f.checks.length >= 2 ? 'new-birth' : 'original-birth' }))
    if (kind === 'trusted-context') f.host.currentSubject.mockResolvedValueOnce(f.subject).mockRejectedValueOnce(new Error('original Admin expired'))
    await expect(f.auth.authenticate(f.change, f.signal.signal)).rejects.toThrow()
  })
  it.each(['malformed-json', 'wrong-wire-type', 'trailing-data'])('rejects %s from the fixed native tool', async scenario => {
    const f = fixture()
    f.mutate(response => scenario === 'malformed-json' ? 'not-json' : scenario === 'wrong-wire-type' ? { ...response, type: 'v' } : { ...response, data: [...response.data, 'extra'] })
    await expect(f.auth.authenticate(f.change, f.signal.signal)).rejects.toHaveProperty('code', 'NOT_READY')
    expect(f.checks).toEqual([])
  })
  it('rejects cancellation during native authentication, including a late success', async () => {
    const f = fixture()
    f.mutate((response, args) => { if (args.includes('CheckAuthorization') && f.checks.length === 2) f.signal.abort();return response })
    await expect(f.auth.authenticate(f.change, f.signal.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.checks).toEqual([0, 1])
  })
  it('reports native process cancellation without accepting a result', async () => {
    const f = fixture()
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: any, callback: any) => {
      const child = new EventEmitter()
      f.signal.abort();queueMicrotask(() => { callback(new Error('aborted'), '', '');child.emit('close') });return child as any
    }) as any)
    await expect(f.auth.authenticate(f.change, f.signal.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.checks).toEqual([])
  })
  it('does not reuse the confirmation slot before the cancelled native child closes', async () => {
    const f = fixture(), child = new EventEmitter()
    let complete!: (error: Error, output: string, stderr: string) => void
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: any, callback: any) => {
      complete = callback;return child as any
    }) as any)
    const original = f.auth.authenticate(f.change, f.signal.signal)
    for (let i = 0; i < 10 && !complete; i++) await Promise.resolve()
    expect(complete).toBeTypeOf('function')
    f.signal.abort();complete(new Error('aborted'), '', '')
    await expect(f.auth.authenticate(f.change, new AbortController().signal)).rejects.toHaveProperty('code', 'NOT_READY')
    child.emit('close')
    await expect(original).rejects.toHaveProperty('code', 'FORBIDDEN')
  })
  it('bounds one native confirmation and rejects a concurrent one', async () => {
    const f = fixture(), first = f.auth.authenticate(f.change, f.signal.signal)
    await expect(f.auth.authenticate(f.change, f.signal.signal)).rejects.toHaveProperty('code', 'NOT_READY')
    await first
  })
  it('does not launch a tool for expired or wrong-owner input', async () => {
    const f = fixture()
    await expect(f.auth.authenticate({ ...f.change, expires_at: Date.now() - 1 }, f.signal.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    await expect(f.auth.authenticate({ ...f.change, owner: '1001' }, f.signal.signal)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.calls).toEqual([])
  })
})
