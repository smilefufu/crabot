import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ handlers: new Map<string, Function>(), call: vi.fn(), lastClientOptions: undefined as any, start: vi.fn(), stop: vi.fn(), webOptions: {} as any, historyWebOptions: {} as any, socketOptions: {} as any }))
vi.mock('@slack/web-api', () => ({ LogLevel: { ERROR: 'error', WARN: 'warn' }, WebClient: class {
  private readonly opts: { timeout?: number }
  constructor(_token: string, options: unknown) {
    this.opts = (options ?? {}) as { timeout?: number }
    if (this.opts.timeout === 8000) state.historyWebOptions = options
    else state.webOptions = options
  }
  apiCall = (...args: unknown[]) => {
    state.lastClientOptions = this.opts
    return state.call(...args)
  }
} }))
vi.mock('@slack/socket-mode', () => ({ SocketModeClient: class {
  constructor(options: unknown) { state.socketOptions = options }
  on(name: string, callback: Function) { state.handlers.set(name, callback) }
  start = state.start
  disconnect = state.stop
} }))
import { proxyManager } from '@crabot/channel-sdk'
import { SlackClient, extractNetworkErrorCode, platformError } from '../src/slack-client.js'
beforeEach(() => { state.handlers.clear(); state.lastClientOptions = undefined; vi.clearAllMocks() })
describe('Slack official SDK boundary',()=>{
  it('routes socket connections through the currently configured shared dispatcher rather than an SDK direct Agent', () => {
    new SlackClient('xoxb-fixture', 'xapp-fixture')
    expect(state.socketOptions.dispatcher).toBeDefined()
    const first = { dispatch: vi.fn(() => true) }, second = { dispatch: vi.fn(() => true) }
    const current = vi.spyOn(proxyManager, 'getDispatcher').mockReturnValueOnce(first as never).mockReturnValueOnce(second as never)
    try {
      const options = { origin: 'https://fixture.invalid', path: '/', method: 'GET' }, handler = {}
      state.socketOptions.dispatcher.dispatch(options, handler)
      state.socketOptions.dispatcher.dispatch(options, handler)
      expect(first.dispatch).toHaveBeenCalledWith(options, handler)
      expect(second.dispatch).toHaveBeenCalledWith(options, handler)
    } finally { current.mockRestore() }
  })
  it('uses SDK v3 slack_event, ACKs before dispatch and bounds retries',async()=>{
    const client = new SlackClient('xoxb-secret','xapp-secret'), deliver=vi.fn().mockRejectedValueOnce(new Error('MM down')).mockResolvedValue(undefined), ack=vi.fn()
    await client.start(deliver)
    expect(state.handlers.has('slack_event')).toBe(true)
    expect(state.handlers.has('events_api')).toBe(false)
    const body={team_id:'T1',event:{type:'message'}}
    await state.handlers.get('slack_event')!({type:'events_api',body,ack})
    expect(ack).toHaveBeenCalledOnce()
    expect(deliver).toHaveBeenCalledTimes(2)
    expect(ack.mock.invocationCallOrder[0]).toBeLessThan(deliver.mock.invocationCallOrder[0])
    expect(state.webOptions.retryConfig.retries).toBe(0)
    expect(state.webOptions.timeout).toBe(15000)
    expect(state.webOptions.maxRequestConcurrency).toBe(1)
    expect(state.historyWebOptions.retryConfig.retries).toBe(0)
    expect(state.historyWebOptions.timeout).toBe(8000)
    expect(state.historyWebOptions.maxRequestConcurrency).toBe(2)
    expect(state.historyWebOptions.rejectRateLimitedCalls).toBe(true)
    expect(state.webOptions.rejectRateLimitedCalls).toBe(true)
    state.handlers.get('connected')!()
    expect(client.connected).toBe(true)
    state.handlers.get('reconnecting')!()
    expect(client.connected).toBe(false)
    await client.stop()
    expect(state.stop).toHaveBeenCalledOnce()
  })
  it('cleans up a failed socket start without leaking SDK secrets',async()=>{
    state.start.mockRejectedValueOnce(new Error('xapp-secret token wss://secret'))
    const client=new SlackClient('xoxb-secret','xapp-secret')
    await expect(client.start(vi.fn())).rejects.toMatchObject({code:'SERVICE_UNAVAILABLE'})
    expect(state.stop).toHaveBeenCalledOnce()
  })
  it('reports the effective proxy and nested network codes without tokens, credentials or raw URLs', () => {
    new SlackClient('xoxb-secret', 'xapp-secret')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const proxy = vi.spyOn(proxyManager, 'getProxyUrl').mockReturnValue('http://user:password@127.0.0.1:7890/private?secret=1')
    try {
      state.handlers.get('error')!({ code: 'slack_webapi_request_error', message: 'xapp-secret wss://secret', original: { cause: { code: 'ECONNRESET' } } })
      expect(log).toHaveBeenCalledWith('[Slack] Socket connection failed: code=slack_webapi_request_error>ECONNRESET, proxy=http://127.0.0.1:7890')
    } finally { log.mockRestore(); proxy.mockRestore() }
  })
  it('maps permissions and Retry-After explicitly, sanitizes unknown network write errors',async()=>{
    const missing=platformError({data:{error:'missing_scope',needed:'groups:read'}})
    expect(missing).toMatchObject({code:'PERMISSION_DENIED',details:{missing_scope:'groups:read'}})
    expect(platformError({code:'slack_webapi_rate_limited_error',retryAfter:7})).toMatchObject({code:'RATE_LIMITED',details:{retry_after:7}})
    const client=new SlackClient('xoxb-secret','xapp-secret')
    state.call.mockRejectedValueOnce(new Error('ECONNRESET token=xoxb-secret'))
    await expect(client.call('chat.postMessage',{channel:'C1',text:'x'})).rejects.toMatchObject({code:'CHANNEL_SEND_FAILED',message:expect.not.stringMatching(/ECONNRESET|secret/)})
    expect(state.call).toHaveBeenCalledOnce()
    expect(state.lastClientOptions).toBe(state.webOptions)
    state.call.mockResolvedValueOnce({ ok: true, messages: [] })
    await expect(client.call('conversations.history', { channel: 'C1', limit: 200 })).resolves.toEqual({ ok: true, messages: [] })
    expect(state.call).toHaveBeenCalledTimes(2)
    expect(state.lastClientOptions).toBe(state.historyWebOptions)
    state.call.mockResolvedValueOnce({ ok: true, messages: [] })
    await expect(client.call('conversations.replies', { channel: 'C1', ts: '100.1', limit: 50 })).resolves.toEqual({ ok: true, messages: [] })
    expect(state.call).toHaveBeenCalledTimes(3)
    expect(state.lastClientOptions).toBe(state.historyWebOptions)
  })
  it('logs sanitized socket lifecycle transitions and resets connected on close', () => {
    const client = new SlackClient('xoxb-secret', 'xapp-secret')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const proxy = vi.spyOn(proxyManager, 'getProxyUrl').mockReturnValue('http://user:password@127.0.0.1:7890/private?secret=1')
    try {
      state.handlers.get('connected')!()
      expect(client.connected).toBe(true)
      expect(log).toHaveBeenCalledWith('[Slack] Socket connected (proxy=http://127.0.0.1:7890)')
      state.handlers.get('reconnecting')!()
      expect(warn).toHaveBeenCalledWith('[Slack] Socket reconnecting (proxy=http://127.0.0.1:7890)')
      state.handlers.get('connected')!()
      state.handlers.get('close')!()
      expect(client.connected).toBe(false)
      expect(warn).toHaveBeenCalledWith('[Slack] Socket closed (proxy=http://127.0.0.1:7890)')
      state.handlers.get('disconnected')!()
      expect(warn).toHaveBeenCalledWith('[Slack] Socket disconnected (proxy=http://127.0.0.1:7890)')
    } finally { log.mockRestore(); warn.mockRestore(); proxy.mockRestore() }
  })
  it('routes SDK warn/error logs through sanitized logger without exposing tokens or URLs', () => {
    new SlackClient('xoxb-secret', 'xapp-secret')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      state.socketOptions.logger.warn('Stalled on wss://wss-primary.slack.com/link?ticket=s3cr3t xapp-1-abc\nnextline token=xyz Bearer my-secret')
      state.socketOptions.logger.error(Object.assign(new Error('bad xoxb-999 https://slack.com/api?secret=1'), { code: 'ECONNRESET' }))
      expect(warn).toHaveBeenCalledWith('[Slack] SDK warn: Stalled on [redacted-url] [redacted-token] nextline [redacted] Bearer [redacted-token]')
      expect(error).toHaveBeenCalledWith('[Slack] SDK error: ECONNRESET: bad [redacted-token] [redacted-url]')
      state.webOptions.logger.warn('should stay silent')
      expect(warn).toHaveBeenCalledTimes(1)
    } finally { warn.mockRestore(); error.mockRestore() }
  })
  it('wraps only websocket upgrade handlers to track and destroy sockets/upgrades on disconnect', async () => {
    const client = new SlackClient('xoxb-secret', 'xapp-secret')
    class CustomHandler {
      tag = 'proto-ok'
      observedTag?: string
      onConnect(_abort: (err?: Error) => void) {}
      onUpgrade(_status: number, _headers: unknown, _socket: unknown) { this.observedTag = this.tag }
    }
    const plainHandler = { onConnect: vi.fn(), onError: vi.fn() }
    const classHandler = new CustomHandler()
    const abortPending = vi.fn()
    const fakeSocket = {
      destroyed: false,
      once: vi.fn(),
      destroy: vi.fn(function (this: { destroyed: boolean }) { this.destroyed = true }),
    }
    const dispatcher = { dispatch: vi.fn() }
    const current = vi.spyOn(proxyManager, 'getDispatcher').mockReturnValue(dispatcher as never)
    try {
      state.socketOptions.dispatcher.dispatch({ origin: 'https://slack.com', path: '/api', method: 'POST' }, plainHandler)
      expect(dispatcher.dispatch).toHaveBeenLastCalledWith(expect.anything(), plainHandler)

      state.socketOptions.dispatcher.dispatch({ origin: 'https://wss.slack.com', path: '/link', method: 'GET', upgrade: 'websocket' }, classHandler)
      const wrappedClass = dispatcher.dispatch.mock.calls[1][1]
      expect(wrappedClass).not.toBe(classHandler)
      wrappedClass.onConnect(vi.fn())
      wrappedClass.onUpgrade(101, [], fakeSocket)
      expect(classHandler.observedTag).toBe('proto-ok')
      state.handlers.get('close')!()
      expect(fakeSocket.destroy).toHaveBeenCalledOnce()

      state.socketOptions.dispatcher.dispatch({ origin: 'https://wss.slack.com', path: '/link', method: 'GET', upgrade: 'websocket' }, plainHandler)
      const wrappedPlain = dispatcher.dispatch.mock.calls[2][1]
      wrappedPlain.onConnect(abortPending)
      state.handlers.get('disconnected')!()
      expect(abortPending).toHaveBeenCalledOnce()
    } finally {
      current.mockRestore()
      await client.stop()
    }
  })
  it('times out stalled socket start after connectTimeoutMs and invokes stop cleanly', async () => {
    state.start.mockImplementationOnce(() => new Promise(() => {}))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const client = new SlackClient('xoxb-secret', 'xapp-secret', { connectTimeoutMs: 25 })
      await expect(client.start(vi.fn())).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
      expect(state.stop).toHaveBeenCalledOnce()
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('[Slack] Socket start timed out after 25ms'))
    } finally { errSpy.mockRestore() }
  })
})

describe('Slack reaction API results', () => {
  it('treats already_reacted as success only for reactions.add', async () => {
    const client = new SlackClient('xoxb-secret', 'xapp-secret')
    state.call.mockRejectedValueOnce({ data: { error: 'already_reacted' } }).mockRejectedValueOnce({ data: { error: 'already_reacted' } })
    await expect(client.call('reactions.add', { channel: 'C1', timestamp: '1.000001', name: 'eyes' })).resolves.toEqual({ ok: true })
    await expect(client.call('chat.postMessage')).rejects.toMatchObject({ code: 'CHANNEL_SEND_FAILED' })
  })
  it.each([
    [{ data: { error: 'message_not_found' } }, 'NOT_FOUND'],
    [{ data: { error: 'not_in_channel' } }, 'PERMISSION_DENIED'],
    [{ data: { error: 'invalid_auth' } }, 'UNAUTHORIZED'],
    [{ code: 'slack_webapi_rate_limited_error', retryAfter: 7 }, 'RATE_LIMITED'],
    [new Error('ECONNRESET xoxb-secret'), 'CHANNEL_SEND_FAILED'],
  ])('maps reaction errors without exposing raw secrets: %s', async (error, code) => {
    const client = new SlackClient('xoxb-secret', 'xapp-secret')
    state.call.mockRejectedValueOnce(error)
    await expect(client.call('reactions.add')).rejects.toMatchObject({ code, message: expect.not.stringMatching(/ECONNRESET|xoxb-secret/) })
    expect(state.call).toHaveBeenCalledOnce()
  })
  it('explains missing reaction authorization while retaining the exact needed scope', async () => {
    const client = new SlackClient('xoxb-secret', 'xapp-secret')
    state.call.mockRejectedValueOnce({ data: { error: 'missing_scope', needed: 'reactions:write' } })
    await expect(client.call('reactions.add')).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { missing_scope: 'reactions:write' }, message: expect.stringMatching(/reactions:write.*Reinstall to Workspace/) })
  })
})

describe('Slack sanitized network error diagnostics', () => {
  it('extracts structured network error codes safely without reading error messages', () => {
    const nested = {
      code: 'slack_webapi_request_error',
      message: 'xoxb-secret https://secret.invalid',
      original: new TypeError('fetch failed', { cause: Object.assign(new Error('reset xoxb-secret'), { code: 'ECONNRESET' }) }),
    }
    expect(extractNetworkErrorCode(nested)).toBe('slack_webapi_request_error>ECONNRESET')

    const timeout = {
      code: 'slack_webapi_request_error',
      original: new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    }
    expect(extractNetworkErrorCode(timeout)).toBe('slack_webapi_request_error>TIMEOUT')

    const httpErr = { code: 'slack_webapi_http_error', statusCode: 502, message: 'bad gateway https://secret' }
    expect(extractNetworkErrorCode(httpErr)).toBe('slack_webapi_http_error>HTTP_502')

    const agg = new AggregateError([Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })], 'all failed')
    expect(extractNetworkErrorCode(agg)).toBe('ECONNREFUSED')

    expect(extractNetworkErrorCode({ code: 'slack_webapi_platform_error', data: { error: 'invalid_auth' } })).toBeUndefined()
    expect(extractNetworkErrorCode(new Error('ECONNRESET xoxb-secret'))).toBeUndefined()

    const circular: { code?: string; cause?: unknown } = { code: 'ETIMEDOUT' }
    circular.cause = circular
    expect(extractNetworkErrorCode(circular)).toBe('ETIMEDOUT')
  })

  it.each([
    ['conversations.history', { code: 'slack_webapi_request_error', message: 'xoxb-secret', original: { cause: { code: 'ECONNRESET' } } }, 'slack_webapi_request_error>ECONNRESET'],
    ['conversations.replies', { code: 'slack_webapi_request_error', message: 'xoxb-secret', original: { cause: { code: 'ECONNRESET' } } }, 'slack_webapi_request_error>ECONNRESET'],
    ['conversations.list', { code: 'slack_webapi_request_error', original: new DOMException('timed out', 'TimeoutError') }, 'slack_webapi_request_error>TIMEOUT'],
    ['users.list', { code: 'slack_webapi_http_error', statusCode: 502 }, 'slack_webapi_http_error>HTTP_502'],
  ])('surfaces sanitized network code in read-only %s calls and logs origin-only proxy', async (method, rawErr, expectedCode) => {
    const client = new SlackClient('xoxb-secret', 'xapp-secret')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const proxy = vi.spyOn(proxyManager, 'getProxyUrl').mockReturnValue('http://user:password@127.0.0.1:7890/private?token=xoxb-secret')
    try {
      state.call.mockRejectedValueOnce(rawErr)
      let caught: any
      try { await client.call(method) } catch (err) { caught = err }
      expect(caught).toMatchObject({ code: 'SERVICE_UNAVAILABLE', details: { network_error: expectedCode } })
      expect(caught.message).toContain(expectedCode)
      expect(caught.message).not.toMatch(/xoxb-secret|password|127\.0\.0\.1/)
      expect(errSpy).toHaveBeenCalledWith(`[Slack] API request failed: method=${method}, code=${expectedCode}, proxy=http://127.0.0.1:7890`)
    } finally { errSpy.mockRestore(); proxy.mockRestore() }
  })

  it.each(['chat.postMessage', 'reactions.add', 'files.completeUploadExternal'])('keeps write method %s safe from retryable network strings in message while logging and attaching details', async method => {
    const client = new SlackClient('xoxb-secret', 'xapp-secret')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const proxy = vi.spyOn(proxyManager, 'getProxyUrl').mockReturnValue('http://127.0.0.1:7890')
    try {
      const rawErr = { code: 'slack_webapi_request_error', message: 'xoxb-secret', original: { cause: { code: 'ECONNRESET' } } }
      state.call.mockRejectedValueOnce(rawErr)
      let caught: any
      try { await client.call(method) } catch (err) { caught = err }
      const expectedRpcCode = method === 'files.completeUploadExternal' ? 'SERVICE_UNAVAILABLE' : 'CHANNEL_SEND_FAILED'
      expect(caught).toMatchObject({ code: expectedRpcCode, details: { network_error: 'slack_webapi_request_error>ECONNRESET' } })
      expect(caught.message).not.toMatch(/ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|xoxb-secret/)
      expect(errSpy).toHaveBeenCalledWith(`[Slack] API request failed: method=${method}, code=slack_webapi_request_error>ECONNRESET, proxy=http://127.0.0.1:7890`)
    } finally { errSpy.mockRestore(); proxy.mockRestore() }
  })

  it('does not log API network failures or attach network_error for Slack business errors', async () => {
    const client = new SlackClient('xoxb-secret', 'xapp-secret')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      state.call
        .mockRejectedValueOnce({ data: { error: 'missing_scope', needed: 'channels:history' } })
        .mockRejectedValueOnce({ code: 'slack_webapi_rate_limited_error', retryAfter: 5 })
        .mockRejectedValueOnce({ data: { error: 'already_reacted' } })
      await expect(client.call('conversations.history')).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { missing_scope: 'channels:history' } })
      await expect(client.call('conversations.history')).rejects.toMatchObject({ code: 'RATE_LIMITED', details: { retry_after: 5 } })
      await expect(client.call('reactions.add')).resolves.toEqual({ ok: true })
      expect(errSpy).not.toHaveBeenCalled()
    } finally { errSpy.mockRestore() }
  })
})
