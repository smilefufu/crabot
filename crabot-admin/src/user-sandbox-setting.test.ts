import { expect, it, vi } from 'vitest'
import { RuntimeRpcError } from 'crabot-shared'
import { UserSandboxSettingController, type UserSandboxSettingAuthority } from './user-sandbox-setting.js'

const close = { desired_policy: 'disabled', expected_revision: 0 } as const

function fixture(off = false) {
  let current: Awaited<ReturnType<UserSandboxSettingAuthority['read']>> = {
    installation_id: 'current-installation', owner: 'current-owner', settings_revision: 0,
    desired_policy: off ? 'disabled' : 'enabled', running_policy: off ? 'disabled' : 'enabled',
  }
  const read = vi.fn(async () => current)
  const confirmDisable = vi.fn<UserSandboxSettingAuthority['confirmDisable']>().mockImplementation(async change => ({
    challenge_id: change.challenge_id, receipt: 'fixture-owned-native-receipt',
  }))
  const save = vi.fn<UserSandboxSettingAuthority['save']>().mockImplementation(async (change, confirmation) => {
    if (change.expected_revision !== current.settings_revision) throw new RuntimeRpcError('NOT_READY', 'changed')
    if (change.desired_policy === 'disabled' && confirmation?.challenge_id !== change.challenge_id) {
      throw new RuntimeRpcError('FORBIDDEN', 'no proof')
    }
    current = { ...current, desired_policy: change.desired_policy, settings_revision: current.settings_revision + 1 }
    return current
  })
  const controller = new UserSandboxSettingController({ read, confirmDisable, save })
  const life = new AbortController()
  const caller = { admin_runtime_id: 'current-admin-runtime', human_session: 'current-human-session',
    signal: life.signal, requireCurrent: vi.fn(async () => {}) }
  return { controller, caller, life, confirmDisable, save, read }
}

it('uses the original owner and revision for confirmation and saves the choice without changing the running policy', async () => {
  const f = fixture()
  await expect(f.controller.save(close, f.caller)).resolves.toEqual({
    desired_policy: 'disabled', settings_revision: 1, restart_required: true,
  })
  const challenge = f.confirmDisable.mock.calls[0][0]
  expect(challenge).toMatchObject({
    installation_id: 'current-installation', owner: 'current-owner',
    admin_runtime_id: 'current-admin-runtime', human_session: 'current-human-session',
    desired_policy: 'disabled', expected_revision: 0,
  })
  expect(f.save.mock.calls[0].slice(0, 2)).toEqual([challenge, {
    challenge_id: challenge.challenge_id, receipt: 'fixture-owned-native-receipt',
  }])
  await expect(f.controller.save(close, f.caller)).rejects.toHaveProperty('code', 'NOT_READY')
  await expect(f.controller.save({ ...close, expected_revision: 1 }, f.caller)).resolves.toMatchObject({ settings_revision: 1 })
  expect(f.confirmDisable).toHaveBeenCalledOnce()
  expect(f.save).toHaveBeenCalledOnce()
})

it('rejects supplied proof fields and a result from any other OS confirmation', async () => {
  const f = fixture()
  await expect(f.controller.save({ ...close, receipt: 'caller-supplied' }, f.caller)).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  expect(f.confirmDisable).not.toHaveBeenCalled()
  f.confirmDisable.mockResolvedValueOnce({ challenge_id: 'old-confirmation', receipt: 'fixture' })
  await expect(f.controller.save(close, f.caller)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.save).not.toHaveBeenCalled()
})

it('prevents a concurrent setting while the original confirmation is pending and ignores a late confirmation after cancellation', async () => {
  const f = fixture()
  let accept!: () => void
  f.confirmDisable.mockImplementationOnce(change => new Promise(resolve => {
    accept = () => resolve({ challenge_id: change.challenge_id, receipt: 'late' })
  }))
  const pending = expect(f.controller.save(close, f.caller)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await vi.waitFor(() => expect(accept).toBeTypeOf('function'))
  await expect(f.controller.save(close, f.caller)).rejects.toHaveProperty('code', 'NOT_READY')
  f.life.abort()
  accept()
  await pending
  expect(f.save).not.toHaveBeenCalled()
})

it('rejects a changed human session before saving and lets a current human restore the default without decreasing protection', async () => {
  const f = fixture()
  f.confirmDisable.mockImplementationOnce(async change => {
    f.caller.requireCurrent.mockRejectedValue(new RuntimeRpcError('FORBIDDEN', 'invalid session'))
    return { challenge_id: change.challenge_id, receipt: 'old-session' }
  })
  await expect(f.controller.save(close, f.caller)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.save).not.toHaveBeenCalled()

  const disabled = fixture(true)
  await expect(disabled.controller.save({ desired_policy: 'enabled', expected_revision: 0 }, disabled.caller)).resolves.toEqual({
    desired_policy: 'enabled', settings_revision: 1, restart_required: true,
  })
  expect(disabled.confirmDisable).not.toHaveBeenCalled()
})

it('rejects a confirmation that returns after its original deadline', async () => {
  const f = fixture()
  vi.useFakeTimers()
  try {
    f.confirmDisable.mockImplementationOnce(async change => {
      vi.setSystemTime(change.expires_at + 1)
      return { challenge_id: change.challenge_id, receipt: 'expired' }
    })
    await expect(f.controller.save(close, f.caller)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.save).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})
