import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createResilientLogWriter } = require('../resilient-log-stream.cjs')

class FakeWritableStream extends EventEmitter {
  constructor({ throwOnWrite = null, failSync = false } = {}) {
    super()
    this.chunks = []
    this.ended = false
    this.destroyed = false
    this.throwOnWrite = throwOnWrite
    this.failSync = failSync
  }

  write(chunk) {
    if (this.throwOnWrite) {
      if (this.failSync) throw this.throwOnWrite
      this.emit('error', this.throwOnWrite)
      return false
    }
    this.chunks.push(chunk.toString())
    return true
  }

  end(chunk) {
    if (chunk !== undefined) this.write(chunk)
    this.ended = true
  }

  destroy() {
    this.destroyed = true
  }
}

test('degrades on async ENOSPC stream errors without crashing and recovers after cooldown', () => {
  let clock = 1000
  const created = []
  let degradeCount = 0
  let recoverCount = 0

  const first = new FakeWritableStream()
  const second = new FakeWritableStream()
  const streams = [first, second]

  const writer = createResilientLogWriter(() => {
    const stream = streams.shift()
    created.push(stream)
    return stream
  }, {
    cooldownMs: 30_000,
    now: () => clock,
    onDegrade: () => { degradeCount += 1 },
    onRecover: () => { recoverCount += 1 },
  })

  assert.equal(writer.write('before-full\n'), true)
  first.emit('error', Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
  assert.equal(writer.isDegraded, true)
  assert.equal(first.destroyed, true)
  assert.equal(degradeCount, 1)

  // Writes during cooldown are safely dropped and never reopen before cooldown expires.
  clock += 10_000
  assert.equal(writer.write('dropped-1\n'), true)
  assert.equal(writer.write('dropped-2\n'), true)
  assert.equal(created.length, 1)

  // Late errors from the destroyed old stream are ignored.
  first.emit('error', Object.assign(new Error('late error'), { code: 'ENOSPC' }))
  assert.equal(degradeCount, 1)

  // After cooldown, the next write creates a new stream and resumes writing.
  clock += 20_000
  assert.equal(writer.write('after-recovery\n'), true)
  assert.equal(writer.isDegraded, false)
  assert.equal(recoverCount, 1)
  assert.deepEqual(first.chunks, ['before-full\n'])
  assert.deepEqual(second.chunks, ['after-recovery\n'])

  writer.end('closing\n')
  // Post-end errors do not become unhandled errors, and post-end writes return false cleanly.
  second.emit('error', Object.assign(new Error('ENOSPC on close flush'), { code: 'ENOSPC' }))
  assert.equal(writer.write('after-end\n'), false)
  writer.end()
  assert.equal(second.ended, true)
})

test('degrades cleanly on synchronous create/write throws and resets cooldown until writable again', () => {
  let clock = 500
  let attempt = 0
  const healthy = new FakeWritableStream()

  const writer = createResilientLogWriter(() => {
    attempt += 1
    if (attempt === 1) return new FakeWritableStream({ throwOnWrite: new Error('sync write ENOSPC'), failSync: true })
    if (attempt === 2) throw new Error('open ENOSPC')
    return healthy
  }, { cooldownMs: 5000, now: () => clock })

  assert.equal(writer.write('first-fail\n'), true)
  assert.equal(writer.isDegraded, true)

  clock = 5500
  assert.equal(writer.write('retry-open-fail\n'), true)
  assert.equal(writer.isDegraded, true)
  assert.equal(attempt, 2)

  // Must wait another full cooldown after failed recovery attempt.
  clock = 9000
  assert.equal(writer.write('still-cooling\n'), true)
  assert.equal(attempt, 2)

  clock = 10_500
  assert.equal(writer.write('recovered\n'), true)
  assert.equal(writer.isDegraded, false)
  assert.deepEqual(healthy.chunks, ['recovered\n'])
})

test('drains child readable stream via flowing data listener without stalling while degraded', async () => {
  const target = new FakeWritableStream({ throwOnWrite: new Error('ENOSPC') })
  const writer = createResilientLogWriter(() => target)
  const childStdout = new PassThrough()
  const received = []
  childStdout.on('data', chunk => {
    received.push(chunk.length)
    writer.write(chunk)
  })

  // Write far more than the default PassThrough highWaterMark (16 KB) to verify no backpressure stall.
  for (let i = 0; i < 64; i++) {
    childStdout.write(Buffer.alloc(4096, 'a'))
  }
  childStdout.end()

  await new Promise(resolve => childStdout.on('end', resolve))
  assert.equal(received.reduce((a, b) => a + b, 0), 64 * 4096)
  assert.equal(writer.isDegraded, true)
})
