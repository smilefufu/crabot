import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'
import { expect, it, vi } from 'vitest'
import type { ManagedDesktopRequest, ManagedDesktopResult } from 'crabot-shared'
import { ManagedDesktopWeb } from './managed-desktop-web.js'

const base = '/api/execution-protection/desktop'
const viewer_id = 'a0000000-0000-4000-8000-000000000001'

it('admits one same-origin viewer with a one-use ticket and revokes it when the login expires', async () => {
  let current = true, gavePixels = false
  let finishInput: (() => void) | undefined
  const inputs: string[] = []
  const rpc = vi.fn(async (request: ManagedDesktopRequest): Promise<ManagedDesktopResult> => {
    if (request.operation === 'open_view') return { viewer_id, credential: 'Abcd2345' }
    if (request.operation === 'read_view') {
      if (gavePixels) return { data_base64: '', eof: false }
      gavePixels = true
      return { data_base64: Buffer.from('pixel').toString('base64'), eof: false }
    }
    if (request.operation === 'close_view') return { accepted: true }
    if (request.operation === 'write_view') {
      inputs.push(Buffer.from(request.data_base64, 'base64').toString())
      if (inputs.length === 1) await new Promise<void>(resolve => { finishInput = resolve })
      return { accepted: true }
    }
    return { state: 'ready' }
  })
  const gateway = new ManagedDesktopWeb(async token => current && token === 'human', rpc)
  const server = createServer((request, response) => { void gateway.http(request, response) })
  server.on('upgrade', (request, socket, head) => { void gateway.upgrade(request, socket, head) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const host = '127.0.0.1:' + (server.address() as AddressInfo).port
  const origin = 'http://' + host
  const active: WebSocket[] = []
  try {
    const anonymous = await fetch(origin + base)
    expect(anonymous.status).toBe(401)
    const cli = await fetch(origin + base, { headers: { authorization: 'Bearer agent' } })
    expect(cli.status).toBe(403)
    const wrong = await fetch(origin + base + '/ticket', {
      method: 'POST', headers: { authorization: 'Bearer human', origin: 'http://elsewhere.test' },
    })
    expect(wrong.status).toBe(403)
    expect(rpc).not.toHaveBeenCalled()

    const issue = await fetch(origin + base + '/ticket', {
      method: 'POST', headers: { authorization: 'Bearer human', origin },
    })
    expect(issue.status).toBe(200)
    expect(issue.headers.get('cache-control')).toBe('no-store')
    const grant = await issue.json()
    expect(grant).toEqual({ ticket: expect.any(String), expires_in_ms: 30_000 })

    function open(webOrigin: string): WebSocket {
      const ws = new WebSocket('ws://' + host + '/ws/managed-desktop', ['binary', grant.ticket], { origin: webOrigin })
      ws.on('error', () => {})
      active.push(ws)
      return ws
    }
    const different = open('http://elsewhere.test')
    const [, denied] = await once(different, 'unexpected-response')
    expect(denied.statusCode).toBe(403)
    denied.resume()
    const socket = open(origin)
    const messages: Array<[string, boolean]> = []
    socket.on('message', (value, binary) => { messages.push([value.toString(), binary]) })
    await once(socket, 'open')
    expect(socket.protocol).toBe('binary')
    await vi.waitFor(() => expect(messages).toEqual([['{"credential":"Abcd2345"}', false], ['pixel', true]]))

    const replay = open(origin)
    const [, reused] = await once(replay, 'unexpected-response')
    expect(reused.statusCode).toBe(403)
    reused.resume()
    socket.send(Buffer.from('first'))
    await vi.waitFor(() => expect(finishInput).toBeTypeOf('function'))
    socket.send(Buffer.from('second'))
    socket.send(Buffer.from('third'))
    await new Promise(resolve => setTimeout(resolve, 25))
    finishInput?.()
    await vi.waitFor(() => expect(inputs).toEqual(['first', 'secondthird']))
    current = false
    const closed = once(socket, 'close')
    socket.send(Buffer.from('late input'))
    await closed
    await vi.waitFor(() => expect(rpc.mock.calls.some(([r]) => r.operation === 'close_view')).toBe(true))
    expect(inputs).toEqual(['first', 'secondthird'])
  } finally {
    gateway.close()
    for (const ws of active) ws.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
