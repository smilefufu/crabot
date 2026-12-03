import { ExecutionControlError } from './execution-control-protocol.js'

/** Fixed first-load configuration shared by the original parent and task slices. */
export const executionSystemdDirectory = '/run/systemd/system'
export const executionShutdownConfig = '[Unit]\nDefaultDependencies=no\n'

export function executionShutdownDropIn(unit: string): string {
  if (!/^[A-Za-z0-9_-]{1,220}\.slice$/.test(unit)) throw new ExecutionControlError('NOT_READY')
  return executionSystemdDirectory + '/' + unit + '.d/00-crabot-shutdown.conf'
}

export function hasExecutionShutdownOrdering(defaultDependencies: string, before: string, conflicts: string): boolean {
  return defaultDependencies === 'no' && ![before, conflicts].some(value => value.split(/\s+/).includes('shutdown.target'))
}
