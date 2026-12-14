import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { isAdminUserSandboxSettingParams, isVerifiedUserSandboxSetting } from './user-sandbox-setting.js'

const change = { challenge_id: randomUUID(), expires_at: Date.now() + 1000, installation_id: 'original-installation',
  owner: 'owner', admin_runtime_id: 'original-admin', human_session: '1'.repeat(64), desired_policy: 'disabled', expected_revision: 0 }
const confirmation = { challenge_id: change.challenge_id, receipt: 'native-receipt' }

test('accepts the four original setting actions and their closed shapes', () => {
  for (const value of [{ action: 'read' }, { action: 'cancel', challenge_id: change.challenge_id }, { action: 'confirm_disable', change },
    { action: 'save', change, confirmation }, { action: 'save', change: { ...change, desired_policy: 'enabled' } }]) {
    assert.equal(isAdminUserSandboxSettingParams(value), true)
  }
  for (const value of [{ action: 'read', bearer: 'secret' }, { action: 'cancel', challenge_id: change.challenge_id, owner: 'other' },
    { action: 'cancel', challenge_id: 'unknown' }, { action: 'save', change }, { action: 'save', change, confirmation: { ...confirmation, challenge_id: randomUUID() } },
    { action: 'confirm_disable', change, confirmation }, { action: 'confirm_disable', change: { ...change, auth: true } },
    { action: 'confirm_disable', change: { ...change, human_session: 'claimed-user' } },
    { action: 'save', change: { ...change, desired_policy: 'enabled' }, confirmation }]) {
    assert.equal(isAdminUserSandboxSettingParams(value), false)
  }
})

test('releases only the five installed setting fields to the authenticated Admin', () => {
  const setting = { installation_id: 'install', owner: 'owner', desired_policy: 'disabled', running_policy: 'enabled', settings_revision: 1 }
  assert.equal(isVerifiedUserSandboxSetting(setting), true)
  for (const value of [{ ...setting, receipt: 'private' }, { ...setting, owner: '' }, { ...setting, desired_policy: 'unknown' },
    { ...setting, settings_revision: -1 }, { ...setting, settings_revision: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.equal(isVerifiedUserSandboxSetting(value), false)
  }
})
