import type { ExecutionControlErrorCode } from './execution-control-types.js'

export class ExecutionControlError extends Error {
  constructor(readonly code: ExecutionControlErrorCode) { super(code) }
}
