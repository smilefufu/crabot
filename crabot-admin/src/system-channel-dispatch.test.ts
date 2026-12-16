import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SystemChannelOriginal, SystemChannelHandoffParams, SystemChannelHandoffResult } from 'crabot-shared/dist/system-channel-intake.js'
import { SystemChannelIntake, type SystemChannelDecision } from './system-channel-intake.js'
import { SystemExecutionTurn, type SystemExecutionTurnHandle } from './system-execution-turn.js'
import { SystemChannelDispatch } from './system-channel-dispatch.js'

const account = { platform_account_id: 'test-bot' }
const origin = { channel_id: 'my-channel', implementation_id: 'channel-telegram', runtime_id: 'original-run' }
const limits = { records: 16, bytes: 64_000, lifetimeMs: 60_000 }
const hooks = {
  requireCurrent(o: typeof origin) { if (o.runtime_id !== origin.runtime_id) throw Error('old origin') },
  async classify(_o: typeof origin, original: SystemChannelOriginal): Promise<SystemChannelDecision> {
    const m = original.message
    return {
      state: 'authorized', authorized: {
        message: { ...m, sender: { ...m.sender, friend_id: 'friend' } }, friend: {
          id: 'friend', display_name: 'Friend', permission: 'normal', created_at: m.platform_timestamp, updated_at: m.platform_timestamp,
          channel_identities: [{ channel_id: origin.channel_id, platform_user_id: m.sender.platform_user_id, platform_display_name: 'Friend' }]
        }
      }
    }
  },
  async handleControl() { throw Error('unexpected control') }
}

function original(id: string, session: string, mention = false): SystemChannelOriginal {
  return {
    kind: 'original', platform_session_id: session, message: {
      platform_message_id: id, session: { channel_id: origin.channel_id, session_id: session, type: 'group' },
      sender: { platform_user_id: 'speaker', platform_display_name: 'Friend' },
      content: { type: 'text', text: 'original ' + id }, features: { is_mention_crab: mention }, platform_timestamp: new Date().toISOString()
    }
  }
}

class Turns {
  available = true
  slots: { grant(): void; release: ReturnType<typeof vi.fn> }[] = []
  tryStart(): SystemExecutionTurnHandle | undefined {
    if (!this.available) return
    this.available = false
    const pending = Promise.withResolvers<boolean>()
    let current = false
    const grant = () => {
      current = true
      pending.resolve(true)
    }
    const release = vi.fn(async () => {
      current = false
      this.available = true
      pending.resolve(false)
    })
    this.slots.push({ grant, release })
    return { ready: pending.promise, isCurrent: () => current, finish: release }
  }
}
const until = (condition: () => void) => vi.waitFor(condition, { timeout: 1000, interval: 5 })

describe.skipIf(!process.getuid)('channel dispatch at the fixed Admin with an independent execution opportunity', () => {
  let dir: string, store: SystemChannelIntake, turns: Turns, dispatch: SystemChannelDispatch
  const send = vi.fn(async (p: SystemChannelHandoffParams): Promise<SystemChannelHandoffResult> =>
    ({ state: p.action === 'read' ? 'unconfirmed' : p.action === 'active' ? 'not_accepting' : 'enqueued' }))
  const report = vi.fn()
  const actions = (kind: string) => send.mock.calls.flatMap(([p]) => p.action === kind ? [p.ref.platform_message_id] : [])
  const add = (id: string, session: string, mention = false) => store.accept({ origin, intake: { action: 'submit', account, original: original(id, session, mention) } })
  const open = () => store.accept({ origin, intake: { action: 'open', account } })
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cq-channel-dispatch-'))
    store = new SystemChannelIntake(dir, limits, hooks)
    turns = new Turns()
    send.mockReset()
    send.mockImplementation(async p => ({ state: p.action === 'read' ? 'unconfirmed' : p.action === 'active' ? 'not_accepting' : 'enqueued' }))
    report.mockClear()
    dispatch = new SystemChannelDispatch(store, turns, send, report)
    await open()
  })
  afterEach(async () => {
    await dispatch.stop()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('receives before any grant, keeps originals in group order, and admits the later mention after the first in-memory acknowledgement', async () => {
    await add('first', 'group')
    await add('mention', 'group', true)
    dispatch.wake()
    await until(() => expect(turns.slots).toHaveLength(1))
    expect(actions('submit')).toEqual([])
    turns.slots[0].grant()
    await until(() => expect(turns.slots).toHaveLength(2))
    expect(actions('submit')).toEqual(['first'])
    expect(turns.slots[0].release).toHaveBeenCalledTimes(1)
    turns.slots[1].grant()
    await until(() => expect(store.pendingWork().map(r => r.phase)).toEqual(['enqueued', 'enqueued']))
    expect(actions('submit')).toEqual(['first', 'mention'])
    const writes = send.mock.calls.map(([p]) => p).filter(p => p.action === 'submit')
    expect(writes.map(p => p.authorized.message.features.is_mention_crab)).toEqual([false, true])
  })

  it('appends to the exact active turn in an independent session while the earlier new work is still waiting', async () => {
    send.mockImplementation(async p => {
      if (p.action === 'active' && p.ref.session_id === 'live') return { state: 'active', turn_id: 'original-turn' }
      return { state: p.action === 'read' ? 'unconfirmed' : p.action === 'active' ? 'not_accepting' : 'enqueued' }
    })
    await add('waiting', 'quiet')
    dispatch.wake()
    await until(() => expect(turns.slots).toHaveLength(1))
    await add('more', 'live')
    dispatch.wake()
    await until(() => expect(actions('append')).toEqual(['more']))
    const append = send.mock.calls.find(([p]) => p.action === 'append')![0]
    expect(append).toMatchObject({ action: 'append', turn_id: 'original-turn', ref: { session_id: 'live' } })
    expect(actions('submit')).toEqual([])
    expect(turns.slots).toHaveLength(1)
    turns.slots[0].grant()
    await until(() => expect(actions('submit')).toEqual(['waiting']))
  })

  it('only resubmits as a new question after the exact append was explicitly refused', async () => {
    let live = true
    send.mockImplementation(async p => {
      if (p.action === 'active' && live) return { state: 'active', turn_id: 'just-finished' }
      if (p.action === 'append') {
        live = false
        return { state: 'not_accepting' }
      }
      return { state: p.action === 'read' ? 'unconfirmed' : p.action === 'active' ? 'not_accepting' : 'enqueued' }
    })
    await add('one', 'live')
    dispatch.wake()
    await until(() => expect(turns.slots).toHaveLength(1))
    expect(actions('append')).toEqual(['one'])
    expect(actions('submit')).toEqual([])
    turns.slots[0].grant()
    await until(() => expect(actions('submit')).toEqual(['one']))
  })

  it('holds an uncertain original across reopen, consults only the receipt and allows an independent session after the lost reply', async () => {
    let durable = false
    send.mockImplementation(async p => {
      if (p.action === 'read') return { state: durable ? 'recorded' : 'unconfirmed' }
      if (p.action === 'active') return { state: 'not_accepting' }
      if (p.ref.platform_message_id === 'lost') throw Error('lost original reply')
      return { state: 'recorded' }
    })
    await add('lost', 'a')
    dispatch.wake()
    await until(() => expect(turns.slots).toHaveLength(1))
    turns.slots[0].grant()
    await until(() => expect(turns.slots[0].release).toHaveBeenCalled())
    expect(actions('submit')).toEqual(['lost'])
    await dispatch.stop()
    store.close()
    store = new SystemChannelIntake(dir, limits, hooks)
    await open()
    dispatch = new SystemChannelDispatch(store, turns, send, report)
    await add('same-session', 'a')
    await add('other-session', 'b')
    dispatch.wake()
    await until(() => expect(turns.slots).toHaveLength(2))
    turns.slots[1].grant()
    await until(() => expect(actions('submit')).toEqual(['lost', 'other-session']))
    expect(actions('read')).toContain('lost')
    durable = true
    dispatch.wake()
    await until(() => expect(turns.slots).toHaveLength(3))
    turns.slots[2].grant()
    await until(() => expect(actions('submit')).toEqual(['lost', 'other-session', 'same-session']))
  })

  it('uses the original shared turn controller, passes only a random ID to Root and releases on enqueue', async () => {
    await dispatch.stop()
    const request = vi.fn(async (p: { action: string; turn_id: string }) =>
      p.action === 'request' ? { state: 'ready', turn_id: p.turn_id, valid_for_ms: 4_500 } : { state: 'finished', turn_id: p.turn_id })
    const shared = new SystemExecutionTurn(request, () => dispatch.wake())
    const competing = shared.tryStart()!
    dispatch = new SystemChannelDispatch(store, shared, send, report)
    await add('private-chat-message', 'private-room')
    dispatch.wake()
    await until(() => expect(actions('active')).toEqual(['private-chat-message']))
    expect(actions('submit')).toEqual([])
    expect(await competing.ready).toBe(true)
    await competing.finish()
    await until(() => expect(store.pendingWork()[0].phase).toBe('enqueued'))
    await until(() => expect(request.mock.calls.map(([p]) => p.action)).toEqual(['request', 'finish', 'request', 'finish']))
    expect(request.mock.calls[0][0].turn_id).not.toBe(request.mock.calls[2][0].turn_id)
    for (const [p] of request.mock.calls) {
      expect(Object.keys(p).sort()).toEqual(['action', 'turn_id'])
      expect(p.turn_id).toMatch(/^[0-9a-f-]{36}$/)
    }
    await shared.stop()
  })

  it('an attachment or authority that ceased to qualify before send does not strand the next original in the same session', async () => {
    const prior = hooks.classify
    try {
      await add('retired', 'a')
      await add('current', 'a')
      hooks.classify = async (o, m) => m.message.platform_message_id === 'retired' ? { state: 'ignored' } : prior(o, m)
      dispatch.wake()
      await until(() => expect(turns.slots).toHaveLength(1))
      turns.slots[0].grant()
      await until(() => expect(turns.slots).toHaveLength(2))
      turns.slots[1].grant()
      await until(() => expect(actions('submit')).toEqual(['current']))
    } finally { hooks.classify = prior }
  })

  it('releases a waiting opportunity on revoke or stop and cannot spend a late grant through a replacement account', async () => {
    send.mockImplementation(async p => ({ state: p.action === 'active' ? 'not_accepting' : 'unconfirmed' }))
    await add('waiting', 'a')
    dispatch.wake()
    await until(() => expect(turns.slots).toHaveLength(1))
    store.revoke(origin)
    dispatch.wake()
    await until(() => expect(turns.slots[0].release).toHaveBeenCalledTimes(1))
    expect(actions('submit')).toEqual([])
    turns.slots[0].grant()
    await open()
    dispatch.wake()
    await until(() => expect(turns.slots).toHaveLength(2))
    await dispatch.stop()
    turns.slots[1].grant()
    dispatch.wake()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(actions('submit')).toEqual([])
  })
})
