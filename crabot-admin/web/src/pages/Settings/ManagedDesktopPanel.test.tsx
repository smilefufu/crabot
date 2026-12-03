import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ManagedDesktopPanel } from './ManagedDesktopPanel'

const { request, mountViewer, disconnectViewer } = vi.hoisted(() => ({
  request: vi.fn(), mountViewer: vi.fn(), disconnectViewer: vi.fn(),
}))
vi.mock('../../services/api', () => ({ getWebClient: () => ({ request }) }))
vi.mock('@novnc/novnc', () => ({
  default: class Viewer extends EventTarget {
    scaleViewport = false
    constructor(...args: unknown[]) {
      super()
      mountViewer(...args)
      queueMicrotask(() => this.dispatchEvent(new Event('connect')))
    }
    disconnect() { disconnectViewer() }
  },
}))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); request.mockReset(); mountViewer.mockReset(); disconnectViewer.mockReset() })

it('prepares only on request and explains how to use the original pending authorization', async () => {
  let state = 'idle'
  request.mockImplementation(async (path: string) => {
    if (path.endsWith('/prepare')) state = 'pending'
    return { state }
  })
  render(<ManagedDesktopPanel executionReady />)
  const prepare = await screen.findByRole('button', { name: '准备桌面' })
  expect(request.mock.calls.every(([path]) => !path.endsWith('/prepare'))).toBe(true)
  fireEvent.click(prepare)
  expect(await screen.findByText('等待下一次浏览器任务')).toBeInTheDocument()
  expect(screen.getByText(/请用可见浏览器/)).toBeInTheDocument()
})

it('keeps the original session until the human explicitly confirms stopping it', async () => {
  let state = 'ready'
  request.mockImplementation(async (path: string) => {
    if (path.endsWith('/stop')) state = 'idle'
    return { state }
  })
  render(<ManagedDesktopPanel executionReady />)
  fireEvent.click(await screen.findByRole('button', { name: '停止桌面' }))
  expect(await screen.findByText(/会结束同一桌面上的浏览器会话/)).toBeInTheDocument()
  expect(request.mock.calls.every(([path]) => !path.endsWith('/stop'))).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '确认停止' }))
  await waitFor(() => expect(request.mock.calls.some(([path]) => path.endsWith('/stop'))).toBe(true))
  expect(await screen.findByRole('button', { name: '准备桌面' })).toBeInTheDocument()
})

it('opens the same-origin viewer with a ticket outside the URL and disconnects when closed', async () => {
  const grant = 'a'.repeat(43)
  request.mockImplementation(async (path: string) => path.endsWith('/ticket')
    ? { ticket: grant, expires_in_ms: 30_000 } : { state: 'ready' })
  const sockets: TestSocket[] = []
  class TestSocket extends EventTarget {
    protocol = 'binary'
    close = vi.fn()
    constructor(readonly url: URL, readonly protocols: string[]) {
      super()
      sockets.push(this)
    }
  }
  vi.stubGlobal('WebSocket', TestSocket)
  render(<ManagedDesktopPanel executionReady />)
  fireEvent.click(await screen.findByRole('button', { name: '查看桌面' }))
  await waitFor(() => expect(sockets).toHaveLength(1))
  const socket = sockets[0]
  expect(socket.url.host).toBe(window.location.host)
  expect(socket.url.pathname).toBe('/ws/managed-desktop')
  expect(socket.url.search).toBe('')
  expect(socket.protocols).toEqual(['binary', grant])
  socket.dispatchEvent(new MessageEvent('message', { data: '{"credential":"Abcd2345"}' }))
  expect(await screen.findByText('已连接专属桌面')).toBeInTheDocument()
  expect(mountViewer).toHaveBeenCalledWith(expect.any(HTMLElement), socket, { credentials: { password: 'Abcd2345' } })
  fireEvent.click(screen.getByRole('button', { name: '退出查看' }))
  expect(disconnectViewer).toHaveBeenCalledOnce()
  expect(socket.close).toHaveBeenCalledOnce()
})
