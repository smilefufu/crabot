'use strict'
const { randomBytes } = require('node:crypto')
const { Readable, Writable } = require('node:stream')
const { setTimeout: delay } = require('node:timers/promises')

function originalPeer(peer, original) {
  return peer && original && Number.isInteger(original.pid) && original.pid > 0
    && typeof original.started === 'string' && original.started.length > 0
    && typeof original.owner === 'string' && original.owner.length > 0
    && typeof original.executable === 'string' && original.executable.length > 0
    && peer.pid === original.pid && peer.parent === original.parent && peer.started === original.started
    && peer.owner === original.owner && peer.executable === original.executable
}

// Every host end remains non-inheritable. The only permitted client on each of
// these three one-work pipes is the launcher just created in the original Job.
function createWindowsMxcStreams(native) {
  const names = Array.from({ length: 3 }, () => randomBytes(32).toString('hex'))
  const servers = new Set(), ends = new Set(), streams = []
  let closed = false, accepting = false
  function closeEnd(end) { if (ends.delete(end)) native.closeWindowsMxcPipe(end) }
  function closeServer(server) { if (servers.delete(server)) native.closePipeServer(server) }
  function close() {
    closed = true
    for (const server of servers) closeServer(server)
    for (const end of ends) closeEnd(end)
    for (const stream of streams) stream.destroy()
  }
  try { for (const name of names) servers.add(native.createPipeServer('\\\\.\\pipe\\crabot-desktop-' + name)) }
  catch (error) { close(); throw error }

  async function connection(server, launcher, signal) {
    const end = await native.acceptPipe(server)
    if (closed) { native.closeWindowsMxcPipe(end); signal.throwIfAborted(); throw Error('Windows handoff closed') }
    ends.add(end); closeServer(server)
    if (!originalPeer(native.inspectPeer(end), launcher)) throw Error('Windows handoff pipe peer differs from the original launcher')
    return end
  }
  async function readIdentity(output, signal) {
    const ready = Buffer.alloc(16)
    let used = 0
    while (used < ready.length) {
      signal.throwIfAborted()
      const piece = await native.readPipe(output)
      if (!Buffer.isBuffer(piece) || piece.length === 0 || piece.length > ready.length - used) throw Error('Invalid Windows MXC handoff')
      used += piece.copy(ready, used)
    }
    if (!ready.subarray(0, 4).equals(Buffer.from('CQH1')) || ready.readUInt32LE(4) === 0 || ready.readBigUInt64LE(8) === 0n)
      throw Error('Invalid Windows MXC handoff identity')
    return ready
  }
  function businessStreams(input, output, diagnostics, check, currentSignal) {
    const readable = end => Readable.from((async function* () {
      try {
        while (!closed) {
          const data = await native.readWindowsMxcPipe(end)
          if (data == null) break
          yield data
        }
      } finally { closeEnd(end) }
    })(), { objectMode: false })
    const stdin = new Writable({
      write(data, _, callback) {
        const send = async () => {
          for (let offset = 0; offset < data.length; offset += 65536)
            await native.writeWindowsMxcPipe(input, data.subarray(offset, offset + 65536))
        }
        send().then(() => callback(), callback)
      },
      destroy(error, done) { closeEnd(input); done(error) },
    })
    const stdout = readable(output), stderr = readable(diagnostics)
    streams.push(stdin, stdout, stderr)
    for (const stream of streams) stream.on('error', () => {})
    return Object.freeze({ stdin, stdout, stderr, async assertCurrent() {
      currentSignal.throwIfAborted()
      if (closed) throw Error('Windows MXC work is closed')
      await check(currentSignal)
      currentSignal.throwIfAborted()
    } })
  }

  async function accept(work, launcher, check, signal, bindObserver) {
    if (accepting || closed) throw Error('Windows MXC handoff already used')
    accepting = true
    const bound = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    bound.addEventListener('abort', close, { once: true })
    try {
      bound.throwIfAborted()
      const [input, output, diagnostics] = await Promise.all([...servers].map(server => connection(server, launcher, bound)))
      const identity = await readIdentity(output, bound)
      bound.throwIfAborted(); native.bindWindowsMxcHandoff(work, identity)
      await check(bound); bound.throwIfAborted()
      if (bindObserver) {
        await bindObserver(work, bound)
        bound.throwIfAborted()
        await check(bound); bound.throwIfAborted()
      }
      native.verifyWindowsMxcHandoff(work)
      await native.writePipe(input, Buffer.from('A'))
      while (!native.windowsMxcLauncherExited(work)) await delay(10, undefined, { signal: bound })
      bound.throwIfAborted()
      return businessStreams(input, output, diagnostics, check, signal)
    } catch (error) { close(); bound.throwIfAborted(); throw error }
    finally { bound.removeEventListener('abort', close) }
  }
  return Object.freeze({ names: Object.freeze(names), accept, close })
}
module.exports = { createWindowsMxcStreams }
