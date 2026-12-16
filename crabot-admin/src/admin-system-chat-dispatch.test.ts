import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatManager } from './chat-manager.js'
import { MediaStore } from './media-store.js'
import { SystemExecutionTurn } from './system-execution-turn.js'
import type { SystemExecutionTurnParams } from 'crabot-shared/dist/system-execution-turn.js'
import type { RpcClient } from 'crabot-shared'

let dir: string, chat: ChatManager, ownerEpoch: number, available: boolean
let turns: SystemExecutionTurn
const turnCalls: SystemExecutionTurnParams[] = []
const rpc = { callSensitive: vi.fn() }
const seen = new Set<string>()
const login = 'qa-only'
const send = (id: string) => chat.handleInboundMessage({ request_id: id, text: 'private-' + id, files: [] }, login)
async function open() {
  chat = new ChatManager(dir, rpc as unknown as RpcClient, async () => 45, 'qa',
    async t => t === login ? { sub: 'admin', e: ownerEpoch, exp: 2e9 } : null, new MediaStore(dir), async () => {}, true,
    async grant => grant.epoch === ownerEpoch)
  await chat.loadData()
  await chat.reconcileInboundDispatches()
  turns = new SystemExecutionTurn(async params => {
    turnCalls.push(params)
    return params.action === 'finish' ? { state: 'finished', turn_id: params.turn_id }
      : available ? { state: 'ready', turn_id: params.turn_id, valid_for_ms: 2000 }
      : { state: 'waiting', turn_id: params.turn_id, retry_after_ms: 250 }
  }, () => chat.wakeSystemText())
  chat.startSystemTextDispatch(turns)
}
beforeEach(async () => {
  vi.stubEnv('CRABOT_INSTANCE_ID', 'synthetic-owner')
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'cq-chat-turn-'))
  seen.clear(); turnCalls.length = 0; ownerEpoch = 1; available = false
  rpc.callSensitive.mockReset().mockImplementation(async (_port, method, params) => {
    if (method === 'get_system_admin_chat_intake') return { state: seen.has(params.request_id) ? 'received' : 'unconfirmed' }
    if (method === 'process_message') {
      expect(typeof params.admin_chat_assertion).toBe('string')
      expect(params.source_type).toBe('admin_chat')
      expect(params.message.content.text).toBe('private-' + params.callback_info.request_id)
      seen.add(params.callback_info.request_id)
      return { decision_types: [] }
    }
    throw Error('unknown method')
  })
  await open()
})
afterEach(async () => { await chat.stopSystemTextDispatch(); await turns.stop(); chat.close(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) })

it('cancels only the waiting original, rotates its opportunity, sends the next original once and retains owner delivery evidence', async () => {
  await send('first'); await send('second')
  await vi.waitFor(() => expect(turnCalls.some(c => c.action === 'request')).toBe(true))
  expect(seen.size).toBe(0)
  expect(await chat.getSystemTextIntake('first', 'cancel_wait', login)).toEqual({ request_id: 'first', state: 'cancelled' })
  available = true
  await vi.waitFor(() => expect(seen.has('second')).toBe(true), { timeout: 2500 })
  expect(seen.has('first')).toBe(false)
  expect((await chat.getSystemTextIntake('second'))?.state).toBe('received')
  await vi.waitFor(() => expect(new Set(turnCalls.filter(c => c.action === 'finish').map(c => c.turn_id)).size).toBe(2))
  expect(turnCalls.every(c => Object.keys(c).sort().join(',') === 'action,turn_id')).toBe(true)
  const count = rpc.callSensitive.mock.calls.filter(c => c[1] === 'process_message').length
  expect(count).toBe(1)
})

it('keeps an unknown attempted original across stop and restart, and only reads the late Agent receipt', async () => {
  available = true
  let business = 0
  rpc.callSensitive.mockImplementation(async (_port, method) => {
    if (method === 'get_system_admin_chat_intake') return { state: seen.size ? 'received' : 'unconfirmed' }
    business++
    throw new Error('response lost')
  })
  await send('lost')
  await vi.waitFor(() => expect(business).toBe(1))
  expect((await chat.getSystemTextIntake('lost'))?.state).toBe('needs_review')
  await chat.stopSystemTextDispatch(); await turns.stop(); chat.close()
  await open()
  expect((await chat.getSystemTextIntake('lost','cancel_wait',login))?.state).toBe('needs_review')
  seen.add('exact original')
  expect((await chat.getSystemTextIntake('lost'))?.state).toBe('received')
  expect(business).toBe(1)
})

it('cancels during the original Agent lookup without requesting any execution opportunity', async () => {
  let complete!: () => void
  const pending = new Promise<void>(resolve => { complete = resolve })
  const queried = vi.fn()
  rpc.callSensitive.mockImplementation(async (_port, method) => {
    if (method === 'get_system_admin_chat_intake') { queried(); await pending; return {state:'unconfirmed'} }
    throw new Error('unexpected business')
  })
  await send('before-turn')
  await vi.waitFor(() => expect(queried).toHaveBeenCalledOnce())
  expect((await chat.getSystemTextIntake('before-turn','cancel_wait',login))?.state).toBe('cancelled')
  complete()
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(turnCalls).toEqual([])
  expect(rpc.callSensitive.mock.calls.some(([,method]) => method === 'process_message')).toBe(false)
})

it('withdraws this waiting opportunity when a fresh history read proves its login expired', async () => {
  await send('old-epoch')
  await vi.waitFor(() => expect(turnCalls.some(c => c.action === 'request')).toBe(true))
  ownerEpoch++
  expect((await chat.visibleSystemHistory(10))[0].intake?.state).toBe('authorization_required')
  await vi.waitFor(() => expect(turnCalls.some(c => c.action === 'finish')).toBe(true), {timeout:800})
  expect(seen.size).toBe(0)
})

it('returns the revoked wait to let the new login send without reading history', async () => {
  await send('prior-login')
  await vi.waitFor(() => expect(turnCalls.some(c => c.action === 'request')).toBe(true))
  const oldTurn = turnCalls[0].turn_id
  ownerEpoch++
  await send('current-login')
  const finished = () => turnCalls.filter(c => c.action === 'finish').map(c => c.turn_id)
  await vi.waitFor(() => expect(finished()).toEqual([oldTurn]))
  available = true
  await vi.waitFor(() => expect([...seen]).toEqual(['current-login']), { timeout: 2500 })
  await vi.waitFor(() => expect(new Set(finished()).size).toBe(2))
  expect((await chat.getSystemTextIntake('prior-login'))?.state).toBe('authorization_required')
  expect((await chat.getSystemTextIntake('current-login'))?.state).toBe('received')
  expect(rpc.callSensitive.mock.calls.filter(([, method]) => method === 'process_message')).toHaveLength(1)
})

it('releases a grant on loss of the pre-send lookup and rechecks the unsent original on Agent recovery', async () => {
  available = true
  rpc.callSensitive.mockResolvedValueOnce({ state: 'unconfirmed' }).mockRejectedValueOnce(new Error('Agent disconnected'))
  await send('pre-send')
  const finished = () => turnCalls.filter(c => c.action === 'finish').map(c => c.turn_id)
  await vi.waitFor(() => expect(finished()).toHaveLength(1))
  expect(seen.size).toBe(0)
  expect((await chat.getSystemTextIntake('pre-send'))?.state).toBe('waiting')
  chat.wakeSystemText()
  await vi.waitFor(() => expect(new Set(finished()).size).toBe(2))
  expect([...seen]).toEqual(['pre-send'])
  expect(rpc.callSensitive.mock.calls.filter(([, method]) => method === 'process_message')).toHaveLength(1)
})

it('distinguishes an explicit denial on the original guarded handoff from an unknown response', async () => {
  available=true
  rpc.callSensitive.mockImplementation(async (_port, method) => {
    if (method === 'get_system_admin_chat_intake') return {state:'unconfirmed'}
    throw Object.assign(new Error('original gate'),{code:'EXECUTION_PROTECTION_UNAVAILABLE'})
  })
  await send('guarded')
  await vi.waitFor(async () => expect((await chat.getSystemTextIntake('guarded'))?.state).toBe('execution_protection_blocked'))
  await chat.stopSystemTextDispatch(); await turns.stop(); chat.close(); await open()
  expect((await chat.getSystemTextIntake('guarded'))?.state).toBe('execution_protection_blocked')
  expect(rpc.callSensitive.mock.calls.filter(([,method])=> method === 'process_message')).toHaveLength(1)
})

it('reflects a later original Agent protection refusal before final delivery', async () => {
  available=true
  await send('early')
  await vi.waitFor(async () => expect((await chat.getSystemTextIntake('early'))?.state).toBe('received'))
  rpc.callSensitive.mockResolvedValue({state:'execution_protection_blocked'})
  expect((await chat.getSystemTextIntake('early'))?.state).toBe('execution_protection_blocked')
})

it('refreshes the delivered original on history only after its own delivery settled', async () => {
  available = true
  await send('delivered')
  await send('other')
  await vi.waitFor(async () => {
    expect((await chat.getSystemTextIntake('delivered'))?.state).toBe('received')
    expect((await chat.getSystemTextIntake('other'))?.state).toBe('received')
  })
  const sends = () => rpc.callSensitive.mock.calls.filter(([, method]) => method === 'process_message').length
  const readOutcomes: string[] = []
  let confirmed = false
  rpc.callSensitive.mockImplementation(async (_port, method, params) => {
    if (method !== 'get_system_admin_chat_intake') throw new Error('unexpected dispatch')
    readOutcomes.push(params.request_id)
    return { state: confirmed ? 'delivered' : 'received' }
  })
  const state = async (id: string) => (await chat.visibleSystemHistory(10)).find(m => m.request_id === id)?.intake?.state
  await chat.handleSendMessage({ session_id: 'admin-chat', delivery_id: 'proactive', content: { type: 'text', text: 'notice' } })
  expect(await state('delivered')).toBe('received')
  expect(readOutcomes).toEqual([])
  await chat.handleSendMessage({ session_id: 'admin-chat', delivery_id: 'original', request_ids: ['delivered'],
    content: { type: 'text', text: 'answer' } })
  // A committed assistant row is a reason to ask, not proof of the original Agent outcome.
  expect(await state('delivered')).toBe('received')
  confirmed = true
  expect(await state('delivered')).toBe('delivered')
  expect(await state('other')).toBe('received')
  expect(readOutcomes).toEqual(['delivered', 'delivered'])
  await chat.stopSystemTextDispatch(); await turns.stop(); chat.close(); await open()
  expect(await state('delivered')).toBe('delivered')
  expect(readOutcomes).toHaveLength(2)
  expect(sends()).toBe(2)
})

it('appends to the original running episode through its signed handoff while the machine is busy', async () => {
  const target = {runtime_id:'original-agent',episode_id:'ordinary-episode'}
  let submitted = false
  rpc.callSensitive.mockImplementation(async (_port, method, params) => {
    if (method === 'get_system_admin_chat_intake') {
      if (submitted) {
        expect(params.append_to).toEqual(target)
        return {state:'received'}
      }
      return {state:'unconfirmed',active_turn:target}
    }
    expect(method).toBe('process_message')
    expect(params.append_to).toEqual(target)
    expect(params.message.content.text).toBe('private-follow')
    expect(JSON.parse(Buffer.from(params.admin_chat_assertion.split('.')[1], 'base64url').toString()).append_to).toEqual(target)
    submitted = true
    return {decision_types:[],append_result:'appended'}
  })
  await send('follow')
  await vi.waitFor(() => expect(submitted).toBe(true))
  expect((await chat.getSystemTextIntake('follow','cancel_wait',login))?.state).toBe('received')
  expect(turnCalls).toEqual([])
  expect(rpc.callSensitive.mock.calls.filter(([,m])=>m==='process_message')).toHaveLength(1)
})

it.each(['refused','lost'])('requires an exact original refusal before returning a bound attempt to the normal queue: %s', async outcome => {
  const target = {runtime_id:'old-agent',episode_id:'old-episode'}
  const next = {runtime_id:'other-generation',episode_id:'new-unrelated-episode'}
  const issued: Array<unknown> = []
  let traced = false
  rpc.callSensitive.mockImplementation(async (_port, method, params) => {
    if (method === 'get_system_admin_chat_intake') {
      if (traced) return {state:'received'}
      return params.append_to ? {state:'unconfirmed'} : {state:'unconfirmed', active_turn:issued.length ? next : target}
    }
    issued.push(params.append_to)
    if (params.append_to) {
      if (outcome === 'lost') throw new Error('original reply unavailable')
      return {decision_types:[],append_result:'not_received'}
    }
    traced = true
    return {decision_types:[]}
  })
  await send('follow')
  await vi.waitFor(() => expect(issued).toEqual([target]))
  const expected = outcome === 'lost' ? 'needs_review' : 'waiting'
  await vi.waitFor(async () => expect((await chat.getSystemTextIntake('follow'))?.state).toBe(expected))
  await chat.stopSystemTextDispatch(); await turns.stop(); chat.close(); available = true; await open()
  if (outcome === 'lost') {
    expect((await chat.getSystemTextIntake('follow','cancel_wait',login))?.state).toBe('needs_review')
    expect(issued).toEqual([target])
    expect(turnCalls).toEqual([])
  } else {
    await vi.waitFor(() => expect(issued).toEqual([target,undefined]), {timeout:2500})
    expect((await chat.getSystemTextIntake('follow'))?.state).toBe('received')
    expect(turnCalls.some(p => p.action === 'request')).toBe(true)
  }
})
