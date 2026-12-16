'use strict'
const { randomBytes } = require('node:crypto')

function check(test) {
  if (!test) throw new Error('Windows 原工作观察依据无法核实')
}
function sameProcess(a, b) {
  return a && b && a.pid === b.pid && a.parent === b.parent && a.started === b.started
    && a.owner === b.owner && a.executable === b.executable
}
function checkedOutcome(row, src) {
  if (!src || !row.observer || !row.mxc || src.file_id !== row.observer.result_id || src.work_id !== row.work_id
    || src.boot_id !== row.boot_id || src.core_pid !== row.core.pid || src.core_started !== row.core.started || src.mxc_pid !== row.mxc.pid || src.mxc_started !== row.mxc.started
    || src.observer_pid !== row.observer.pid || src.observer_started !== row.observer.started || src.observer_exited !== true
    || src.active_processes !== 0 || !Number.isInteger(src.exit_code) || src.exit_code < 0 || src.exit_code > 0xffffffff) return undefined
  return { ...src, result_id: src.file_id }
}
function confirmWindowsWorkExit(native, row, journal, slot) {
  return checkedOutcome(row, native.readWindowsWorkObservation(journal, slot, row))
}

// Only the trusted Windows owner gets this interface. The observer receives three reduced
// handles owned by its own process. No caller supplies a host PID, image or command.
function createWindowsWorkObserver(limits, native = require('./process-identity.cjs')) {
  const { memory_bytes, pids, cpu_rate } = limits
  check([memory_bytes,pids,cpu_rate].every(v => Number.isSafeInteger(v) && v > 0) && cpu_rate <= 10000)
  const budget = Object.freeze({ memory_bytes, pids, cpu_rate })
  async function bind({ work, ticket, journal, signal }) {
    const bound = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    bound.throwIfAborted()
    const key = randomBytes(32).toString('hex')
    let server = native.createPipeServer('\\\\.\\pipe\\crabot-desktop-' + key), peer
    function closeServer() { if (server) { native.closePipeServer(server); server = undefined } }
    function close() { closeServer(); if (peer) { native.closeWindowsMxcPipe(peer); peer = undefined } }
    bound.addEventListener('abort', close, { once: true })
    try {
      const original = native.startWindowsWorkObserver(journal, work, ticket.slot, ticket.work_id, ticket.boot_id, memory_bytes, pids, cpu_rate, key)
      peer = await native.acceptPipe(server)
      closeServer()
      bound.throwIfAborted()
      check(sameProcess(native.inspectPeer(peer),original.process))
      await native.writePipe(peer,original.packet)
      const ack = Buffer.alloc(4)
      let used = 0
      while (used < ack.length) {
        bound.throwIfAborted()
        const data = await native.readPipe(peer)
        check(Buffer.isBuffer(data) && data.length > 0 && data.length <= ack.length - used)
        used += data.copy(ack, used)
      }
      check(ack.equals(Buffer.from('CQWR')))
      bound.throwIfAborted()
      return { mxc: original.mxc, observer: { ...original.process, result_id: original.result_id } }
    } finally { bound.removeEventListener('abort', close); close() }
  }
  function confirm(row, journal, slot) {
    return confirmWindowsWorkExit(native, row, journal, slot)
  }
  function retire(row, journal, slot) {
    if (row.phase !== 'settled' || !row.observer || !row.mxc) return false
    const outcome = native.readWindowsWorkObservation(journal, slot, row)
    if (outcome === null) return true // Already removed after durable settlement.
    if (checkedOutcome(row, outcome)?.exit_code !== row.proof) return false
    return native.retireWindowsWorkObservation(journal, slot, row) === true
  }
  return Object.freeze({ budget, bind, confirm, retire })
}
module.exports = { createWindowsWorkObserver, confirmWindowsWorkExit }
