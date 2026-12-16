import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SocketModeClient } from '@slack/socket-mode'
import { isSystemChannelIntakeParams, systemChannelOriginalSha256, type SystemChannelOriginal } from 'crabot-shared/dist/system-channel-intake.js'
import { SlackChannel } from '../src/slack-channel.js'
import { SlackClient } from '../src/slack-client.js'

const binding = { platform_account_id: 'UQABOT', platform_service_id: 'AQA', platform_tenant_id: 'TQA', platform_bot_id: 'BQA' }
const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
async function fixture() {
  const dir = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'cq-slack-'))
  dirs.push(dir)
  const adapter = new SlackClient('xoxb-synthetic', 'xapp-synthetic')
  const socket = (adapter as any).socket
  expect(socket).toBeInstanceOf(SocketModeClient)
  socket.start = vi.fn(async () => { })
  socket.disconnect = vi.fn(async () => { })
  const acks: string[] = []
  socket.websocket = {
    isActive: () => true, send: (data: string, done: () => void) => {
      acks.push(JSON.parse(data).envelope_id)
      done()
    }
  }
  vi.spyOn(adapter, 'call').mockImplementation(async (method, args) => {
    if (method === 'auth.test') return { team_id: 'TQA', user_id: 'UQABOT', bot_id: 'BQA', response_metadata: { scopes: ['reactions:write', 'files:read', 'files:write'] } }
    if (method === 'bots.info') return { bot: { app_id: 'AQA' } }
    if (method === 'conversations.info') return { channel: { id: args!.channel as string, is_im: true, is_member: true } }
    if (method === 'users.info') return { user: { id: args!.user as string, name: 'fixture sender' } }
    throw Error('unexpected fixture method')
  })
  const open = vi.fn(async () => { })
  const submit = vi.fn(async (original: SystemChannelOriginal) => {
    if (!isSystemChannelIntakeParams({ action: 'submit', account: binding, original })) throw Error('invalid original')
    return { state: 'accepted' as const, receipt_id: 'same', original_sha256: systemChannelOriginalSha256(binding, original) }
  })
  const controller = new AbortController()
  const channel = new SlackChannel({
    module_id: 'channel-qa', port: 0, data_dir: dir,
    env: { SLACK_BOT_TOKEN: 'xoxb-synthetic', SLACK_APP_TOKEN: 'xapp-synthetic' }
  }, adapter, { signal: controller.signal, open, submit })
  const published: string[] = []
    ;
  (channel as any).rpcClient.publishEvent = async (event: { type: string }) => {
    published.push(event.type)
    return 1
  }
  const service = channel.channelService()
  let task: Promise<void>
  async function start() {
    await service.start()
    socket.emit('connected')
    const [listener] = socket.listeners('slack_event')
    socket.removeListener('slack_event', listener)
    socket.on('slack_event', (message: unknown) => { task = listener(message) })
  }
  const ms = Date.now(), ts = Math.floor(ms / 1000) + '.' + String(ms % 1000).padStart(3, '0') + '001'
  const event = { type: 'message', channel: 'DQA', channel_type: 'im', ts, user: 'UQA', text: 'original' }
  async function frame(id: string, item: Record<string, unknown> = event, team = 'TQA', type = 'events_api') {
    await socket.onWebSocketMessage(JSON.stringify({
      type, envelope_id: id,
      payload: { event: item, team_id: team, api_app_id: 'AQA', event_id: 'transport-' + id }
    }), false)
    expect(task).toBeInstanceOf(Promise)
    return { done: task }
  }
  return { socket, event, start, stop: service.stop, frame, open, submit, acks, published, controller }
}
describe('managed Slack Socket Mode original receipt', () => {
  it('opens the original authorized workspace, application and Bot before consuming frames', async () => {
    const f = await fixture()
    f.open.mockRejectedValueOnce(Error('not registered'))
    try {
      await expect(f.start()).rejects.toThrow('not registered')
      expect(f.open).toHaveBeenCalledWith(binding)
      expect(f.socket.start).not.toHaveBeenCalled()
    } finally { await f.stop() }
  })
  it('uses the original SDK envelope ACK only after a durable disposition and rechecks redelivery even after an earlier ACK', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    f.submit.mockImplementationOnce(async original => {
      entered.resolve()
      await release.promise
      return { state: 'accepted', receipt_id: 'same', original_sha256: systemChannelOriginalSha256(binding, original) }
    })
    try {
      await f.start()
      const { done } = await f.frame('one')
      await Promise.race([entered.promise, done])
      expect(f.acks).toEqual([])
      expect(f.submit.mock.calls[0][0]).toMatchObject({
        kind: 'original', platform_session_id: 'DQA', platform_tenant_id: 'TQA',
        message: { platform_message_id: f.event.ts, sender: { platform_user_id: 'UQA' }, content: { type: 'text', text: 'original' } }
      })
      release.resolve()
      await done
      await (await f.frame('two')).done
      expect(f.acks).toEqual(['one', 'two'])
      expect(f.submit).toHaveBeenCalledTimes(2)
      expect(f.submit.mock.calls[0][0]).toEqual(f.submit.mock.calls[1][0])
      expect(f.published).not.toContain('channel.message_received')
    } finally {
      release.resolve()
      await f.stop()
    }
  })
  it('leaves a missing receipt and a different workspace unacknowledged, preserving the normal non-business ACK', async () => {
    const f = await fixture()
    try {
      await f.start()
      f.submit.mockRejectedValueOnce(Error('lost private result'))
      await (await f.frame('lost')).done
      await (await f.frame('wrong', f.event, 'OTHER')).done
      expect(f.acks).toEqual([])
      expect(f.submit).toHaveBeenCalledTimes(1)
      await (await f.frame('retry')).done
      await (await f.frame('non-business', f.event, 'TQA', 'interactive')).done
      expect(f.acks).toEqual(['retry', 'non-business'])
    } finally { await f.stop() }
  })
  it('never ACKs an old envelope on a newly connected socket, then accepts a new delivery of the same original', async () => {
    const f = await fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    f.submit.mockImplementationOnce(async original => {
      entered.resolve()
      await release.promise
      return { state: 'accepted', receipt_id: 'same', original_sha256: systemChannelOriginalSha256(binding, original) }
    })
    try {
      await f.start()
      const { done } = await f.frame('previous-connection')
      await entered.promise
      f.socket.emit('reconnecting')
      f.socket.emit('connected')
      release.resolve()
      await done
      expect(f.acks).toEqual([])
      await (await f.frame('current-connection')).done
      expect(f.acks).toEqual(['current-connection'])
      expect(f.submit).toHaveBeenCalledTimes(2)
    } finally {
      release.resolve()
      await f.stop()
    }
  })
  it('keeps ordinary attachments unacknowledged until every original reference can be verified', async () => {
    const f = await fixture()
    try {
      await f.start()
      await (await f.frame('unverified', { ...f.event, files: [{ id: 'FQA', name: 'example.txt' }] })).done
      expect(f.acks).toEqual([])
      expect(f.submit).not.toHaveBeenCalled()
      expect(f.published).not.toContain('channel.message_received')
    } finally { await f.stop() }
  })
  it('uses the nested original ts and author for message_changed and keeps the original thread', async () => {
    const f = await fixture()
    try {
      await f.start()
      const edit = {
        type: 'message', subtype: 'message_changed', channel: 'DQA', hidden: true, ts: '1900000000.123456',
        message: { ...f.event, text: 'corrected', thread_ts: '1700000000.123456' }
      }
      await (await f.frame('edit', edit)).done
      expect(f.acks).toEqual(['edit'])
      expect(f.submit.mock.calls[0][0]).toMatchObject({
        kind: 'edit', message: {
          platform_message_id: f.event.ts,
          sender: { platform_user_id: 'UQA' }, content: { text: 'corrected' }, features: { thread_id: '1700000000.123456' }
        }
      })
    } finally { await f.stop() }
  })
})
