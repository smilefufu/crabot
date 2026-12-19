import path from 'node:path'
import { EXECUTION_PROTECTION_RETRY_MESSAGE, RpcError } from 'crabot-shared'

const coreRoot = path.resolve(__dirname, '../../..')

export function assertHostExecutionAllowed(): void {
  require('../../../scripts/lib/system-host-execution.cjs').assertHostExecutionAllowed(coreRoot)
}

export function requiresManagedSystemExecution(): boolean {
  const { assertSelectedCli } = require('../../../scripts/lib/cli-location.cjs')
  return require('../../../scripts/lib/system-host-execution.cjs').requiresManagedSystemExecution(assertSelectedCli(coreRoot))
}

export function requiresManagedWork(): boolean {
  return require('../../../scripts/lib/system-host-execution.cjs').requiresManagedWork(coreRoot)
}

export function isSelectedPersonalRelease(): boolean {
  const { selectedHostInstallation } = require('../../../scripts/lib/system-host-execution.cjs')
  return !!selectedHostInstallation(coreRoot)
}

export function installedPersonalExecutionPlatform(): NodeJS.Platform | undefined {
  const { isDevelopmentTree } = require('../../../scripts/lib/development-environment.mjs')
  if (isSelectedPersonalRelease() || (!requiresManagedSystemExecution() && isDevelopmentTree(coreRoot))) {
    return process.platform
  }
}

/** Local refusal; never a Provider outage or a reason for lossy context recovery. */
export class ExecutionProtectionError extends RpcError {
  readonly cause: unknown

  constructor(cause: unknown) {
    super('SERVICE_UNAVAILABLE', EXECUTION_PROTECTION_RETRY_MESSAGE)
    this.name = 'ExecutionProtectionError'
    this.cause = cause
  }
}

export async function assertExecutionProtection(verify?: () => Promise<void>): Promise<void> {
  try {
    await verify?.()
  } catch (error) {
    if (error instanceof ExecutionProtectionError || (error instanceof Error && error.name === 'AbortError')) throw error
    throw new ExecutionProtectionError(error)
  }
}

/** Retain refusals for this run; successful checks are always performed again. */
export function createExecutionProtectionCheck(verify?: () => Promise<void>): (() => Promise<void>) | undefined {
  if (!verify) return undefined
  let refused: ExecutionProtectionError | undefined
  return async () => {
    if (refused) throw refused
    try {
      await assertExecutionProtection(verify)
    } catch (error) {
      if (error instanceof ExecutionProtectionError) refused ??= error
      throw error
    }
    if (refused) throw refused
  }
}
