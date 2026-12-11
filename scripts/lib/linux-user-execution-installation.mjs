// Root-published personal CLI payload only. Source registration and runtime birth remain independent.
import { verifyRootExecutionInstallation } from './root-execution-installation.mjs'

export const verifyLinuxUserExecutionInstallation = root => verifyRootExecutionInstallation(root, 'user')
