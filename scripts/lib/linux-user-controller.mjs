// This fixed UID adapter never registers an installation or inherits employee maintenance authority.
import native from './process-identity.cjs'
import cliLocation from './cli-location.cjs'
import hostExecution from './system-host-execution.cjs'
import { connectExecutionStartup } from '../../crabot-core/dist/execution-startup-client.js'
import { assertManagedController, createManagedStartupReleaseCheck } from './managed-execution-startup.mjs'

const unavailable = () => Object.assign(new Error('个人受管启动尚未核验，请从原安装的准备入口修复后重试。'), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
const connect = options => connectExecutionStartup('/run/crabot-execution-startup', native.inspectPeerCredentials,
  { inFlight: 1, frameBytes: 8192, pendingBytes: 16392, requestMs: 1000, ...options })

/** Read-only proof before any personal data preparation or log creation. */
export async function bindLinuxUserController(root, { open = connect, waitMs = 15000 } = {}) {
  const uid = process.getuid?.(), data_dir = process.env.DATA_DIR
  const allowed = () => {
    const selected = cliLocation.assertSelectedCli(root)
    if (process.platform !== 'linux' || !Number.isSafeInteger(uid) || uid <= 0 || uid !== process.getuid?.() || uid !== process.geteuid?.()
      || !data_dir || process.env.DATA_DIR !== data_dir || process.env.CRABOT_PORT_OFFSET !== '0'
      || selected?.scope !== 'user' || hostExecution.requiresManagedSystemExecution(selected)) throw unavailable()
  }
  allowed()
  const entry = Object.freeze({ uid, data_dir })
  const checkController = () => assertManagedController(entry, { open, waitMs })
  const original = await checkController()
  allowed()
  const verifyRelease = createManagedStartupReleaseCheck(root, { scope: 'user', original, checkController, assertAllowed: allowed })
  return { entry, original, verifyRelease }
}
