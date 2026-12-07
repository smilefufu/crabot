import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import {
  DEFAULT_WEB_PORT,
  DESKTOP_FALLBACK_WEB_PORTS,
  isLoopbackListenHost,
  parseExplicitWebPort,
  probeTcpListen,
  resolveWebPort,
} from '../web-port.mjs'

test('uses default port 3000 when available', async () => {
  const probed = []
  const result = await resolveWebPort({
    host: '127.0.0.1',
    allowFallback: true,
    probe: async (port, host) => {
      probed.push([port, host])
      return { ok: true, port }
    },
  })
  assert.deepEqual(result, { port: DEFAULT_WEB_PORT, fallback: false, explicit: false })
  assert.deepEqual(probed, [[3000, '127.0.0.1']])
})

for (const code of ['EACCES', 'EADDRINUSE']) {
  test(`desktop loopback falls back to 18300 when 3000 fails with ${code}`, async () => {
    const probed = []
    const result = await resolveWebPort({
      host: '127.0.0.1',
      allowFallback: true,
      probe: async (port) => {
        probed.push(port)
        if (port === 3000) return { ok: false, port, code }
        return { ok: true, port }
      },
    })
    assert.deepEqual(result, {
      port: 18300,
      fallback: true,
      explicit: false,
      skippedDefault: { port: 3000, code },
    })
    assert.deepEqual(probed, [3000, 18300])
  })
}

test('falls back to OS ephemeral port 0 when 3000 and 18300..18309 all fail', async () => {
  const probed = []
  const result = await resolveWebPort({
    host: '::1',
    allowFallback: true,
    probe: async (port) => {
      probed.push(port)
      if (port === 0) return { ok: true, port: 49152 }
      return { ok: false, port, code: 'EACCES' }
    },
  })
  assert.deepEqual(result, {
    port: 49152,
    fallback: true,
    explicit: false,
    skippedDefault: { port: 3000, code: 'EACCES' },
  })
  assert.deepEqual(probed, [3000, ...DESKTOP_FALLBACK_WEB_PORTS, 0])
})

test('real TCP bind fallback picks an actually bindable loopback port when defaultPort is occupied', async (t) => {
  const blocker = createServer()
  blocker.listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  t.after(() => new Promise((resolve) => blocker.close(resolve)))
  const occupied = blocker.address().port

  const resolved = await resolveWebPort({
    host: '127.0.0.1',
    defaultPort: occupied,
    allowFallback: true,
  })
  assert.equal(resolved.fallback, true)
  assert.notEqual(resolved.port, occupied)
  assert.equal(resolved.skippedDefault.port, occupied)
  assert.equal(resolved.skippedDefault.code, 'EADDRINUSE')

  const check = await probeTcpListen(resolved.port, '127.0.0.1')
  assert.equal(check.ok, true)
  assert.equal(check.port, resolved.port)
})

for (const code of ['EADDRINUSE', 'EACCES']) {
  test(`explicit CRABOT_ADMIN_WEB_PORT refuses fallback on ${code}`, async () => {
    const probed = []
    await assert.rejects(
      resolveWebPort({
        host: '127.0.0.1',
        explicitPort: '4321',
        allowFallback: true,
        probe: async (port) => {
          probed.push(port)
          return { ok: false, port, code }
        },
      }),
      (error) => error.code === 'CRABOT_PORT_BUSY' && error.port === 4321 && error.reason === code,
    )
    assert.deepEqual(probed, [4321])
  })
}

for (const bad of ['abc', '0', '-1', '65536', '3000.5']) {
  test(`rejects invalid CRABOT_ADMIN_WEB_PORT value: ${bad}`, () => {
    assert.throws(() => parseExplicitWebPort(bad), { code: 'CRABOT_PORT_INVALID' })
  })
}

test('0.0.0.0 and allowFallback=false never fall back', async () => {
  assert.equal(isLoopbackListenHost('0.0.0.0'), false)
  assert.equal(isLoopbackListenHost('127.0.0.1'), true)
  assert.equal(isLoopbackListenHost('::1'), true)

  for (const options of [
    { host: '0.0.0.0', allowFallback: true },
    { host: '127.0.0.1', allowFallback: false },
  ]) {
    const probed = []
    await assert.rejects(
      resolveWebPort({
        ...options,
        probe: async (port) => {
          probed.push(port)
          return { ok: false, port, code: 'EACCES' }
        },
      }),
      (error) => error.code === 'CRABOT_PORT_BUSY' && error.port === 3000 && error.reason === 'EACCES',
    )
    assert.deepEqual(probed, [3000])
  }
})

test('throws CRABOT_PORT_BUSY when default, fallback list, and ephemeral port 0 all fail', async () => {
  await assert.rejects(
    resolveWebPort({
      host: '127.0.0.1',
      allowFallback: true,
      probe: async (port) => ({ ok: false, port, code: 'EACCES' }),
    }),
    (error) => error.code === 'CRABOT_PORT_BUSY' && error.port === 3000 && error.reason === 'EACCES',
  )
})
