import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAdminManagedCodexApprovalRequest } from './admin-managed-codex-approval.js'

const id = '11111111-1111-4111-8111-111111111111'
const observe = { operation: 'observe', worker_id: 'w-' + id, incarnation_id: id }
const answer = { operation: 'answer', decision_id: id, decision: 'accept' }

test('human Codex requests accept only original Worker lookup and a one-time decision', () => {
  for (const value of [observe, answer, { ...answer, decision: 'decline' }]) {
    assert.deepEqual(parseAdminManagedCodexApprovalRequest(value), value)
    assert.notEqual(parseAdminManagedCodexApprovalRequest(value), value)
  }
})

test('human Codex requests reject self-asserted authority, native approvals, paths and open shapes', () => {
  for (const value of [null, [], '', {}, { ...observe, worker_id: id }, { ...observe, incarnation_id: '../other' },
    { ...observe, worker_id: 'w-' + id.toUpperCase().replace('1', 'A') }, { ...observe, owner: '1001' },
    { ...observe, human_session: 'forged' }, { ...observe, admin_runtime_id: id }, { ...observe, session_id: id },
    { ...answer, approval_id: id }, { ...answer, decision: 'always' }, { ...answer, decision_id: 'old' },
    { ...answer, verified: true }, { ...answer, command: 'shell' }, { ...answer, worker_id: observe.worker_id }]) {
    assert.throws(() => parseAdminManagedCodexApprovalRequest(value), { code: 'INVALID_PARAMS' })
  }
})
