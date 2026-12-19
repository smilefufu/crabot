import test from 'node:test'
import assert from 'node:assert/strict'
import { ChatConnection } from '../dist/index.js'

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
function fixture(options = {}) {
  const sockets = []
  const connection = new ChatConnection({
    url: () => 'ws://localhost/ws/chat', reconnectDelayMs: 1,
    socket: () => { const socket = { readyState: 0, close() { this.readyState = 3 } }; sockets.push(socket); return socket },
    ...options,
  })
  return { connection, sockets }
}

test('one active socket; subscriptions unsubscribe; malformed/unknown events invalidate without entering typed handlers', async () => {
  const { connection, sockets } = fixture()
  let count = 0, invalid = 0
  const unsubscribe = connection.onMessage(() => count++)
  connection.onInvalidation(() => invalid++)
  connection.connect(); await pause(0); connection.connect()
  assert.equal(sockets.length, 1)
  sockets[0].onmessage({ data: '{"type":"chat_message_deleted","message_id":"one"}' })
  sockets[0].onmessage({ data: '{"type":"future-event"}' })
  sockets[0].onmessage({ data: '{"type":"chat_push","message":{}}' })
  assert.equal(count, 1); assert.equal(invalid, 2)
  unsubscribe()
  sockets[0].onmessage({ data: '{"type":"chat_message_deleted","message_id":"two"}' })
  assert.equal(count, 1)
  connection.disconnect()
})

test('replaced chat client never starts a reconnect war; explicit reconnect creates one new socket', async () => {
  const { connection, sockets } = fixture()
  connection.connect(); await pause(0)
  sockets[0].onclose({ code: 1000, reason: 'New connection established' })
  await pause(20)
  assert.equal(connection.status, 'replaced'); assert.equal(sockets.length, 1)
  connection.connect(); await pause(0)
  assert.equal(sockets.length, 2)
  connection.disconnect()
})

test('disconnect cancels pending backoff and a late URL/old socket cannot overwrite a new connection', async () => {
  const { connection, sockets } = fixture()
  connection.connect(); await pause(0)
  sockets[0].onclose({ code: 1006 })
  connection.disconnect(); await pause(10)
  assert.equal(sockets.length, 1)
  connection.connect(); await pause(0)
  sockets[1].readyState = 1; sockets[1].onopen({})
  sockets[0].onclose({ code: 1006 })
  assert.equal(connection.status, 'connected')
  connection.disconnect()
  let resolveUrl
  const late = fixture({ url: () => new Promise(resolve => { resolveUrl = resolve }) })
  late.connection.connect(); late.connection.disconnect(); resolveUrl('ws://localhost')
  await pause(0); assert.equal(late.sockets.length, 0)
})

test('unavailable sockets retry finitely and stay in error until an explicit user/host reconnect', async () => {
  const { connection, sockets } = fixture({ maxReconnectAttempts: 2, socket: () => { throw new Error('unavailable') } })
  connection.connect(); await pause(20)
  assert.equal(connection.status, 'error'); assert.equal(sockets.length, 0)
  connection.disconnect()
})

test('maxReconnectDelayMs caps exponential backoff delays', async () => {
  const origSetTimeout = globalThis.setTimeout
  const pauseOrig = ms => new Promise(resolve => origSetTimeout(resolve, ms))
  const delays = []
  globalThis.setTimeout = (fn, ms, ...args) => {
    delays.push(ms)
    return origSetTimeout(fn, 1, ...args)
  }
  try {
    let tries = 0
    const { connection } = fixture({
      reconnectDelayMs: 500,
      maxReconnectDelayMs: 1200,
      maxReconnectAttempts: 4,
      socket: () => { tries += 1; throw new Error('down') },
    })
    connection.connect()
    const deadline = Date.now() + 500
    while (tries < 5 && Date.now() < deadline) await pauseOrig(10)
    assert.equal(tries, 5)
    assert.deepEqual(delays, [500, 1000, 1200, 1200])
    connection.disconnect()
  } finally {
    globalThis.setTimeout = origSetTimeout
  }
})

test('shouldContinueReconnecting retries past maxReconnectAttempts until predicate stops or socket opens', async () => {
  let keepGoing = true
  let mode = 'fail'
  let created = []
  const { connection } = fixture({
    reconnectDelayMs: 2,
    maxReconnectDelayMs: 4,
    continuedReconnectDelayMs: 3,
    maxReconnectAttempts: 1,
    shouldContinueReconnecting: () => keepGoing,
    socket: () => {
      if (mode === 'fail') {
        const s = { readyState: 0, close() { this.readyState = 3 } }
        created.push(s)
        queueMicrotask(() => s.onclose?.({ code: 1006 }))
        return s
      }
      const s = { readyState: 1, close() { this.readyState = 3 } }
      created.push(s)
      queueMicrotask(() => s.onopen?.({}))
      return s
    },
  })

  connection.connect()
  await pause(30)
  const countBeforeStop = created.length
  assert.ok(countBeforeStop >= 3)

  mode = 'open'
  await pause(20)
  assert.equal(connection.status, 'connected')

  // After onopen resets attempts, drop again then turn keepGoing off after one retry cycle.
  mode = 'fail'
  created[created.length - 1].onclose({ code: 1006 })
  await pause(15)
  keepGoing = false
  await pause(20)
  const finalCount = created.length
  await pause(20)
  assert.equal(created.length, finalCount)
  assert.equal(connection.status, 'error')
  connection.disconnect()
})
