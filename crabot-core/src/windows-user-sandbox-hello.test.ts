import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { WindowsSettingOwnerProcess, type WindowsSettingOwnerHost } from './windows-user-sandbox-hello.js'

const logon = '3:0:111'
const challenge = randomUUID()
const original = String.raw`
  const action = process.argv[1], mode = process.argv[2]
  let frame = ''
  process.stdin.on('data', bytes => {
    frame += bytes
    if (!frame.endsWith('\n')) return
    const id = frame.trim()
    const evidence = mode === 'other' ? 'wrong' : id
    const verdict = action === 'availability' || mode === 'availability' ? 'available' : 'verified'
    if (mode === 'idle') return
    if (mode === 'pendingExit') process.on('SIGTERM', () => {})
    process.stdout.write(evidence + ' ' + verdict + '\n' + (mode === 'extra' ? 'extra' : ''))
    const exitDelay = { delayed: 100, pendingExit: 350 }[mode] ?? 0
    setTimeout(() => process.exit(mode === 'refused' ? 1 : 0), exitDelay)
  })
`
function fixture(mode: string, bind: WindowsSettingOwnerHost['bind'] = () => {}) {
  let exited = false, started = 0
  let originalClose!: () => void
  const closed = new Promise<void>(resolve => { originalClose = resolve })
  let firstFrame!: () => void
  const output = new Promise<void>(resolve => { firstFrame = resolve })
  const host: WindowsSettingOwnerHost = {
    spawn(action) {
      ++started
      const child = spawn(process.execPath, ['-e', original, action, mode], { stdio: ['pipe', 'pipe', 'ignore'] })
      child.stdout.once('data', firstFrame)
      child.once('exit', () => { exited = true })
      child.once('close', originalClose)
      return child
    }, bind,
  }
  return { owner: new WindowsSettingOwnerProcess(host), output, closed, exited: () => exited, starts: () => started }
}

describe('one original Windows setting owner process', () => {
  it('binds the original child before sending the challenge and waits for its real exit after reading its reply', async () => {
    const bindings: [number,string][] = []
    const f = fixture('delayed', (pid, value) => { bindings.push([pid, value]) })
    const signal = new AbortController().signal
    const request = f.owner.run('verify', challenge, logon, signal, Date.now() + 3000)
    await f.output
    expect(f.exited()).toBe(false)
    await expect(f.owner.run('availability', randomUUID(), logon, signal, Date.now() + 3000)).rejects.toThrow()
    await request
    expect(bindings).toHaveLength(1)
    expect(bindings[0][0]).toBeGreaterThan(0)
    expect(bindings[0][1]).toBe(logon)
    expect(f.exited()).toBe(true)
  })
  it.each(['other','extra','refused','availability'])('rejects %s original helper output', async mode => {
    const f = fixture(mode)
    await expect(f.owner.run('verify', challenge, logon, new AbortController().signal, Date.now() + 3000)).rejects.toThrow()
    expect(f.exited()).toBe(true)
  })
  it('returns an availability observation only to the availability caller', async () => {
    const f = fixture('normal')
    await f.owner.run('availability', challenge, logon, new AbortController().signal, Date.now() + 3000)
    expect(f.exited()).toBe(true)
  })
  it.skipIf(process.platform === 'win32')('reports the failed availability probe while its original child is still stopping', async () => {
    const f = fixture('pendingExit'), request = new AbortController()
    const pending = f.owner.run('availability', challenge, logon, request.signal, Date.now() + 3000)
    await f.output
    request.abort()
    try {
      await expect(pending).rejects.toThrow()
      expect(f.exited()).toBe(false)
      await expect(f.owner.run('verify', randomUUID(), logon, new AbortController().signal, Date.now() + 3000)).rejects.toThrow()
      expect(f.starts()).toBe(1)
    } finally { await f.closed }
    expect(f.exited()).toBe(true)
    await f.owner.run('availability', randomUUID(), logon, new AbortController().signal, Date.now() + 3000)
    expect(f.starts()).toBe(2)
  })

  it('does not accept a late reply after the page has closed, and releases only the original child', async () => {
    const f = fixture('delayed'), request = new AbortController()
    const original = f.owner.run('verify', challenge, logon, request.signal, Date.now() + 3000)
    await f.output
    request.abort()
    await expect(original).rejects.toThrow()
    expect(f.exited()).toBe(true)
    await f.owner.run('availability', randomUUID(), logon, new AbortController().signal, Date.now() + 3000)
  })
  it('keeps the challenge from an unbound real child and refuses expired or malformed requests before spawn', async () => {
    const f = fixture('idle', () => { throw new Error('unbound') })
    const signal = new AbortController().signal
    await expect(f.owner.run('verify', 'bad', logon, signal, Date.now() + 3000)).rejects.toThrow()
    await expect(f.owner.run('verify', challenge, logon, signal, Date.now() - 1)).rejects.toThrow()
    expect(f.starts()).toBe(0)
    await expect(f.owner.run('verify', challenge, logon, signal, Date.now() + 3000)).rejects.toThrow()
    expect(f.starts()).toBe(1)
    expect(f.exited()).toBe(true)
  })
  it('expires and drains a silent original child', async () => {
    const f = fixture('idle')
    await expect(f.owner.run('verify', challenge, logon, new AbortController().signal, Date.now() + 150)).rejects.toThrow()
    expect(f.exited()).toBe(true)
  })
})
