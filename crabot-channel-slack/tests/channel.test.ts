import { RpcError } from '@crabot/channel-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ConfigStore } from '../src/config.js'
import { SlackChannel } from '../src/slack-channel.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
function setup(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-test-'))) {
  dirs.push(dir)
  let outboundTimestamp = Date.now() / 1000 + 1
  const api = { call: vi.fn(async (method: string, args: any) => {
    if (method === 'conversations.info') return { channel: { id: args.channel, is_im: args.channel.startsWith('D'), is_member: true, name: 'room' } }
    if (method === 'conversations.open') return { channel: { id: 'D1', is_im: true, user: 'U1' } }
    if (method === 'users.info') return { user: { id: args.user, name: 'Alice', profile: {} } }
    if (method === 'chat.postMessage') return { ts: (outboundTimestamp += 0.001).toFixed(3) }
    return { channels: [] }
  }), start: vi.fn(async () => {}), stop: vi.fn(async () => {}), connected: true }
  const events: any[] = []
  const channel = new SlackChannel({ module_id: 'slack-test', port: 0, data_dir: dir,
    env: { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test' } }, api as any)
  ;(channel as any).identity = { team_id: 'T1', user_id: 'B1', app_id: 'A1' }
  ;(channel as any).rpcClient.publishEvent = vi.fn(async (event: any) => { events.push(event) })
  const rpc = (method: string, params: any = {}) => Promise.resolve().then(() => (channel as any).methodHandlers.get(method)(params))
  const receive = (event: any, id = event.ts) => channel.receive({ team_id: 'T1', api_app_id: 'A1', event_id: id, event })
  let timestamp = Date.now() / 1000
  const message = (channel = 'C1', text = '<@B1> hello', extra = {}) => ({ type: 'message', channel, user: 'U1', ts: (timestamp += 0.001).toFixed(3), text, ...extra })
  return { channel, api, events, rpc, receive, message, dir }
}
describe('Slack ordinary conversation routing', () => {
  it('does not publish a late incoming message after shutdown cancels its image download', async () => {
    const s = setup()
    let finish!: (content: any) => void
    const project = vi.spyOn((s.channel as any).media, 'projectIncoming').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const receiving = s.receive(s.message('C1', '<@B1> 看图', { files: [{ id: 'F1', name: 'report.png', mimetype: 'image/png' }] }))
    await vi.waitFor(() => expect(project).toHaveBeenCalledOnce())
    const stopping = (s.channel as any).onStop()
    finish({ type: 'text', text: '图片下载已取消' })
    await Promise.all([receiving, stopping])
    expect(s.events.filter(e => e.type === 'channel.message_received')).toHaveLength(0)
  })
  it('downloads incoming images into ready media without requiring an Agent fetch tool', async () => {
    const s = setup()
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh5sAAAAASUVORK5CYII=', 'base64')
    const filePath = path.join(s.dir, 'downloaded.png')
    fs.writeFileSync(filePath, png)
    const media = (s.channel as any).media
    const download = vi.spyOn(media.transport, 'download').mockResolvedValue({ filePath, size: png.length })
    s.api.call.mockImplementation(async (method: string, args: any) => {
      if (method === 'conversations.info') return { channel: { id: args.channel, is_member: true } } as any
      if (method === 'users.info') return { user: { id: args.user, name: '007' } } as any
      if (method === 'files.info') return { file: { id: args.file, name: 'report.png', mimetype: 'image/png', url_private: 'https://files.slack.com/private' } } as any
      throw new Error(`unexpected method ${method}`)
    })
    await s.receive(s.message('C1', '<@B1> 人物重复', { subtype: 'file_share', files: [{ id: 'F1', name: 'report.png', mimetype: 'image/png' }] }))
    const incoming = s.events.find(e => e.type === 'channel.message_received').payload.message
    expect(download).toHaveBeenCalledOnce()
    expect(incoming.content).toMatchObject({ type: 'image', status: 'ready', media: [{ media_url: filePath, mime_type: 'image/png', size: png.length }] })
    expect(incoming.content).not.toHaveProperty('image_quality')
    expect(incoming.content.text).toContain('人物重复')
    expect(incoming.content.text).not.toMatch(/fetch_image|fetch_media|https:/)
  })
  it('admits media-only DMs with all attachment references and advertises actual media endpoints', async () => {
    const s = setup()
    await s.receive(s.message('D1', '', { subtype: 'file_share', files: [
      { id: 'F1', name: 'screen.png', mimetype: 'image/png' },
      { id: 'F2', name: 'video.mp4', mimetype: 'video/mp4' },
    ] }))
    const incoming = s.events.find(e => e.type === 'channel.message_received').payload.message
    expect(incoming.content).toMatchObject({ type: 'text' })
    expect(incoming.content.text).toContain('图片下载失败')
    expect(incoming.content).not.toHaveProperty('media')
    expect(incoming.content.text).toContain('attachment_id=F1')
    expect(incoming.content.text).toContain('attachment_id=F2')
    expect(incoming.content.text.match(/handle=fm_/g)).toHaveLength(2)
    expect(await s.rpc('get_capabilities')).toMatchObject({ supported_message_types: ['text', 'image', 'file'], supports_image_fetch: true, supports_media_fetch: true, supports_file_path: true })
    expect(await s.rpc('fetch_image', { session_id: incoming.session.session_id, platform_message_id: incoming.platform_message_id, attachment_id: 'F_OTHER', quality: 'hd' })).toMatchObject({ status: 'failed' })
  })
  it('preserves image references when a lean app_mention arrives before the full file_share message', async () => {
    const s = setup(), original = s.message('C1', '<@B1> 人物出现重复')
    await s.receive({ ...original, type: 'app_mention' }, 'lean-mention')
    await s.receive({ ...original, subtype: 'file_share', files: [{ id: 'F1', name: 'report.jpg', mimetype: 'image/jpeg' }] }, 'full-message')
    const incoming = s.events.filter(e => e.type === 'channel.message_received')
    expect(incoming).toHaveLength(1)
    expect(incoming[0].payload.message.content.text).toContain('图片下载失败')
    expect(incoming[0].payload.message.content).not.toHaveProperty('image_quality')
    expect(incoming[0].payload.message.content.text).toContain('attachment_id=F1')
  })
  it('admits DMs and real group mentions; admits follow-ups only in participated threads', async () => {
    const s = setup()
    await s.receive(s.message('D1', 'hi'), 'dm')
    await s.receive(s.message('C1', '<@B1> hi', { thread_ts: '100.001' }), 'mention')
    await s.receive(s.message('C1', 'follow up', { thread_ts: '100.001' }), 'follow')
    await s.receive(s.message('C1', 'unparticipated follow', { thread_ts: '200.001' }), 'other-thread')
    await s.receive(s.message('C1', '@Crabot / <@B10>'), 'fake')
    const incoming = s.events.filter(e => e.type === 'channel.message_received').map(e => e.payload.message)
    expect(incoming).toHaveLength(3)
    expect(incoming[0].session.type).toBe('private')
    expect(incoming[1].session.type).toBe('group')
    expect(incoming[1].features.thread_id).toBe('100.001')
    expect(incoming[1].features.is_mention_crab).toBe(true)
    expect(incoming[1].sender).toEqual({ platform_user_id: 'U1', platform_display_name: 'Alice' })
    expect(incoming[2].session.type).toBe('group')
    expect(incoming[2].features.thread_id).toBe('100.001')
    expect(incoming[2].features.is_mention_crab).toBe(false)
    expect(await s.rpc('get_message', { session_id: incoming[1].session.session_id, platform_message_id: incoming[1].platform_message_id })).toMatchObject({ features: { thread_id: '100.001' } })
  })
  it('hot reloads false, keeps it through restart, masks tokens, validates atomically', async () => {
    const s = setup()
    expect((await s.rpc('get_config')).config.group.only_respond_to_mentions).toBe(true)
    await s.rpc('update_config', { config: { group: { only_respond_to_mentions: 'false' } } })
    await s.receive(s.message('C1', 'no mention'), 'plain')
    expect(s.events.some(e => e.type === 'channel.message_received')).toBe(true)
    const restarted = setup(s.dir)
    expect((await restarted.rpc('get_config')).config.group.only_respond_to_mentions).toBe(false)
    expect((await restarted.rpc('get_config')).config.credentials.bot_token).toBe('***')
    await expect(s.rpc('update_config', { config: { group: { only_respond_to_mentions: true }, cache: { max_days: 0 } } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    expect((await s.rpc('get_config')).config.group.only_respond_to_mentions).toBe(false)
    await expect(s.rpc('update_config', {config:{group:{constructor:true}}})).rejects.toMatchObject({code:'INVALID_PARAMS'})
    await s.rpc('update_config', { config: { group: { only_respond_to_mentions: true }, credentials: { bot_token: '***', app_token: '***' } } })
    const n = s.events.length
    await s.receive(s.message('C1', 'again'), 'again')
    expect(s.events).toHaveLength(n)
  })
  it('deduplicates message/app_mention but retries failed MM publish, never readmits filtered events', async () => {
    const s = setup(), event = s.message()
    const publish = (s.channel as any).rpcClient.publishEvent
    publish.mockRejectedValueOnce(new Error('MM unavailable'))
    await expect(s.receive(event, 'e1')).rejects.toThrow()
    await s.receive(event, 'e1')
    await s.receive({ ...event, type: 'app_mention' }, 'e2')
    expect(s.events.filter(e => e.type === 'channel.message_received')).toHaveLength(1)
    const filtered = s.message('C1', 'plain')
    await s.receive(filtered, 'filtered')
    await s.rpc('update_config', { config: { group: { only_respond_to_mentions: false } } })
    await s.receive(filtered, 'filtered')
    expect(s.events.filter(e => e.type === 'channel.message_received')).toHaveLength(1)
  })
  it('ignores bots, edits, deletes, other workspaces and MPIM', async () => {
    const s = setup()
    for (const extra of [{bot_id:'B2'}, {user:'B1'}, {subtype:'message_changed'}, {subtype:'message_deleted'}]) await s.receive(s.message('C1', '<@B1>', extra), JSON.stringify(extra))
    await s.channel.receive({ team_id: 'T2', api_app_id: 'A1', event_id:'foreign', event:s.message() })
    s.api.call.mockResolvedValueOnce({ channel: { id: 'G1', is_mpim: true, is_member: true } })
    await s.receive(s.message('G1'), 'mpim')
    expect(s.events).toHaveLength(0)
  })
  it('converges passive and active DMs across restart; never makes a user-id session', async () => {
    const s = setup()
    await s.receive(s.message('D1','hi'), 'dm')
    const first = await s.rpc('find_or_create_private_session', { platform_user_id: 'U1' })
    const second = await setup(s.dir).rpc('find_or_create_private_session', { platform_user_id: 'U1' })
    expect(first.created).toBe(false)
    expect(second.session.id).toBe(first.session.id)
    expect(first.session.platform_session_id).toBe('D1')
    expect((await s.rpc('get_sessions')).items).toHaveLength(1)
    expect(Object.values(first.session.permissions.tool_access)).not.toContain(true)
    expect(first.session.permissions.storage).toBeNull()
  })
  it('stores attachment placeholders and routes thread_id while rejecting quote/target features', async () => {
    const s = setup(), e = s.message('D1', 'see', { thread_ts:'99.001', files:[{name:'secret.png'}] })
    await s.receive(e)
    const session = (await s.rpc('get_sessions')).items[0]
    const history = (await s.rpc('get_history', {session_id:session.id})).items
    expect(history[0].content.text).toContain('secret.png')
    expect(history[0].content.text).toContain('平台未提供文件 ID')
    expect(history[0].features.thread_id).toBe('99.001')
    const mainRes = await s.rpc('send_message', { session_id:session.id, content:{type:'text',text:'answer'}, request_ids:['SECRET'], task_id:'SECRET' })
    expect(mainRes.thread_id).toBeUndefined()
    const sent = s.api.call.mock.calls.filter(c => c[0] === 'chat.postMessage')
    expect(sent[0][1]).toEqual({channel:'D1',text:'answer',blocks:[{type:'markdown',text:'answer'}],mrkdwn:true,unfurl_links:false,unfurl_media:false})
    await expect(s.rpc('send_message', {session_id:session.id,content:{type:'text',text:'x'},features:{thread_id:'99'}})).rejects.toMatchObject({code:'INVALID_ARGUMENT'})
    for (const features of [{quote_message_id:'99.001'}, {reply_to_message_id:'99.001'}, {native_channel_id:'C2'}, {thread_id:'99.001', quote_message_id:'99.001'}]) await expect(s.rpc('send_message', {session_id:session.id,content:{type:'text',text:'x'},features})).rejects.toMatchObject({code:'CHANNEL_UNSUPPORTED_FEATURE'})
    await expect(s.rpc('send_message',{session_id:session.id,content:{type:'file',file_path:'/sensitive'}})).rejects.toMatchObject({code:'CHANNEL_FILE_NOT_FOUND'})
  })
})

describe('Slack thread outbound, D2 participation gate, and DM thread history', () => {
  it('declares thread capability without quote and passes thread_ts across split text and uploaded media', async () => {
    const s = setup()
    const base = Math.floor(Date.now() / 1000)
    const rootTs = `${base}.000001`
    const chunkTs = `${base}.000002`
    const fileTs = `${base}.000003`
    const caps = await s.rpc('get_capabilities')
    expect(caps.supported_features).toContain('thread')
    expect(caps.supported_features).not.toContain('quote')

    await s.receive(s.message('C1', '<@B1> start', { ts: rootTs }))
    const session = (await s.rpc('get_sessions')).items[0]

    const file = path.join(s.dir, 'note.txt')
    fs.writeFileSync(file, 'hello')
    const media = (s.channel as any).media
    vi.spyOn(media.transport, 'upload').mockResolvedValue(undefined)
    s.api.call.mockImplementation(async (method: string, args: any) => {
      if (method === 'chat.postMessage') return { ts: chunkTs }
      if (method === 'files.getUploadURLExternal') return { upload_url: 'https://upload.invalid', file_id: 'F99' }
      if (method === 'files.completeUploadExternal') return { ok: true }
      if (method === 'files.info') return { file: { id: args.file, name: 'note.txt', shares: { public: { C1: [{ ts: fileTs }] } } } }
      return {}
    })

    const longText = `${'a'.repeat(3500)}\n\n${'b'.repeat(3500)}`
    const sendRes = await s.rpc('send_message', {
      session_id: session.id,
      content: { type: 'file', text: longText, file_path: file },
      features: { thread_id: rootTs },
    })
    expect(sendRes).toMatchObject({ platform_message_id: fileTs, thread_id: rootTs })

    const posts = s.api.call.mock.calls.filter(c => c[0] === 'chat.postMessage').map(c => c[1])
    expect(posts.length).toBeGreaterThanOrEqual(2)
    for (const p of posts) {
      expect(p.thread_ts).toBe(rootTs)
      expect(p).not.toHaveProperty('reply_broadcast')
    }
    const completeCall = s.api.call.mock.calls.find(c => c[0] === 'files.completeUploadExternal')!
    expect(completeCall[1]).toMatchObject({ channel_id: 'C1', thread_ts: rootTs })
    expect(completeCall[1]).not.toHaveProperty('reply_broadcast')

    const stored = (s.channel as any).store.messages(session.id, { max_days: 30, max_messages_per_session: 1000 })
    expect(stored.find((m: any) => m.platform_message_id === fileTs)?.features.thread_id).toBe(rootTs)

    for (const bad of ['', 'omt_1', '100']) {
      await expect(s.rpc('send_message', { session_id: session.id, content: { type: 'text', text: 'x' }, features: { thread_id: bad } }))
        .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    }
  })

  it('enforces D2 3-tier gate across root mention persistence, cold replies, negative cache, send flip, and 3s timeout', async () => {
    const s = setup()
    const base = Math.floor(Date.now() / 1000)
    const r1 = `${base}.000001`, r2 = `${base}.000002`
    const c1 = `${base + 1}.000001`, c2 = `${base + 1}.000002`, c3 = `${base + 1}.000003`
    const n1 = `${base + 2}.000001`, n2 = `${base + 2}.000002`, n3 = `${base + 2}.000003`, nOut = `${base + 2}.000005`, n4 = `${base + 2}.000006`
    const t1 = `${base + 3}.000001`, t2 = `${base + 3}.000002`
    // Root message mentioned bot without thread_ts -> restart admits follow-up via Tier 2 local store without conversations.replies
    await s.receive(s.message('C1', '<@B1> root help', { ts: r1 }))
    const restarted = setup(s.dir)
    await restarted.receive(restarted.message('C1', 'follow after restart', { ts: r2, thread_ts: r1 }))
    const recvRestarted = restarted.events.filter(e => e.type === 'channel.message_received').map(e => e.payload.message)
    expect(recvRestarted).toHaveLength(1)
    expect(recvRestarted[0].features).toMatchObject({ thread_id: r1, is_mention_crab: false })
    expect(restarted.api.call.mock.calls.filter(c => c[0] === 'conversations.replies')).toHaveLength(0)

    // Tier 3 cold check positive match by raw.user === botUserId
    s.api.call.mockImplementation(async (method: string, args: any) => {
      if (method === 'conversations.info') return { channel: { id: args.channel, is_im: false, is_member: true, name: 'room' } }
      if (method === 'users.info') return { user: { id: args.user, name: 'Alice', profile: {} } }
      if (method === 'conversations.replies') {
        if (args.ts === c1) return { ok: true, messages: [{ ts: c2, user: 'B1', text: 'bot replied' }] }
        return { ok: true, messages: [{ ts: args.ts, user: 'U2', text: 'no bot here' }] }
      }
      if (method === 'chat.postMessage') return { ts: nOut }
      return {}
    })
    await s.receive(s.message('C1', 'cold follow', { ts: c3, thread_ts: c1 }))
    expect(s.events.filter(e => e.type === 'channel.message_received')).toHaveLength(2)

    // Tier 3 negative cache + flip on outbound send
    await s.receive(s.message('C1', 'stranger 1', { ts: n2, thread_ts: n1 }))
    await s.receive(s.message('C1', 'stranger 2', { ts: n3, thread_ts: n1 }))
    expect(s.api.call.mock.calls.filter(c => c[0] === 'conversations.replies' && c[1].ts === n1)).toHaveLength(1)
    const session = (await s.rpc('get_sessions')).items[0]
    await s.rpc('send_message', { session_id: session.id, content: { type: 'text', text: 'joining' }, features: { thread_id: n1 } })
    await s.receive(s.message('C1', 'now admitted', { ts: n4, thread_ts: n1 }))
    expect(s.events.filter(e => e.type === 'channel.message_received')).toHaveLength(3)

    // 3s timeout fail-closed
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let markColdStarted!: () => void
      const coldCheckStarted = new Promise<void>(resolve => { markColdStarted = resolve })
      s.api.call.mockImplementation(async (method: string) => {
        if (method === 'conversations.replies') {
          markColdStarted()
          return new Promise(() => {})
        }
        return {}
      })
      const p = s.receive(s.message('C1', 'timeout follow', { ts: t2, thread_ts: t1 }))
      await coldCheckStarted
      await vi.advanceTimersByTimeAsync(3100)
      await p
      expect(s.events.filter(e => e.type === 'channel.message_received')).toHaveLength(3)
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
    }
  })

  it('routes DM get_history with thread_id via conversations.replies and surfaces PERMISSION_DENIED without missing_scope fallback', async () => {
    const s = setup()
    const dmTs = `${Math.floor(Date.now() / 1000)}.000001`
    await s.receive(s.message('D1', 'dm root', { ts: dmTs }))
    const session = (await s.rpc('get_sessions')).items[0]
    s.api.call.mockResolvedValueOnce({ ok: false, error: 'missing_scope', needed: 'im:history' })
    await expect(s.rpc('get_history', { session_id: session.id, thread_id: dmTs })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect((await s.rpc('get_history', { session_id: session.id })).items).toHaveLength(1)
  })
})

describe('Slack cache, synchronization and write failures', () => {
  it('preflights every media source before posting a caption and keeps media[] authoritative', async () => {
    const s = setup()
    await s.receive(s.message('D1', 'seed'))
    const id = (await s.rpc('get_sessions')).items[0].id
    const file = path.join(s.dir, 'one.txt'); fs.writeFileSync(file, 'one')
    await expect(s.rpc('send_message', { session_id: id, content: { type: 'file', text: '**说明**', file_path: file,
      media: [{ media_url: file }, { media_url: path.join(s.dir, 'missing.txt') }] } })).rejects.toMatchObject({ code: 'CHANNEL_FILE_NOT_FOUND' })
    expect(s.api.call.mock.calls.filter(([method]) => method === 'chat.postMessage' || method.startsWith('files.'))).toEqual([])
  })
  it('sends Markdown before ordered files and returns confirmed IDs plus uncertain uploads on a later failure', async () => {
    const s = setup()
    await s.receive(s.message('D1', 'seed'))
    const id = (await s.rpc('get_sessions')).items[0].id
    const file = path.join(s.dir, 'one.txt'); fs.writeFileSync(file, 'one')
    const steps: string[] = []
    const captionTs = String(Date.now() / 1000 + 10), fileTs = String(Date.now() / 1000 + 11)
    const original = s.api.call.getMockImplementation()!
    s.api.call.mockImplementation(async (method, args) => {
      if (method === 'chat.postMessage') { steps.push(args.text); return { ts: captionTs } }
      return original(method, args)
    })
    const share = vi.spyOn((s.channel as any).media, 'share').mockImplementation(async (source: any, conversation: any) => {
      steps.push(source.filename + ':' + conversation)
      if (source.filename === 'second.txt') throw new RpcError('SERVICE_UNAVAILABLE', '分享结果未知', { uploaded_file_ids: ['F2'], delivery_unknown: true })
      return { ts: fileTs, uploaded: ['F1'], file: { id: 'F1', name: source.filename, mimetype: 'text/plain' } }
    })
    await expect(s.rpc('send_message', { session_id: id, content: { type: 'file', text: '**说明**',
      media: [{ media_url: file, filename: 'first.txt' }, { media_url: file, filename: 'second.txt' }] } })).rejects.toMatchObject({
      details: { partial_success: true, sent_platform_message_ids: [captionTs, fileTs], uploaded_file_ids: ['F1', 'F2'], delivery_unknown: true },
    })
    expect(steps).toEqual(['**说明**', 'first.txt:D1', 'second.txt:D1'])
    expect(share).toHaveBeenCalledTimes(2)
    const history = (await s.rpc('get_history', { session_id: id })).items
    expect(history.find((m: any) => m.platform_message_id === captionTs).content.text).toBe('**说明**')
    expect(history.find((m: any) => m.platform_message_id === fileTs).content).toMatchObject({ type: 'file', handle: expect.stringMatching(/^fm_/), status: 'not_fetched' })
  })
  it('returns standard pagination, limit wins, retains features across restart and reports unavailable cache', async () => {
    const s = setup()
    for (let i=0; i<5; i++) await s.receive(s.message('D1', `message ${i}`, {thread_ts:'100.1'}), `e${i}`)
    const id = (await s.rpc('get_sessions')).items[0].id
    const latest = await s.rpc('get_history', {session_id:id,limit:3,pagination:{page:9,page_size:1}})
    expect(latest.items.map((m:any)=>m.content.text)).toEqual(['message 2','message 3','message 4'])
    expect(latest.pagination).toEqual({page:1,page_size:3,total_items:3,total_pages:1})
    const detail = await setup(s.dir).rpc('get_message',{session_id:id,platform_message_id:latest.items[0].platform_message_id})
    expect(detail.features.thread_id).toBe('100.1')
    const filtered = await s.rpc('get_history',{session_id:id,keyword:'message 1'})
    expect(filtered.items).toHaveLength(1)
    await expect(s.rpc('get_history',{session_id:id,limit:0})).rejects.toMatchObject({code:'INVALID_ARGUMENT'})
    await expect(s.rpc('get_message',{session_id:id,platform_message_id:'uncached'})).rejects.toMatchObject({code:'CHANNEL_HISTORY_UNAVAILABLE'})
    await expect(s.rpc('get_message',{session_id:'missing',platform_message_id:'none'})).rejects.toMatchObject({code:'NOT_FOUND'})
    await s.rpc('update_config',{config:{cache:{max_messages_per_session:2}}})
    expect((await s.rpc('get_history',{session_id:id})).items).toHaveLength(2)
    await expect(s.rpc('get_history',{session_id:id,time_range:{start:latest.items[0].platform_timestamp}})).rejects.toMatchObject({code:'CHANNEL_HISTORY_UNAVAILABLE'})
    await expect(s.rpc('get_history',{session_id:id,time_range:{end:'2000-01-01T00:00:00Z'}})).rejects.toMatchObject({code:'CHANNEL_HISTORY_UNAVAILABLE'})
  })
  it('does not remove any session when a later sync page fails; emits changes after complete discovery', async () => {
    const s = setup()
    await s.receive(s.message('D1','hi'), 'initial')
    s.api.call.mockImplementation(async (method:string,args:any)=>{
      if (method==='conversations.list' && !args.cursor) return {channels:[{id:'C2',is_member:true,name:'new'}],response_metadata:{next_cursor:'next'}}
      if (method==='conversations.list') throw new Error('second page unavailable')
      return {user:{id:'U1',name:'Alice'}}
    })
    await expect(s.rpc('sync_sessions')).rejects.toThrow('second page')
    expect((await s.rpc('get_sessions')).items.map((s:any)=>s.platform_session_id)).toEqual(['D1'])
    s.api.call.mockImplementation(async (method:string,args:any)=>{
      if (method==='conversations.list') return {channels:args.cursor ? [{id:'C3',is_member:true,name:'private'}, {id:'G1',is_mpim:true}, {id:'C4',is_member:false}] : [{id:'C2',is_member:true,name:'new'}],response_metadata:args.cursor ? {} : {next_cursor:'next'}}
      return {user:{id:'U1',name:'Alice'}}
    })
    expect(await s.rpc('sync_sessions')).toEqual({added:2,updated:0,removed:1})
    expect(s.events.filter(e=>e.type==='channel.session_changed').map(e=>e.payload.type)).toContain('removed')
    expect((await s.rpc('list_groups')).items.map((s:any)=>s.platform_session_id)).toEqual(['C2','C3'])
    const id=(await s.rpc('get_sessions')).items[0].id
    expect(await s.rpc('delete_session',{session_id:id})).toEqual({deleted:true})
    expect(await s.rpc('delete_session',{session_id:id})).toEqual({deleted:false})
  })
  it('enumerates actual members, propagates permission failure, and rejects repeated pagination cursors', async () => {
    const s=setup()
    await s.receive(s.message(), 'seed')
    const id=(await s.rpc('get_sessions')).items[0].id
    s.api.call.mockImplementation(async(method:string,args:any)=>{
      if(method==='conversations.members') return {members:args.cursor?['U2','U1']:['U1'],response_metadata:args.cursor?{}:{next_cursor:'two'}}
      return {user:{id:args.user,name:args.user}}
    })
    const members=await s.rpc('list_group_members',{session_id:id,pagination:{page:1,page_size:1}})
    expect(members).toMatchObject({member_count:2,members_complete:true,pagination:{total_items:2}})
    expect(members.items).toHaveLength(1)
    s.api.call.mockRejectedValueOnce(Object.assign(new Error('denied'),{code:'PERMISSION_DENIED'}))
    await expect(s.rpc('list_contacts')).rejects.toMatchObject({code:'PERMISSION_DENIED'})
    s.api.call.mockResolvedValue({members:[],response_metadata:{next_cursor:'same'}})
    await expect(s.rpc('list_contacts')).rejects.toMatchObject({code:'SERVICE_UNAVAILABLE'})
  })
  it('sends Unicode safely in order, returns partial IDs, and ignores system-only metadata', async () => {
    const s=setup()
    await s.receive(s.message('D1','hi'), 'seed')
    const id=(await s.rpc('get_sessions')).items[0].id
    const sentTs = String(Date.now()/1000)
    s.api.call.mockImplementation(async(method:string,args:any)=>{
      if(method==='chat.postMessage' && args.text.length>10) return {ts:sentTs}
      throw new RpcError('RATE_LIMITED','rate limit',{retry_after:2})
    })
    await expect(s.rpc('send_message',{session_id:id,content:{type:'text',text:'😀'.repeat(4000)+'tail'},request_ids:['SECRET']})).rejects.toMatchObject({code:'RATE_LIMITED',details:{sent_platform_message_ids:[sentTs],partial_success:true}})
    const calls=s.api.call.mock.calls.filter(c=>c[0]==='chat.postMessage')
    expect(calls.map(c=>Array.from(c[1].text).length)).toEqual([4000,4])
    expect(calls.every(c=>!('thread_ts' in c[1])&&!JSON.stringify(c[1]).includes('SECRET'))).toBe(true)
    expect((await s.rpc('get_history',{session_id:id})).items.some((m:any)=>m.platform_message_id===sentTs)).toBe(true)
  })
  it('persists before applying and handles mixed credentials without replacing masked tokens', async () => {
    const s=setup()
    if(process.platform==='win32'){
      const {execFileSync}=await import('node:child_process')
      const tmp=path.join(s.dir,'config.json.tmp')
      fs.writeFileSync(tmp,'')
      execFileSync(path.join(process.env.SystemRoot||process.env.SYSTEMROOT!,'System32','icacls.exe'),[tmp,'/grant:r','*S-1-5-32-545:R'],{windowsHide:true,timeout:5000})
    }
    const changed=await s.rpc('update_config',{config:{credentials:{bot_token:'xoxb-replaced',app_token:'***'},group:{only_respond_to_mentions:false}}})
    expect(changed.requires_restart).toBe(true)
    const saved=JSON.parse(fs.readFileSync(path.join(s.dir,'config.json'),'utf8'))
    expect(saved.config.credentials).toEqual({bot_token:'xoxb-replaced',app_token:'xapp-test'})
    expect(saved.config.group.only_respond_to_mentions).toBe(false)
    const stat=fs.statSync(path.join(s.dir,'config.json'))
    if(process.platform==='win32'){
      const {execFileSync}=await import('node:child_process')
      const output=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$a=Get-Acl -LiteralPath $env:CRABOT_TEST_CREDENTIAL_FILE; @{protected=$a.AreAccessRulesProtected;own=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;allowed=@($a.Access | Where-Object AccessControlType -eq Allow | ForEach-Object {$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value})} | ConvertTo-Json -Compress`],{encoding:'utf8',env:{...process.env,CRABOT_TEST_CREDENTIAL_FILE:path.join(s.dir,'config.json')}})
      const acl=JSON.parse(output);expect(acl.protected).toBe(true);expect(acl.allowed).toEqual([acl.own])
    }else expect(stat.mode&0o777).toBe(0o600)
    fs.mkdirSync(path.join(s.dir,'config.json.tmp'))
    await expect(s.rpc('update_config',{config:{group:{only_respond_to_mentions:true}}})).rejects.toThrow()
    expect((await s.rpc('get_config')).config.group.only_respond_to_mentions).toBe(false)
  })
  it('honors explicitly changed stopped-instance env while preserving unrelated runtime values', async()=>{
    const s=setup()
    await s.rpc('update_config',{config:{group:{only_respond_to_mentions:false},cache:{max_days:12}}})
    const same=new ConfigStore(s.dir,{SLACK_BOT_TOKEN:'xoxb-test',SLACK_APP_TOKEN:'xapp-test'})
    expect(same.value.group.only_respond_to_mentions).toBe(false)
    const changed=new ConfigStore(s.dir,{SLACK_BOT_TOKEN:'xoxb-test',SLACK_APP_TOKEN:'xapp-test',SLACK_ONLY_RESPOND_TO_MENTIONS:'true'})
    expect(changed.value.group.only_respond_to_mentions).toBe(true)
    expect(changed.value.cache.max_days).toBe(12)
  })
})

describe('Fresh directed mentions and metadata fallback',()=>{
  it('does not forward old mentions in code/quotes and tolerates missing display metadata',async()=>{
    const s=setup()
    for(const text of ['`<@B1>`','```<@B1>```','> <@B1> old','&gt; <@B1> old','```\n<@B1> unfinished']) await s.receive(s.message('C1',text),text)
    expect(s.events).toHaveLength(0)
    const original=s.api.call.getMockImplementation()!
    s.api.call.mockImplementation(async(method,args)=>{
      if(method==='users.info' || method==='conversations.info') throw new Error('display name unavailable')
      return original(method,args)
    })
    await s.receive(s.message('C1','> <@B1> old\n<@B1> fresh', {channel_type:'channel'}),'fresh')
    const incoming=s.events.find(e=>e.type==='channel.message_received').payload.message
    expect(incoming.sender).toEqual({platform_user_id:'U1',platform_display_name:'U1'})
    expect(incoming.features.is_mention_crab).toBe(true)
  })
  it('binds an instance to one installation and reflects disconnect health',async()=>{
    const s=setup()
    s.api.call.mockImplementation(async(method)=>method==='auth.test'?{team_id:'T1',user_id:'B1',bot_id:'BB1'}:{bot:{app_id:'A1'}})
    await (s.channel as any).onStart()
    expect(await (s.channel as any).getHealthStatus()).toBe('healthy')
    s.api.connected=false
    expect(await (s.channel as any).getHealthStatus()).toBe('degraded')
    await s.channel.stop()
    const other=setup(s.dir)
    other.api.call.mockImplementation(async(method)=>method==='auth.test'?{team_id:'T2',user_id:'B2',bot_id:'BB2'}:{bot:{app_id:'A2'}})
    await expect((other.channel as any).onStart()).rejects.toMatchObject({code:'INVALID_PARAMS'})
    expect(other.api.stop).toHaveBeenCalled()
  })
})

describe('Existing outbound mention ABI',()=>{
  it('accepts resolved platform mentions and protocol Friend IDs, preserving sent mention features',async()=>{
    const s=setup()
    await s.receive(s.message('D1','hi'), 'seed')
    const id=(await s.rpc('get_sessions')).items[0].id
    ;(s.channel as any).rpcClient.resolve=vi.fn(async()=>[{port:1}])
    ;(s.channel as any).rpcClient.call=vi.fn(async()=>({friend:{channel_identities:[{channel_id:'slack-test',platform_user_id:'U2'}]}}))
    const result=await s.rpc('send_message',{session_id:id,content:{type:'text',text:'hi'},features:{mentions:[{platform_user_id:'U1'},'friend-two']}})
    const call=s.api.call.mock.calls.find(c=>c[0]==='chat.postMessage')!
    expect(call[1].text).toBe('<@U1> <@U2> hi')
    const sent=(await s.rpc('get_history',{session_id:id})).items.find((m:any)=>m.platform_message_id===result.platform_message_id)
    expect(sent.features.mentions.map((m:any)=>m.platform_user_id)).toEqual(['U1','U2'])
    expect(result.sent_at).toBe(sent.platform_timestamp)
    const beforeMissing = s.api.call.mock.calls.length
    ;(s.channel as any).rpcClient.call=vi.fn(async()=>({friend:{channel_identities:[]}}))
    await expect(s.rpc('send_message',{session_id:id,content:{type:'text',text:'hi'},features:{mentions:['friend-missing']}})).rejects.toMatchObject({code:'INVALID_ARGUMENT'})
    expect(s.api.call.mock.calls.length).toBe(beforeMissing)
  })
})

describe('Slack acknowledged reaction alignment', () => {
  it.each(['D1', 'C1', 'G1'])('reacts to the original message in %s without changing session or publishing messages', async conversation => {
    const s = setup(), original = s.message(conversation, conversation === 'D1' ? 'hi' : '<@B1> hi', { thread_ts: '100.000001' })
    await s.receive(original)
    const incoming = s.events.find(e => e.type === 'channel.message_received').payload.message
    const eventCount = s.events.length
    s.api.call.mockClear()
    expect((await s.rpc('get_capabilities')).supported_features).toContain('reaction')
    await expect(s.rpc('add_reaction', { session_id: incoming.session.session_id, platform_message_id: original.ts, kind: 'acknowledged' })).resolves.toEqual({ added: true })
    expect(s.api.call).toHaveBeenCalledOnce()
    expect(s.api.call).toHaveBeenCalledWith('reactions.add', { channel: conversation, timestamp: original.ts, name: 'eyes' })
    expect(s.events).toHaveLength(eventCount)
    expect(await s.rpc('get_message', { session_id: incoming.session.session_id, platform_message_id: original.ts })).toMatchObject({ platform_message_id: original.ts, features: { thread_id: '100.000001' } })
  })
  it('uses platform timestamps even when the target is absent from the local message cache', async () => {
    const s = setup()
    await s.receive(s.message('D1', 'hi'))
    const id = (await s.rpc('get_sessions')).items[0].id
    const timestamp = '1793850000.123456'
    s.api.call.mockClear()
    await expect(s.rpc('add_reaction', { session_id: id, platform_message_id: timestamp, kind: 'acknowledged' })).resolves.toEqual({ added: true })
    expect(s.api.call).toHaveBeenCalledWith('reactions.add', { channel: 'D1', timestamp, name: 'eyes' })
    s.api.call.mockClear()
    for (const params of [
      { session_id: 'missing', platform_message_id: timestamp, kind: 'acknowledged' },
      { session_id: id, platform_message_id: timestamp, kind: 'done' },
      { session_id: id, platform_message_id: 'not-ts', kind: 'acknowledged' },
    ]) await expect(s.rpc('add_reaction', params)).rejects.toMatchObject({ code: params.session_id === 'missing' ? 'NOT_FOUND' : 'INVALID_ARGUMENT' })
    expect(s.api.call).not.toHaveBeenCalled()
    await (s.channel as any).onStop()
    await expect(s.rpc('add_reaction', { session_id: id, platform_message_id: timestamp, kind: 'acknowledged' })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(s.api.call).not.toHaveBeenCalled()
  })
  it('returns reaction failure honestly and continues to send normal replies', async () => {
    const s = setup()
    await s.receive(s.message('D1', 'hi'))
    const id = (await s.rpc('get_sessions')).items[0].id
    s.api.call.mockRejectedValueOnce(new RpcError('PERMISSION_DENIED', 'missing reactions:write'))
    await expect(s.rpc('add_reaction', { session_id: id, platform_message_id: '1793850000.123456', kind: 'acknowledged' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(s.rpc('send_message', { session_id: id, content: { type: 'text', text: 'reply' } })).resolves.toHaveProperty('platform_message_id')
  })
  it.each([undefined, [], ['reactions:write', 'files:read', 'files:write']])('reports reaction scopes without blocking startup: %s', async scopes => {
    const s = setup(), warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    s.api.call.mockImplementation(async method => method === 'auth.test' ? { team_id: 'T1', user_id: 'B1', bot_id: 'BB1', ...(scopes ? { response_metadata: { scopes } } : {}) } : { bot: { app_id: 'A1' } } as any)
    try {
      await (s.channel as any).onStart()
      expect(s.api.start).toHaveBeenCalledOnce()
      const reactionWarnings = warn.mock.calls.flat().filter(text => String(text).includes('reaction'))
      expect(reactionWarnings).toHaveLength(scopes?.includes('reactions:write') ? 0 : 1)
      if (!scopes?.includes('reactions:write')) expect(reactionWarnings[0]).toMatch(/reactions:write.*Reinstall to Workspace/)
    } finally { await (s.channel as any).onStop(); warn.mockRestore() }
  })
})
