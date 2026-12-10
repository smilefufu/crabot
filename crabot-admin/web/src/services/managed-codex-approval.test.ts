import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HttpClient } from 'crabot-client'
import { codexApprovalErrorCode, managedCodexApprovalService as service } from './managed-codex-approval'

const transport = vi.fn(), diagnose = vi.fn()
let client: HttpClient
vi.mock('./api', () => ({ getWebClient: () => client }))
const worker = 'w-22222222-2222-4222-8222-222222222222', incarnation = '11111111-1111-4111-8111-111111111111'
const decision = '33333333-3333-4333-8333-333333333333'
const approval = { worker_id: worker, incarnation_id: incarnation, decision_id: decision, command: 'printf 报告', expires_at: 2_000_000_000_000 }
const response = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })
beforeEach(() => { client = new HttpClient({ endpoint: 'http://fixture.test/api', token: () => 'private-fixture-login', fetch: transport, diagnose }) })
afterEach(() => { vi.resetAllMocks() })

it('uses only the fixed POST body and keeps credentials/decision out of diagnostics and URLs', async () => {
  transport.mockResolvedValueOnce(response({ approval })).mockResolvedValueOnce(response({ accepted: true }))
  const controller = new AbortController()
  expect(await service.observe(worker, incarnation, controller.signal)).toEqual(approval)
  await service.answer(decision, 'accept', controller.signal)
  const calls = transport.mock.calls
  expect(calls.map(([url]) => url)).toEqual(['http://fixture.test/api/agent/managed-codex-approval', 'http://fixture.test/api/agent/managed-codex-approval'])
  expect(calls.map(([, init]) => JSON.parse(init.body))).toEqual([
    { operation: 'observe', worker_id: worker, incarnation_id: incarnation }, { operation: 'answer', decision_id: decision, decision: 'accept' },
  ])
  expect(new Headers(calls[1][1].headers).get('Authorization')).toBe('Bearer private-fixture-login')
  expect(JSON.stringify(diagnose.mock.calls)).not.toContain(decision)
  expect(JSON.stringify(diagnose.mock.calls)).not.toContain('private-fixture-login')
})

it('rejects wrong tasks, unexpected fields, invalid commands and forged acceptance', async () => {
  for (const value of [{ approval: { ...approval, worker_id: 'other' } }, { approval: { ...approval, command: 'bad\ncommand' } },
    { approval: { ...approval, command: '中'.repeat(1000) } }, { approval: { ...approval, token: 'forged' } }]) {
    transport.mockResolvedValueOnce(response(value))
    await expect(service.observe(worker, incarnation, new AbortController().signal)).rejects.toThrow()
  }
  transport.mockResolvedValueOnce(response({ accepted: true, replay: true }))
  await expect(service.answer(decision, 'accept', new AbortController().signal)).rejects.toThrow()
  expect(transport).toHaveBeenCalledTimes(5)
})

it('trusts a refusal only when its code agrees with the actual HTTP status', async () => {
  for (const [status, code, expected] of [[400, 'INVALID_PARAMS', 'INVALID_PARAMS'], [403, 'FORBIDDEN', 'FORBIDDEN'],
    [409, 'NOT_READY', 'NOT_READY'], [409, 'CAPACITY_WAIT', 'CAPACITY_WAIT'], [409, 'OUTCOME_UNKNOWN', 'OUTCOME_UNKNOWN'],
    [500, 'NOT_READY', undefined], [503, 'FORBIDDEN', undefined], [409, 'OTHER', undefined]] as const) {
    transport.mockResolvedValueOnce(new Response(JSON.stringify({ code }), { status }))
    const error = await service.answer(decision, 'accept', new AbortController().signal).catch(value => value)
    expect(codexApprovalErrorCode(error)).toBe(expected)
  }
  expect(transport).toHaveBeenCalledTimes(8)
})
