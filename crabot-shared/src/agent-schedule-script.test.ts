import assert from 'node:assert/strict'
import test from 'node:test'
import { isAgentScheduleScriptDomain, isAgentScheduleScriptOutcome, parseAgentScheduleScriptRequest } from './agent-schedule-script.js'
import { isSensitiveRpcCall } from './module-base.js'

const id = '10268387-cdbd-4b2e-9b8f-4c6d0c817ec8'
const prepare = { operation: 'prepare', preparation_id: id, source_sha256: 'f'.repeat(64),
  stdin_bytes: 65536, timeout_seconds: 600 }

test('managed schedule operations are sensitive and accept the bounded prepare', () => {
  assert.deepEqual(parseAgentScheduleScriptRequest(prepare), prepare)
  assert.equal(isSensitiveRpcCall('agent_schedule_script', prepare), true)
  assert.equal(isSensitiveRpcCall('agent_schedule_script', { operation: 'run', source: 'fixture input' }), true)
})

test('rejects out-of-range or unowned launch materials', () => {
  for (const value of [{ ...prepare, cwd: '/other' }, { ...prepare, stdin_bytes: 65537 }, { ...prepare, stdin_bytes: 0 },
    { ...prepare, source_sha256: 'f'.repeat(63) }, { ...prepare, timeout_seconds: 601 },
    { operation: 'run', handle_id: id, source: '中'.repeat(21846) },
    { operation: 'reconcile', domain: { domain_id: id, execution_id: 'mcp-' + id } }]) {
    assert.throws(() => parseAgentScheduleScriptRequest(value), /Invalid managed schedule script request/)
  }
})

test('validates the original schedule domain without exposing another profile', () => {
  const domain = { domain_id: id, execution_id: 'schedule-script-' + id }
  assert.equal(isAgentScheduleScriptDomain(domain), true)
  assert.deepEqual(parseAgentScheduleScriptRequest({ operation: 'reconcile', domain }), { operation: 'reconcile', domain })
  assert.equal(isAgentScheduleScriptDomain({ ...domain, domain_id: '/tmp/fake' }), false)
})

test('requires a bounded output and a known exit code for an exit result', () => {
  const outcome = { kind: 'exit', exit_code: 0, cleanup: 'complete', stdout_bytes: 3, stderr_bytes: 0,
    stdout_has_non_whitespace: true, output_tail: 'abc' }
  assert.equal(isAgentScheduleScriptOutcome(outcome), true)
  assert.equal(isAgentScheduleScriptOutcome({ ...outcome, output_tail: '中'.repeat(20000) }), false)
  assert.equal(isAgentScheduleScriptOutcome({ ...outcome, exit_code: null }), false)
})
