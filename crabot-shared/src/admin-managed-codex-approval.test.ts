import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAdminManagedCodexApprovalRequest, parseAdminManagedCodexApprovalResult,
  parseVerifyManagedCodexWorkerParams } from './admin-managed-codex-approval.js'
import { isSensitiveRpcCall } from './module-base.js'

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

test('all approval and verification methods are sensitive and original task parameters remain closed', () => {
  for (const method of ['admin_managed_codex_approval', 'verify_managed_codex_human', 'verify_managed_codex_worker']) {
    assert.equal(isSensitiveRpcCall(method, {}), true)
  }
  const original = { worker_id: observe.worker_id, incarnation_id: id }
  assert.deepEqual(parseVerifyManagedCodexWorkerParams(original), original)
  for (const value of [{ ...original, verified: true }, { ...original, command: 'caller command' }, { ...original, worker_id: id }]) {
    assert.throws(() => parseVerifyManagedCodexWorkerParams(value), { code: 'INVALID_PARAMS' })
  }
})

test('human results match the requested original task and expose only bounded text or acceptance', () => {
  const request = parseAdminManagedCodexApprovalRequest(observe)
  const approval = { decision_id: id, worker_id: observe.worker_id, incarnation_id: id, command: 'printf 原动作', expires_at: 2_000_000_000_000 }
  assert.deepEqual(parseAdminManagedCodexApprovalResult({ approval }, request), { approval })
  assert.deepEqual(parseAdminManagedCodexApprovalResult({ approval: null }, request), { approval: null })
  assert.deepEqual(parseAdminManagedCodexApprovalResult({ accepted: true }, parseAdminManagedCodexApprovalRequest(answer)), { accepted: true })
  for (const value of [{ approval: { ...approval, worker_id: 'other' } }, { approval: { ...approval, command: 'bad\ncommand' } },
    { approval: { ...approval, command: 'x'.repeat(2001) } }, { approval: { ...approval, token: 'hidden' } }, { accepted: true }]) {
    assert.throws(() => parseAdminManagedCodexApprovalResult(value, request), { code: 'OUTCOME_UNKNOWN' })
  }
  assert.throws(() => parseAdminManagedCodexApprovalResult({ accepted: true, replay: true }, parseAdminManagedCodexApprovalRequest(answer)),
    { code: 'OUTCOME_UNKNOWN' })
})
