'use strict'

const DEFAULT_COOLDOWN_MS = 30_000

/**
 * Wrap a writable log stream factory so disk-full / write errors (`ENOSPC`, `EIO`, etc.)
 * degrade cleanly to dropping log bytes instead of throwing unhandled `'error'` events
 * that crash supervisor / Module Manager processes.
 */
function createResilientLogWriter(createStreamFn, options = {}) {
  if (typeof createStreamFn !== 'function') {
    throw new TypeError('createResilientLogWriter requires a stream factory function')
  }
  const cooldownMs = Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0
    ? options.cooldownMs
    : DEFAULT_COOLDOWN_MS
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const onDegrade = typeof options.onDegrade === 'function' ? options.onDegrade : () => {}
  const onRecover = typeof options.onRecover === 'function' ? options.onRecover : () => {}

  let current = null
  let degraded = false
  let degradedUntil = 0
  let reportedDegraded = false
  let ended = false

  function destroyStreamSafely(stream) {
    if (!stream) return
    try {
      if (typeof stream.destroy === 'function') stream.destroy()
      else if (typeof stream.end === 'function') stream.end()
    } catch { /* ignore cleanup failure on broken stream */ }
  }

  function enterDegraded(sourceStream, error) {
    if (sourceStream && current === sourceStream) {
      current = null
      destroyStreamSafely(sourceStream)
    }
    degraded = true
    degradedUntil = now() + cooldownMs
    if (!reportedDegraded) {
      reportedDegraded = true
      try { onDegrade(error) } catch { /* logging callback failure must never crash */ }
    }
  }

  function openStream() {
    let stream
    try {
      stream = createStreamFn()
    } catch (error) {
      enterDegraded(null, error)
      return null
    }
    if (!stream || typeof stream.write !== 'function') {
      enterDegraded(null, new Error('Log stream factory did not return a writable stream'))
      return null
    }
    if (typeof stream.on === 'function') {
      stream.on('error', (error) => {
        if (ended || stream !== current) return
        enterDegraded(stream, error)
      })
    }
    current = stream
    return stream
  }

  openStream()

  return {
    get isDegraded() {
      return degraded
    },

    write(chunk) {
      if (ended) return false
      if (degraded) {
        if (now() < degradedUntil) return true
        const reopened = openStream()
        if (!reopened) return true
        degraded = false
        reportedDegraded = false
        try { onRecover() } catch { /* ignore */ }
      }
      if (!current) return true
      const active = current
      try {
        active.write(chunk)
      } catch (error) {
        if (active === current) enterDegraded(active, error)
      }
      // Never propagate downstream file backpressure to child stdio pipes.
      return true
    },

    end(finalChunk) {
      if (ended) return
      ended = true
      const active = current
      current = null
      if (!active) return
      try {
        if (degraded) {
          destroyStreamSafely(active)
        } else if (finalChunk !== undefined) {
          active.end(finalChunk)
        } else {
          active.end()
        }
      } catch { /* ignore close error on shutdown */ }
    },
  }
}

module.exports = { createResilientLogWriter, DEFAULT_COOLDOWN_MS }
