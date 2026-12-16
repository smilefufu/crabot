import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SystemChannelOriginal } from 'crabot-shared/dist/system-channel-intake.js'
import AdminModule from './index.js'

const channel = 'qa-channel', implementation = 'channel-telegram'
const origin = { channel_id: channel, implementation_id: implementation, runtime_id: 'runtime-A' }
const account = { platform_account_id: 'bot-A' }
const transport = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('crabot-shared/dist/runtime-rpc.js', async original => ({
  ...await original<typeof import('crabot-shared/dist/runtime-rpc.js')>(), getProcessRpcPeer: () => transport,
}))
let admin: AdminModule
let dir: string
let selects: boolean

function original(id: string, sender: string, text = 'hello'): SystemChannelOriginal {
  return { kind: 'original', platform_session_id: 'plat-1', message: {
    platform_message_id: id, session: { channel_id: channel, session_id: 'session-A', type: 'private' },
    sender: { platform_user_id: sender, platform_display_name: 'Person' }, content: { type: 'text', text },
    features: { is_mention_crab: false }, platform_timestamp: new Date().toISOString(),
  } }
}

const open = () => admin['acceptSystemChannelIntake']({ origin, intake: { action: 'open', account } })
const submit = (source: SystemChannelOriginal) => admin['acceptSystemChannelIntake']({
  origin, intake: { action: 'submit', account, original: source },
})
function phases() {
  const db = new Database(path.join(dir, 'system-channel-intake/messages.sqlite'), { readonly: true })
  try { return db.prepare('SELECT phase FROM intake ORDER BY phase').pluck().all() } finally { db.close() }
}

beforeEach(() => {
  vi.stubEnv('CRABOT_MM_PORT', '19101')
  vi.stubEnv('CRABOT_INSTANCE_ID', 'instance-A')
  vi.stubEnv('CRABOT_SYSTEM_EXECUTION_TURNS', '1')
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cq-original-intake-'))
  admin = new AdminModule({ moduleId: 'admin-web', moduleType: 'admin', port: 19500, version: '1', protocolVersion: '1', subscriptions: [] },
    { data_dir: dir, web_port: 19501 })
  admin['dataLoaded'] = true
  selects = true
  vi.spyOn(admin['channelManager'], 'getInstance').mockReturnValue({ id: channel, implementation_id: implementation,
    module_registered: true, platform: 'telegram', name: '', auto_start: true, start_priority: 1, created_at: '', updated_at: '' })
  vi.spyOn(admin['channelManager'], 'getImplementation').mockImplementation(() => selects ? { id: implementation, installed_path: '/selected/package',
    version: '0.1.0', type: 'installed', name: '', platform: 'telegram', created_at: '', updated_at: '' } : undefined)
  transport.call.mockReset().mockImplementation(async ({method}) => method === 'resolve'
    ? { modules: [{ module_id: channel, module_type: 'channel', port: 19502 }] }
    : { instance_id: 'instance-A', module_id: channel, runtime_id: origin.runtime_id })
  const friend = { id: 'owner', display_name: 'Owner', permission: 'master' as const,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    channel_identities: [{ channel_id: channel, platform_user_id: 'owner', platform_display_name: 'Owner' }] }
  admin['friends'].set(friend.id, friend)
  admin['channelIdentityIndex'].set(channel + ':owner', friend.id)
  admin['startSystemChannelIntake']()
})

afterEach(async () => {
  await admin['stopSystemSchedules']()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

it('returns separate durable dispositions for an authorized message, duplicate, conflicting text and unauthorized private sender', async () => {
  const source = original('m1', 'owner')
  const notify = vi.spyOn(admin['rpcClient'], 'publishEvent').mockResolvedValue(0)
  await expect(submit(source)).rejects.toThrow()
  await open()
  const accepted = await submit(source)
  expect(accepted.state).toBe('accepted')
  expect(await submit(source)).toEqual(accepted)
  const edit = structuredClone(source)
  edit.message.content.text = 'another original'
  expect((await submit(edit)).state).toBe('conflict')
  expect((await submit(original('m2', 'other'))).state).toBe('ignored')
  expect(phases()).toEqual(['conflict', 'ignored', 'waiting'])
  expect(notify).toHaveBeenCalledTimes(1)
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({
    source: 'admin-web', type: 'channel.message_authorized',
    payload: { channel_id: channel, message: expect.objectContaining({ platform_message_id: 'm1' }),
      friend: expect.objectContaining({ id: 'owner', permission: 'master' }) },
  }), 'admin-web')
})

it('refuses an unverified group and a retired plugin without recording a false ignore', async () => {
  await open()
  const group = original('g1', 'visitor')
  group.message.session.type = 'group'
  vi.spyOn(admin as any, 'resolveChannelSession').mockRejectedValueOnce(new Error('original unavailable'))
  await expect(submit(group)).rejects.toThrow()
  selects = false
  await expect(submit(original('p1', 'owner'))).rejects.toThrow()
  expect(phases()).toEqual([])
})

it('checks the original pending application on disk before confirming its claim control and never creates business work', async () => {
  await open()
  const claim = original('pair-1', 'applicant', '/认主')
  const first = await submit(claim)
  expect(first.state).toBe('handled')
  expect(await submit(claim)).toEqual(first)
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'pending-messages.json'), 'utf8'))).toMatchObject([
    { intent: 'pair', platform_user_id: 'applicant', raw_message: { platform_message_id: 'pair-1' } },
  ])
  expect(phases()).toEqual(['handled'])
  const failed = original('pair-2','other-applicant','/认主')
  vi.spyOn(admin as any, 'confirmChannelPendingMessage').mockResolvedValueOnce(false)
  await expect(submit(failed)).rejects.toThrow()
  const handler = vi.spyOn(admin as any, 'handleUpsertPendingMessage')
  await expect(submit(failed)).rejects.toThrow()
  expect(handler).not.toHaveBeenCalled()
  expect(phases()).toEqual(['handled','handling'])
})
