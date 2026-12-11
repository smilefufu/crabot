// Load only after the fixed Root prelude trusts its payload. This is not a bootstrap or policy grant.
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { LinuxExecutionManagedCoreLauncher } from '../../crabot-core/dist/execution-managed-core-launcher.js'
import { verifyLinuxUserExecutionInstallation } from './linux-user-execution-installation.mjs'
import { linuxUserRegistrationBinding } from '../../crabot-core/dist/linux-user-installation-record.js'

const unavailable = () => Object.assign(new Error('本机个人安装或其原受管启动绑定无法核验。'), { code: 'NOT_READY' })

export function createLinuxUserManagedCoreLauncher({ root, installation, configuration, journal }, dependencies) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw unavailable()
  const record = installation.read()
  if (!record) throw unavailable()
  const original = structuredClone(record)
  const assertOriginal = () => {
    dependencies.assertOwner()
    if (!isDeepStrictEqual(installation.read(), original)) throw unavailable()
  }
  const qualify = async () => {
    assertOriginal()
    const current = await verifyLinuxUserExecutionInstallation(root)
    assertOriginal()
    return current.core_id === original.core_id && isDeepStrictEqual(current.programs, programs)
  }
  const programs = { node: path.join(root, '.product-runtime/node/bin/node'), controller: path.join(root, 'scripts/linux-user-service.mjs'),
    core: path.join(root, 'crabot-core/dist/main.js'), helper: path.join(root, 'crabot-core/dist/execution-linux-resource-helper-main.js') }
  const account = { ...original.account, data_dir: original.data_dir, port_offset: 0, enabled: true, autostart: false,
    registration_binding: linuxUserRegistrationBinding(original) }
  const instance_id = createHash('sha256').update(account.uid + '\0' + account.data_dir).digest('hex')
  return new LinuxExecutionManagedCoreLauncher({ deployment_mode: 'user',
    baseline_id: configuration.baseline_id, instance_id, account,
    node: programs.node, controller_entry: programs.controller, core_entry: programs.core,
    launch: configuration.launch, wait_ms: configuration.wait_ms,
  }, journal, { ...dependencies, assertOwner: assertOriginal,
    qualifyInstallation: qualify,
    verifyAccount: current => {
      assertOriginal()
      return isDeepStrictEqual(current, account)
    },
  })
}
