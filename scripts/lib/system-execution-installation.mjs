// System selection stays strict; the shared verifier grants no process or backend authority.
import { verifyRootExecutionInstallation } from './root-execution-installation.mjs'

export const verifySystemExecutionInstallation = root => verifyRootExecutionInstallation(root, 'system')
