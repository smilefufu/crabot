import type { ExecutionControlErrorCode } from './execution-control-types.js'

export class ExecutionControlError extends Error {
  constructor(readonly code: ExecutionControlErrorCode) { super(code) }
}

export const controlErrorCode = (value: unknown): value is ExecutionControlErrorCode => typeof value === 'string'
  && ['INVALID_REQUEST','UNAUTHORIZED','STALE_INSTANCE','NOT_READY','CAPACITY_WAIT','OUTCOME_UNKNOWN','SERVICE_UNAVAILABLE'].includes(value)
