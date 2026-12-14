'use strict'

// Space fresh status reads before opening a Root socket. Never cache a result or retry work.
module.exports = function createReadinessWait(capacityError) {
  const spacingMs = 200, queueLimit = 4, waitMs = 1000
  let nextAt = 0, pending = 0
  let queue = Promise.resolve()

  return async function waitForReadinessSlot() {
    if (pending >= queueLimit) throw capacityError()
    const deadline = performance.now() + waitMs
    pending++
    const slot = queue.then(async () => {
      const delay = Math.ceil(nextAt - performance.now())
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      if (performance.now() >= deadline) throw capacityError()
      nextAt = performance.now() + spacingMs
    })
    queue = slot.catch(() => {})
    try { await slot } finally { pending-- }
  }
}
