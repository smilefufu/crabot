import { expect, it, vi } from 'vitest'
import { verifyPersonalWorkerConnection } from '../../src/workers/personal-external-connection.js'

const current = (mode = 'admin_provider') => ({
  revision: 8, statuses: [{
    impl: 'claude-code', policy_revision: 8, enabled: true, installed: true, ready: true,
    connection_mode: mode, connection_revision: 'a'.repeat(64),
  }],
})

it.each(['existing_host', 'native_account'] as const)('uses %s without requesting an Admin connection', async mode => {
  const resolve = vi.fn(async () => { throw Error('must not resolve') })
  await verifyPersonalWorkerConnection('claude-code', () => current(mode), resolve)
  expect(resolve).not.toHaveBeenCalled()
})

it.each(['valid', 'stale-policy', 'stale-connection', 'changed', 'disabled', 'replaced', 'missing', 'unsupported'] as const)(
  'revalidates the selected connection after the real response for %s', async fault => {
    const original = current()
    if (fault === 'missing') original.statuses = []
    if (fault === 'unsupported') original.statuses[0].connection_mode = 'unsupported'
    const resolve = vi.fn(async (revision: number) => {
      expect(revision).toBe(8)
      if (fault === 'changed') original.statuses[0].connection_revision = 'b'.repeat(64)
      if (fault === 'disabled') original.statuses[0].enabled = false
      if (fault === 'replaced') original.statuses[0].connection_mode = 'existing_host'
      return { policy_revision: fault === 'stale-policy' ? 7 : 8, connection_revision: (fault === 'stale-connection' ? 'b' : 'a').repeat(64) }
    })
    const outcome = verifyPersonalWorkerConnection('claude-code', () => original, resolve)
    if (fault === 'valid') await expect(outcome).resolves.toBeUndefined()
    else await expect(outcome).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(resolve).toHaveBeenCalledTimes(fault === 'missing' || fault === 'unsupported' ? 0 : 1)
  },
)
