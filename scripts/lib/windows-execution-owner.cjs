'use strict'
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const { win32 } = require('node:path')
const { createWindowsMxcStreams } = require('./windows-mxc-streams.cjs')

async function digest(path, maximum, signal) {
  const file = await fs.open(path, 'r')
  try {
    signal.throwIfAborted()
    const stat = await file.stat()
    if (!stat.isFile() || stat.size < 1 || stat.size > maximum) throw new Error('Unexpected Windows work material size')
    const result = createHash('sha256')
    const stream = file.createReadStream({ autoClose: false, signal })
    for await (const block of stream) result.update(block)
    return result.digest('hex')
  } finally { await file.close() }
}

function localPath(path) {
  return typeof path === 'string' && /^[a-z]:\\/i.test(path) && win32.normalize(path) === path && !/[\0\r\n"]/.test(path)
}

// Private to the trusted installation owner. Only its catalogue resolves a reference
// to the pinned MXC image and policy. No business input supplies a program or argv.
function createWindowsMxcExecutionOwner(budget, resolveLaunch, dependencies = {}) {
  const native = dependencies.native ?? require('./process-identity.cjs')
  const checksum = dependencies.digest ?? digest
  if (native.isWindowsExecutionStandardUser() !== true) throw new Error('Windows MXC execution requires an interactive standard user')
  const originals = dependencies.originals
  if (originals !== undefined && (typeof originals?.markCreating !== 'function' || typeof originals.bindSuspended !== 'function'))
    throw new Error('Windows original work accounting is unavailable')
  const { memory_bytes, pids, cpu_rate } = budget
  const businessLimit = Object.freeze({ memory_bytes, pids, cpu_rate })
  const scope = native.createWindowsExecutionScope(memory_bytes, pids, cpu_rate)
  const retained = new Set()
  const failures = new WeakMap()
  let closed = false
  async function prepare(reference, signal, stdio) {
    if (originals && !stdio) throw new Error('Windows accounted work requires its original MXC handoff')
    const tracked = stdio && reference !== null && typeof reference === 'object'
    if (tracked) failures.delete(reference)
    const slot = { work: null, nativePending: false, failure: undefined }
    try {
      signal.throwIfAborted()
      if (closed) throw new Error('Windows execution owner has closed')
      if (retained.size >= pids) throw Object.assign(new Error('Windows work capacity is unavailable'), { code: 'CAPACITY_WAIT' })
      retained.add(slot)
      return await prepareReserved(reference, signal, slot, stdio)
    } catch (error) {
      if (!slot.work) retained.delete(slot)
      if (tracked && error !== null && typeof error === 'object') {
        if (!slot.nativePending) failures.set(reference, { error, outcome: Object.freeze({ state: 'not_created' }) })
        else if (slot.failure === error) failures.set(reference, { error, outcome: Object.freeze({ state: 'unknown', work: slot.work }) })
      }
      throw error
    }
  }
  async function prepareReserved(reference, signal, slot, stdio) {
    const selected = await resolveLaunch(reference, signal)
    signal.throwIfAborted()
    const directory = selected.directory
    const image = selected.executable?.path, policy = selected.policy?.path
    const imageHash = selected.executable?.sha256, policyHash = selected.policy?.sha256
    if (!localPath(directory) || !localPath(image) || !localPath(policy) || win32.basename(image).toLowerCase() !== 'wxc-exec.exe'
      || win32.dirname(policy) !== directory || win32.basename(policy).toLowerCase() !== 'policy.json'
      || !/^[0-9a-f]{64}$/.test(imageHash) || !/^[0-9a-f]{64}$/.test(policyHash) || typeof selected.requireCurrent !== 'function') {
      throw new Error('Expected verified Windows MXC image and original private policy')
    }
    const launcher = stdio ? selected.launcher?.path : undefined
    const launcherHash = stdio ? selected.launcher?.sha256 : undefined
    if (stdio && (!localPath(launcher) || win32.basename(launcher).toLowerCase() !== 'crabot.exe'
      || win32.basename(win32.dirname(launcher)).toLowerCase() !== 'bin' || !/^[0-9a-f]{64}$/.test(launcherHash ?? '')))
      throw new Error('Expected the verified original Windows handoff launcher')
    if (stdio && ['prepareWindowsMxcHandoff', 'bindWindowsMxcHandoff', 'verifyWindowsMxcHandoff', 'windowsMxcLauncherExited',
      'createPipeServer', 'acceptPipe', 'closePipeServer', 'inspectPeer', 'readPipe', 'writePipe',
      'readWindowsMxcPipe', 'writeWindowsMxcPipe', 'closeWindowsMxcPipe'].some(method => typeof native[method] !== 'function'))
      throw new Error('Original Windows MXC stream component is unavailable')
    const requireCurrent = selected.requireCurrent.bind(selected)
    await requireCurrent(signal)
    signal.throwIfAborted()
    if (closed) throw new Error('Windows execution owner has closed')
    // A later failure must account for the original Windows reservation and any attempted process.
    slot.nativePending = true
    const pins = []
    const releasePins = () => {
      while (pins.length) { native.releaseDirectoryPin(pins[pins.length - 1]); pins.pop() }
    }
    let original
    try {
      for (const dir of new Set([win32.dirname(image), directory, ...(stdio ? [win32.dirname(launcher)] : [])])) pins.push(native.pinDirectory(dir))
      if (!native.isPrivateDirectory(directory) || !native.isPrivateFile(policy)) throw new Error('Windows MXC control material is not private')
      original = native.reserveWindowsExecutionWork(scope)
    } catch (error) {
      releasePins()
      // The reserve call can only create an empty Job. No Job was returned and all acquired pins are now closed.
      slot.nativePending = false
      throw error
    }
    let attempted = false, kernelClosed = false, checkingBeforeCreation = false, pipes, ticket
    const retirement = new AbortController()
    const interruptChecks = () => {
      if (!retirement.signal.aborted) retirement.abort(new Error('Windows work authorization has changed'))
    }
    const assertAuthorized = async checking => {
      await requireCurrent(checking)
      checking.throwIfAborted()
      if (native.isWindowsExecutionStandardUser() !== true || !native.isPrivateDirectory(directory) || !native.isPrivateFile(policy))
        throw new Error('Windows work authorization has changed')
    }
    const owned = Object.freeze({
      observe() { return native.observeWindowsExecutionWork(original) },
      async start(currentSignal) {
        if (attempted || retirement.signal.aborted || kernelClosed) throw new Error('The original Windows work cannot start again')
        attempted = true
        try {
          const checking = AbortSignal.any([signal, currentSignal, retirement.signal])
          const materials = [[image, 512 * 1024**2, imageHash], [policy, 1024**2, policyHash]]
          if (stdio) materials.push([launcher, 32 * 1024**2, launcherHash])
          for (const [path, maximum, expected] of materials) {
            checking.throwIfAborted()
            if (await checksum(path, maximum, checking) !== expected) throw new Error('Windows MXC work material changed')
          }
          checking.throwIfAborted()
          await assertAuthorized(checking)
          const peer = stdio ? owned.observe().process : null
          native.resumeWindowsExecutionWork(original)
          if (stdio) {
            const bindObserver = originals && (async (work, bound) => {
              if (await originals.bindSuspended(reference, ticket, work, bound) !== true)
                throw new Error('Windows original observer has not been recorded')
            })
            return await pipes.accept(original, peer, assertAuthorized, checking, bindObserver)
          }
        } catch (error) {
          if (!kernelClosed) owned.cancel()
          throw error
        }
      },
      cancel() {
        if (kernelClosed) return
        try { native.terminateWindowsExecutionWork(original) }
        finally { interruptChecks(); pipes?.close() }
      },
      close() {
        if (!kernelClosed) {
          const observed = owned.observe()
          if (observed.state !== 'stopped' || checkingBeforeCreation &&
            (observed.active_processes !== 0 || observed.process !== null || observed.exit_code !== null))
            throw new Error('Original Windows work tree exit has not been verified')
          // This releases the kernel work handle. The caller still needs the original backend's own settlement proof.
          native.closeWindowsExecutionWork(original)
          kernelClosed = true
          interruptChecks()
        }
        pipes?.close()
        releasePins()
        retained.delete(slot)
      },
    })
    slot.work = owned
    try {
      if (stdio) {
        pipes = createWindowsMxcStreams(native)
        if (originals) {
          checkingBeforeCreation = true
          await assertAuthorized(signal)
          signal.throwIfAborted()
          // Once the write begins its result may be unknown, even if it throws.
          checkingBeforeCreation = false
          ticket = originals.markCreating(reference, businessLimit)
          if (!ticket || typeof ticket !== 'object' || !Object.isFrozen(ticket)) throw new Error('Windows work creation record is unavailable')
        }
        native.prepareWindowsMxcHandoff(original, launcher, pipes.names, directory, image)
      } else native.prepareWindowsExecutionWork(original, image, ['--config', policy], directory, [policy])
    } catch (cause) {
      let failure = cause
      const closeImmediately = checkingBeforeCreation || cause?.code === 'CAPACITY_WAIT'
      try {
        owned.cancel()
        if (closeImmediately) owned.close()
        if (checkingBeforeCreation) slot.nativePending = false
      } catch (cleanupError) { failure = new AggregateError([cause, cleanupError], 'Windows work still needs cancellation or settlement') }
      if (closeImmediately && failure === cause) throw cause
      const error = new Error('Windows work creation could not be verified', { cause: failure })
      error.code = 'OUTCOME_UNKNOWN'
      Object.defineProperty(error, 'work', { value: owned })
      slot.failure = error
      throw error
    }
    return owned
  }
  return Object.freeze({
    prepare: (reference, signal) => prepare(reference, signal, false),
    prepareStdio: (reference, signal) => prepare(reference, signal, true),
    failedPreparation(reference, error) {
      const entry = failures.get(reference)
      return entry && entry.error === error ? entry.outcome : undefined
    },
    close() {
      if (retained.size) throw new Error('Windows execution owner still has retained work')
      if (!closed) { native.closeWindowsExecutionScope(scope); closed = true }
    },
  })
}

// This empty-job probe describes the installed execution base. It starts no work
// and cannot qualify the MXC backend, a particular workload or human consent.
function unpreparedWindowsExecutionReasons(loadNative = () => require('./process-identity.cjs')) {
  const reasons = ['PROFILE_UNQUALIFIED']
  let native
  try { native = loadNative() } catch { return [...reasons, 'OWNER_UNVERIFIED', 'RESOURCE_UNVERIFIED'] }
  try {
    if (native.isWindowsExecutionStandardUser() !== true) reasons.push('OWNER_UNVERIFIED')
  } catch { reasons.push('OWNER_UNVERIFIED') }
  try {
    const jobMethods = ['createWindowsExecutionScope', 'reserveWindowsExecutionWork', 'prepareWindowsExecutionWork',
      'observeWindowsExecutionWork', 'resumeWindowsExecutionWork', 'terminateWindowsExecutionWork',
      'closeWindowsExecutionWork', 'closeWindowsExecutionScope']
    if (jobMethods.some(method => typeof native[method] !== 'function')) return [...reasons, 'RESOURCE_UNVERIFIED']
    const empty = native.createWindowsExecutionScope(64 * 1024 * 1024, 1, 100)
    native.closeWindowsExecutionScope(empty)
  } catch { reasons.push('RESOURCE_UNVERIFIED') }
  return reasons
}

module.exports = { createWindowsMxcExecutionOwner, unpreparedWindowsExecutionReasons, digest }
