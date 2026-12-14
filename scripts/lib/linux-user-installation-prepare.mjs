// Imported only after the fixed Root prelude verifies the complete readonly source and interpreter.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import native from './process-identity.cjs'
import location from './cli-location.cjs'
import hostExecution from './system-host-execution.cjs'
import { verifyRootOwnedPath } from './root-protected-path.mjs'
import { publishLinuxUserExecutionPayload } from './linux-user-payload.mjs'
import { withLinuxUserPreparationRole } from './linux-user-preparation-role.mjs'
import { verifyLinuxUserExecutionInstallation } from './linux-user-execution-installation.mjs'
import { prepareExecutionPlatformForInstallation } from './execution-platform-prepare.mjs'
import { openLinuxUserDataDirectory } from '../../crabot-core/dist/linux-user-data-directory.js'
import { openLinuxUserInstallation } from '../../crabot-core/dist/linux-user-installation.js'
import { LinuxUserInstallationRegistry } from '../../crabot-core/dist/linux-user-installation-registry.js'
import { readLinuxUserInstallationIdentity } from '../../crabot-core/dist/linux-user-installation-identity.js'
import { assertNoLinuxUserPlatformRecords } from '../../crabot-core/dist/linux-user-preparation-state.js'
import { ExecutionPlatformState } from '../../crabot-core/dist/execution-platform-state.js'
import { parseLinuxExecutionInstalledProfile } from '../../crabot-core/dist/execution-installed-profile.js'
import { ExecutionPlatformInstallJournal, executionInstallFile } from '../../crabot-core/dist/execution-platform-install.js'
import { activeExecutionPlatformInstall, ExecutionPlatformUpgradeJournal, executionPlatformUpgradeFile } from '../../crabot-core/dist/execution-platform-upgrade.js'
import { ExecutionPlatformBootJournal, executionBootRecoveryFile, assertExecutionBootPrepared } from '../../crabot-core/dist/execution-platform-boot.js'
import { connectExecutionStartup } from '../../crabot-core/dist/execution-startup-client.js'

const registrations = '/var/lib/crabot-user-sandbox', payload = '/opt/crabot-user-sandbox'
const lockFile = '/run/crabot-user-sandbox-prepare.lock', retained = new Set()
const unavailable = () => Object.assign(new Error('本机个人准备尚未核验，请保留原登记和账本，检查失败阶段后从原固定准备入口重试。'), { code: 'NOT_READY' })
const digest = value => createHash('sha256').update(value).digest('hex')
function present(file) { try { return fs.lstatSync(file, { bigint: true }) } catch (error) { if (error.code === 'ENOENT') return null; throw error } }
const same = (a, b) => a && b && ['dev', 'ino', 'uid', 'mode', 'nlink'].every(key => a[key] === b[key])

function acquirePreparationOwner() {
  verifyRootOwnedPath('/run', true)
  const inspect = optional => {
    const info = present(lockFile)
    if (!info && optional) return null
    if (!info?.isFile() || info.uid !== 0n || (info.mode & 0o7777n) !== 0o600n || info.nlink !== 1n || info.size > 4096n) throw unavailable()
    return info
  }
  inspect(true)
  const processIdentity = native.inspectProcess(process.pid)
  if (!processIdentity || processIdentity.owner !== '0') throw unavailable()
  const handle = native.tryFileLock(lockFile, JSON.stringify({ pid: process.pid }))
  if (!handle) throw unavailable()
  retained.add(handle)
  let active = true, original
  const assertOwner = () => {
    if (!active || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || !retained.has(handle)
      || !isDeepStrictEqual(processIdentity, native.inspectProcess(process.pid)) || !same(original, inspect(false))) throw unavailable()
    verifyRootOwnedPath('/run', true)
  }
  const release = () => {
    let changed
    try { if (original) assertOwner() } catch (error) { changed = error }
    active = false
    try { native.releaseFileLock(handle); retained.delete(handle) }
    catch { throw Object.assign(unavailable(), { code: 'OUTCOME_UNKNOWN' }) }
    if (changed) throw changed
  }
  try { original = inspect(false); assertOwner(); return { assertOwner, release } }
  catch (error) { release(); throw error }
}

function privateDirectory(file, assertOwner) {
  assertOwner()
  verifyRootOwnedPath(path.dirname(file), true)
  let created = false
  try { fs.mkdirSync(file, { mode: 0o700 }); created = true }
  catch (error) { if (error.code !== 'EEXIST') throw error }
  if (created) fs.chmodSync(file, 0o700)
  const info = present(file)
  if (!info?.isDirectory() || info.uid !== 0n || (info.mode & 0o7777n) !== 0o700n || fs.realpathSync(file) !== file) throw unavailable()
  assertOwner()
}

const startupDirectory = '/run/crabot-execution-startup'
const connect = requestMs => connectExecutionStartup(startupDirectory, native.inspectPeerCredentials,
  { inFlight: 1, frameBytes: 8192, pendingBytes: 16392, requestMs })

/** First installation and exact retry. Different Core selection still requires the separate upgrade handoff. */
export async function prepareLinuxUserInstallation(source, request) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
    || hostExecution.requiresManagedSystemExecution({ scope: 'user' }) || !source || source.programs?.node !== process.execPath
    || !/^[a-f0-9]{64}$/.test(source.core_id) || typeof source.root !== 'string' || source.root !== path.resolve(source.root)
    || !request || Object.keys(request).sort().join(',') !== 'data_dir,uid' || !Number.isSafeInteger(request.uid)
    || request.uid <= 0 || request.uid > 0xfffffffe || typeof request.data_dir !== 'string'
    || request.data_dir === '/' || request.data_dir !== path.resolve(request.data_dir) || Buffer.byteLength(request.data_dir) > 4096
    || /[\u0000-\u001f\u007f]/.test(request.data_dir)) throw unavailable()
  source = Object.freeze({ root: source.root, core_id: source.core_id, programs: Object.freeze({ node: source.programs.node }) })
  request = Object.freeze({ ...request })
  const owner = acquirePreparationOwner()
  let installation, reader, directory, stage = 'verify_account'
  try {
    const identity = readLinuxUserInstallationIdentity(request.uid)
    owner.assertOwner()
    stage = 'verify_data'
    directory = openLinuxUserDataDirectory(request.uid, request.data_dir)
    const assertCurrent = () => { owner.assertOwner(); directory.assertCurrent() }
    privateDirectory(registrations, assertCurrent)
    const names = fs.readdirSync(registrations)
    if (names.length > 99 || names.some(name => !/^[1-9][0-9]*$/.test(name) || BigInt(name) > 0xfffffffen)
      || names.length === 99 && !names.includes(String(request.uid))) throw unavailable()
    privateDirectory(path.join(registrations, String(request.uid)), assertCurrent)
    let publication, sourceScope, qualified = false
    let previous
    if (present(path.join(registrations, String(request.uid), 'installation.json'))) {
      reader = new LinuxUserInstallationRegistry(source.core_id)
      previous = reader.readInstallation(request.uid)
    } else {
      installation = openLinuxUserInstallation(request.uid, native, (next, old) => {
        assertCurrent()
        const selected = publication && location.assertSelectedCli(publication.core_root)
        return qualified && old === null && next.core_id === publication.core_id && next.data_dir === directory.data_dir && next.source_scope === sourceScope
          && isDeepStrictEqual(next.account, identity.account) && next.machine_id === identity.machine_id
          && selected?.scope === 'user' && selected.id === publication.core_id && selected.root === payload
      })
      previous = installation.store.read()
      if (previous) throw unavailable()
    }
    let expectedRegistration = previous
    const readRegistration = () => reader ? reader.readInstallation(request.uid) : installation.store.read()
    const assertRegistration = () => {
      assertCurrent(); installation?.owner.assertOwner()
      if (!isDeepStrictEqual(readRegistration(), expectedRegistration)) throw unavailable()
    }
    const result = await withLinuxUserPreparationRole({ root: source.root, account: identity.account, directory }, async (verify, scope) => {
      sourceScope = scope
      const current = async () => { assertRegistration(); await verify(); assertRegistration() }
      await current()
      if (previous && (previous.data_dir !== request.data_dir || previous.source_scope !== scope || previous.core_id !== source.core_id)) throw unavailable()
      stage = 'publish_core'
      // Code publication has its own global lease; account/NSS checks belong at the surrounding phase boundaries.
      publication = await publishLinuxUserExecutionPayload({ sourceRoot: source.root, installRoot: payload, assertOwner: owner.assertOwner })
      await current()
      if (publication.core_id !== source.core_id) throw unavailable()
      const installed = await verifyLinuxUserExecutionInstallation(publication.core_root)
      await current()
      const profileBytes = fs.readFileSync(path.join(publication.core_root, 'execution-profile.json'))
      const profile = parseLinuxExecutionInstalledProfile(JSON.parse(profileBytes.toString('utf8')))
      stage = 'verify_original_state'
      if (!previous) {
        if (present('/var/lib/crabot-execution')) {
          const state = new ExecutionPlatformState('/var/lib/crabot-execution', profile.state_limits, assertRegistration, true)
          try { assertNoLinuxUserPlatformRecords(state, request.uid, request.data_dir) } finally { state.close() }
        } else {
          const originals = [executionInstallFile, executionPlatformUpgradeFile, executionBootRecoveryFile,
            '/run/crabot-execution-control', '/run/crabot-execution-startup', '/run/crabot-execution-engine',
            '/run/crabot-execution-domains', '/run/crabot-execution-workspaces', '/sys/fs/cgroup/crabot.slice/crabot-execution.slice']
          if (originals.some(file => present(file))) throw unavailable()
        }
      }
      await current()
      stage = 'register'
      let registered = previous
      if (!registered) {
        qualified = true
        try { registered = installation.store.register({ data_dir: request.data_dir, core_id: publication.core_id, source_scope: scope }) }
        finally { qualified = false }
        // The independent settings facility must be able to own its writer even while backend preparation fails or waits.
        installation.owner.release(); installation = undefined
        reader = new LinuxUserInstallationRegistry(source.core_id)
      }
      expectedRegistration = registered
      await current()
      stage = 'prepare_platform'
      let connection
      try { connection = await connect(1000) }
      catch (error) {
        const firstStart = error.code === 'ENOENT' && error.path === startupDirectory && !present(startupDirectory)
        if (error.code !== 'SERVICE_UNAVAILABLE' && !firstStart) throw error
      }
      finally { connection?.close() }
      await current()
      if (!connection) {
        await prepareExecutionPlatformForInstallation(publication.core_root, { ...installed, deployment_mode: 'user' })
        await current()
      }
      const binding = { core_id: installed.core_id, profile_sha256: digest(profileBytes),
        boot_id: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() }
      const active = activeExecutionPlatformInstall(new ExecutionPlatformInstallJournal(executionInstallFile, assertRegistration),
        new ExecutionPlatformUpgradeJournal(executionPlatformUpgradeFile, assertRegistration), binding)
      if (active.read().binding.boot_id !== binding.boot_id) {
        assertExecutionBootPrepared(active, new ExecutionPlatformBootJournal(executionBootRecoveryFile, assertRegistration), binding)
      }
      await current()
      stage = 'prepare_instance'
      const client = await connect(120000)
      try {
        await current()
        const prepared = await client.call({ method: 'prepare_instance', uid: request.uid })
        await current()
        if (prepared.instance_id !== digest(request.uid + '\0' + request.data_dir) || prepared.prepared !== true) throw unavailable()
      } finally { client.close() }
      return { installation_id: registered.installation_id, core_id: registered.core_id, uid: registered.account.uid, prepared: true }
    })
    assertCurrent(); installation?.owner.assertOwner()
    return result
  } catch (error) {
    if (error && typeof error === 'object' && Object.isExtensible(error)) error.user_prepare_stage = stage
    throw error
  } finally {
    try { directory?.close() }
    finally { try { installation?.owner.release() } finally { owner.release() } }
  }
}
