import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { parsePersonalExternalWorkerRequest, parsePersonalExternalWorkerResult, parsePersonalExternalSourceCheck, parsePersonalExternalSourceResult } from './personal-external-worker.js'
import { isSensitiveRpcCall } from './module-base.js'
import { EXECUTION_WORKLOAD_MAX_BODY_BYTES } from './execution-workload.js'

const session_id = randomUUID(), delivery_id = randomUUID(), query_id = randomUUID()
test('binds private source checks to one exact original challenge without accepting business data', () => {
  const challenge = { action: 'claim' as const, challenge_id: randomUUID(), request_sha256: 'ab'.repeat(32) }
  assert.equal(isSensitiveRpcCall('verify_user_external_worker_source', challenge), true)
  assert.deepEqual(parsePersonalExternalSourceCheck(challenge), challenge)
  assert.deepEqual(parsePersonalExternalSourceCheck({ ...challenge, action: 'check' }).action, 'check')
  for (const other of [{ ...challenge, action: 'authorize' }, { ...challenge, text: 'not metadata' },
    { ...challenge, challenge_id: 'x' }, { ...challenge, request_sha256: 'A'.repeat(64) }]) {
    assert.throws(() => parsePersonalExternalSourceCheck(other))
  }
  const yes = { verified: true, challenge_id: challenge.challenge_id }
  assert.deepEqual(parsePersonalExternalSourceResult(challenge, yes), yes)
  for (const other of [{ ...yes, challenge_id: randomUUID() }, { ...yes, verified: false }, { ...yes, text: 'unrelated' }]) {
    assert.throws(() => parsePersonalExternalSourceResult(challenge, other))
  }
})
const open = { operation: 'open' as const, worker_id: 'worker-A', incarnation_id: randomUUID(), impl: 'codex' as const, source: { kind:'spawn' as const } }
const submit = { operation:'input' as const, session_id, delivery_id, text:'original\nquestion\t中文' }
const initial = { kind:'delivery' as const, delivery_id, text:'original first question' }
const fork = { ...open, source:{ kind:'fork' as const, parent_incarnation_id:randomUUID(), query_id }, initial:{kind:'query' as const,query_id,text:'original side question'} }
const input = { control_state:'waiting_text' as const, disposition:'pending_in_ui' as const }
const opened = {session_id,session_ref:'original-thread'}
const invalid = (fn:()=>unknown) => assert.throws(fn, {code:'INVALID_PARAMS'})

test('closed personal worker operations and responses preserve original disposition and terminal fields', () => {
  assert.equal(isSensitiveRpcCall('agent_user_external_worker',{}),true)
  for (const request of [open, {...open,initial}, fork, {...open,source:{kind:'resume',parent_incarnation_id:randomUUID()}}, submit,
    ...['observe','interrupt','close'].map(operation=>({operation,session_id}))]) {
    assert.deepEqual(parsePersonalExternalWorkerRequest(request),request)
  }
  assert.deepEqual(parsePersonalExternalWorkerResult(open, opened),opened)
  for(const disposition of ['accepted','not_pasted','pending_in_ui']) for(const control_state of ['running','waiting_text','waiting_action','exited']) {
    const initial_input={disposition,control_state}
    assert.deepEqual(parsePersonalExternalWorkerResult(fork,{...opened,initial_input}),{...opened,initial_input})
    assert.deepEqual(parsePersonalExternalWorkerResult(submit,{input:initial_input}),{input:initial_input})
  }
  const captured_at = '2026-12-14T00:00:00.000Z'
  for(const state of ['running','idle','exited']) for(const terminal of [
    {kind:'live_terminal',text:'plain display',captured_at}, {kind:'final_terminal',text:'old output',captured_at},
    {kind:'headless_text',text:'output'}, {kind:'headless_text',text:'output',captured_at}, {kind:'unavailable',unavailable_reason:'original display is not retained'}]) {
    assert.deepEqual(parsePersonalExternalWorkerResult({operation:'observe',session_id},{state,terminal}),{state,terminal})
  }
  assert.deepEqual(parsePersonalExternalWorkerResult({operation:'interrupt',session_id},{acknowledged:true}),{acknowledged:true})
  assert.deepEqual(parsePersonalExternalWorkerResult({operation:'close',session_id},{stopped:true}),{stopped:true})
})

test('invalid sources, credential fields, controls, forged closings and mismatched first inputs fail closed', () => {
  const cases = [
    {...open, env:{}}, {...open, impl:'builtin'}, {...open, worker_id:'bad\u001b'}, {...open, incarnation_id:open.incarnation_id.toUpperCase()},
    {...open, source:{kind:'resume'}}, {...open, source:{kind:'fork',parent_incarnation_id:randomUUID()}},
    {...open, initial:fork.initial}, {...fork, initial}, {...fork, initial:{...fork.initial,query_id:randomUUID()}},
    {...submit, text:''}, {...submit, text:'a\rb'}, {...submit, text:'\u001b[2J'}, {...submit,text:'\ud800'},
    {...submit,control_key:'Enter'}, {operation:'close',session_id,stopped:true}, {operation:'observe',session_id:'old'},
  ]
  for(const v of cases) invalid(()=>parsePersonalExternalWorkerRequest(v))
  invalid(()=>parsePersonalExternalWorkerResult(open,{...opened,initial_input:input}))
  invalid(()=>parsePersonalExternalWorkerResult(fork,opened))
  invalid(()=>parsePersonalExternalWorkerResult(submit,{input:{...input,report:{}}}))
  invalid(()=>parsePersonalExternalWorkerResult({operation:'observe',session_id},{state:'running',terminal:{kind:'live_terminal',text:'no timestamp'}}))
  invalid(()=>parsePersonalExternalWorkerResult({operation:'close',session_id},{acknowledged:true}))
  invalid(()=>parsePersonalExternalWorkerResult({operation:'interrupt',session_id},{stopped:true}))
})

test('the byte limit applies to the entire UTF-8 request and response', () => {
  const base = Buffer.byteLength(JSON.stringify({...submit, text:''}))
  const exact = {...submit,text:'x'.repeat(EXECUTION_WORKLOAD_MAX_BODY_BYTES-base)}
  assert.deepEqual(parsePersonalExternalWorkerRequest(exact),exact)
  invalid(()=>parsePersonalExternalWorkerRequest({...exact,text:exact.text+'x'}))
  invalid(()=>parsePersonalExternalWorkerRequest({...submit,text:'中'.repeat(12000)}))
  invalid(()=>parsePersonalExternalWorkerResult({operation:'observe',session_id},{state:'idle',terminal:{kind:'headless_text',text:'中'.repeat(12000)}}))
})
