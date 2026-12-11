// Read-only native-startup checks. Mode adapters own registration and maintenance policy.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import cliLocation from './cli-location.cjs'
import { readInstalledCoreRelease } from './core-release.mjs'

const instance = entry => createHash('sha256').update(entry.uid + '\0' + entry.data_dir).digest('hex')
const unavailable = () => Object.assign(new Error('原受管启动身份无法核验。'), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })

/** Read-only polling closes only the expected controller publication race. Never replays start or business. */
export async function assertManagedController(entry, { open, waitMs = 15000 } = {}) {
  if (typeof open !== 'function' || !entry || !Number.isSafeInteger(entry.uid) || entry.uid <= 0 || entry.uid > 0xfffffffe
    || typeof entry.data_dir !== 'string' || !path.isAbsolute(entry.data_dir) || path.normalize(entry.data_dir) !== entry.data_dir || entry.data_dir === '/' || /[\0\r\n]/.test(entry.data_dir)
    || process.platform !== 'linux' || !Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 15000) throw unavailable()
  const deadline = Date.now() + waitMs
  for (;;) {
    let client
    try {
      client = await open({ requestMs: Math.min(1000, Math.max(1, deadline - Date.now())) })
      const proof = await client.call({ method: 'check_controller', uid: entry.uid })
      if (!proof || Object.keys(proof).sort().join(',') !== 'instance_id,startup_id,verified' || proof.verified !== true || proof.instance_id !== instance(entry)
        || typeof proof.startup_id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(proof.startup_id)) throw unavailable()
      return Object.freeze({ ...proof })
    } catch (error) {
      if (error.code !== 'NOT_READY' || Date.now() >= deadline) throw unavailable()
    } finally { client?.close() }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

// Root hashes the entire protected release before dispatching this controller.
// Bind that fact to the original startup and recheck selection at each use.
export function createManagedStartupReleaseCheck(root, { scope, original, checkController, assertAllowed }) {
  root = path.resolve(root)
  const fail = () => { throw Object.assign(new Error('本次启动所选的受保护 Core 已变化，请管理员检查当前完整安装。'), { code: 'CRABOT_CORE_INTEGRITY' }) }
  const identity = () => {
    const stat = fs.lstatSync(root, { bigint: true })
    if (!stat.isDirectory() || stat.uid !== 0n || stat.mode & 0o7022n || fs.realpathSync(root) !== root) fail()
    return stat.dev + ':' + stat.ino
  }
  const directory = identity(), selection = cliLocation.assertSelectedCli(root)
  if (!['system', 'user'].includes(scope) || typeof checkController !== 'function' || typeof assertAllowed !== 'function' || selection?.scope !== scope || selection.coreRoot !== root) fail()
  const assertSelection = () => {
    const current = cliLocation.assertSelectedCli(root)
    if (identity() !== directory || current?.scope !== scope || current.coreRoot !== root || current.id !== selection.id) fail()
  }
  return async (candidate, { version } = {}) => {
    if (path.resolve(candidate) !== root) fail()
    const controller = await checkController()
    if (controller.startup_id !== original.startup_id) throw unavailable()
    await assertAllowed(controller)
    assertSelection()
    const release = await readInstalledCoreRelease(root, { version })
    assertSelection()
    if (release.inventory_sha256 !== selection.id) fail()
    return release
  }
}
