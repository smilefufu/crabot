import fs from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { installedExecutionProvisioning } from './execution-installed-provisioning.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'
import type { LinuxExecutionInstancePlan } from './execution-linux-instance-provisioner.js'
import { ExecutionControlError } from './execution-control-protocol.js'

afterEach(() => { vi.restoreAllMocks() })
it.each(['prepare', 'observe'] as const)('preserves original authorization failure when %s diagnostics fail, before OS work', async method => {
  const open = vi.spyOn(fs, 'openSync'), log = vi.spyOn(console, 'error').mockImplementation(() => { throw Error('diagnostic unavailable') })
  const error = new ExecutionControlError('STALE_INSTANCE');error.message = 'private original context'
  const provider = installedExecutionProvisioning({} as LinuxExecutionInstalledProfile, {} as LinuxExecutionObjectCapacityProfile,
    {} as Parameters<typeof installedExecutionProvisioning>[2], () => { throw error })
  const plan = { account: { uid: 62001 } } as LinuxExecutionInstancePlan
  await expect(provider[method](plan, {} as Parameters<typeof provider.prepare>[1], () => { throw error })).rejects.toBe(error)
  expect(open).not.toHaveBeenCalled()
  expect(log).toHaveBeenCalledOnce()
  expect(log.mock.calls[0][0]).not.toContain('private original context')
})
