import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { systemChannelAttachmentId, type SystemChannelAccount, type SystemChannelOriginal, type SystemChannelOrigin } from 'crabot-shared/dist/system-channel-intake.js'
import { SystemChannelIntake, type SystemChannelDecision } from './system-channel-intake.js'

const origin: SystemChannelOrigin = { channel_id: 'my-tg', implementation_id: 'channel-telegram', runtime_id: 'runtime-a' }
const account = { platform_account_id: 'bot-A' }
const limits = { records: 8, bytes: 48_000, lifetimeMs: 60_000 }
function message(id = '42', text = 'first original'): SystemChannelOriginal {
  return {
    kind: 'original', platform_session_id: 'chat', message: {
      platform_message_id: id,
      session: { channel_id: origin.channel_id, session_id: 'my-session', type: 'private' },
      sender: { platform_user_id: 'platform-friend', platform_display_name: 'First' },
      content: { type: 'text', text }, features: { is_mention_crab: false }, platform_timestamp: new Date().toISOString()
    }
  }
}
function authorized(original: SystemChannelOriginal): SystemChannelDecision {
  const m = original.message
  return {
    state: 'authorized', authorized: {
      message: { ...m, sender: { ...m.sender, friend_id: 'fA' } }, friend: {
        id: 'fA', display_name: 'Friend', permission: 'normal', created_at: m.platform_timestamp, updated_at: m.platform_timestamp,
        channel_identities: [{ channel_id: origin.channel_id, platform_user_id: m.sender.platform_user_id, platform_display_name: 'First' }]
      }
    }
  }
}
describe.skipIf(!process.getuid)('original user Channel receipt before platform acknowledgment', () => {
  let dir: string, store: SystemChannelIntake, allowedOrigin: string
  const classify = vi.fn(async (_origin: SystemChannelOrigin, m: SystemChannelOriginal): Promise<SystemChannelDecision> => authorized(m))
  const handleControl = vi.fn(async () => true)
  const onAuthorized = vi.fn()
  const hooks = { requireCurrent(o: SystemChannelOrigin) { if (o.runtime_id !== allowedOrigin) throw Error('old origin') }, classify, handleControl, onAuthorized }
  const open = (a: SystemChannelAccount = account, o = origin) => store.accept({ origin: o, intake: { action: 'open', account: a } })
  const submit = (m: SystemChannelOriginal, a: SystemChannelAccount = account, o = origin) => store.accept({ origin: o, intake: { action: 'submit', account: a, original: m } })
  const dbPath = () => path.join(dir, 'system-channel-intake', 'messages.sqlite')
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'))
    allowedOrigin = origin.runtime_id
    onAuthorized.mockReset()
    classify.mockReset()
    classify.mockImplementation(async (_o, m) => authorized(m))
    handleControl.mockReset()
    handleControl.mockResolvedValue(true)
    dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'c-channel-store-'))
    store = new SystemChannelIntake(dir, limits, hooks)
  })
  afterEach(() => {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })
  it('accepts only an open current account, reads back concurrent duplicates, and preserves the original on edit/conflict', async () => {
    const m = message()
    await expect(submit(m)).rejects.toThrow()
    expect(await open()).toEqual({ state: 'ready' })
    const [a, b] = await Promise.all([submit(m), submit(m)])
    expect(a).toEqual(b)
    expect(a.state).toBe('accepted')
    expect(classify).toHaveBeenCalledTimes(1)
    const changed = await submit(message('42', 'other content'))
    expect(changed.state).toBe('conflict')
    expect(await submit(message('42', 'other content'))).toEqual(changed)
    expect((await submit({ ...m, kind: 'edit' })).state).toBe('conflict')
    expect(await submit(m)).toEqual(a)
    expect(classify).toHaveBeenCalledTimes(1)
    store.close()
    store = new SystemChannelIntake(dir, limits, hooks)
    await expect(submit(m)).rejects.toThrow()
    await open()
    expect(await submit(m)).toEqual(a)
    expect(classify).toHaveBeenCalledTimes(1)
  })
  it('keeps two authenticated accounts independent and rejects the retired runtime after rebinding', async () => {
    await open()
    const m = message()
    const first = await submit(m)
    const next = { ...origin, runtime_id: 'run-b' }, other = { platform_account_id: 'bot-B' }
    allowedOrigin = next.runtime_id
    await open(other, next)
    await expect(submit(m)).rejects.toThrow()
    await expect(submit(m, account, next)).rejects.toThrow()
    const second = await submit(m, other, next)
    expect(second.state).toBe('accepted')
    expect(second).not.toEqual(first)
  })
  it('emits the existing authorized observation only after first committed readback and tolerates a failed observer', async () => {
    await open()
    const observed: string[] = []
    onAuthorized.mockImplementation((_o, auth) => {
      const read = new Database(dbPath(),{readonly:true})
      try {
        const row = read.prepare("select phase from intake").get() as {phase:string}
        observed.push(row.phase + ':' + auth.friend.id)
      } finally { read.close() }
      throw Error('observer unavailable')
    })
    const m = message()
    const first = await submit(m)
    expect(first.state).toBe('accepted')
    expect(await submit(m)).toEqual(first)
    classify.mockResolvedValueOnce({state:'ignored'})
    await submit(message('ignore'))
    expect(observed).toEqual(['waiting:fA'])
  })
  it('retains the original denial across changed friendship and stores no denied body', async () => {
    await open()
    classify.mockResolvedValueOnce({ state: 'ignored' })
    const denied = message('17', 'do-not-store-this-body')
    const result = await submit(denied)
    expect(result.state).toBe('ignored')
    expect(await submit(denied)).toEqual(result)
    expect(classify).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(dbPath()).includes(Buffer.from('do-not-store-this-body'))).toBe(false)
  })
  it('does not acknowledge uncertain control actions, or repeat a control already attempted after restart', async () => {
    await open()
    classify.mockResolvedValue({ state: 'control' })
    handleControl.mockResolvedValueOnce(false)
    const m = message('15', '/apply')
    await expect(submit(m)).rejects.toThrow()
    store.close()
    store = new SystemChannelIntake(dir, limits, hooks)
    await open()
    await expect(submit(m)).rejects.toThrow()
    expect(handleControl).toHaveBeenCalledTimes(1)
    const fresh = message('16', '/apply')
    expect((await submit(fresh)).state).toBe('handled')
    expect((await submit(fresh)).state).toBe('handled')
    expect(handleControl).toHaveBeenCalledTimes(2)
  })
  it('readback rejects a write ignored by SQLite, stale originals, capacity overflow and file substitution', async () => {
    await open()
    const db = new Database(dbPath(), { fileMustExist: true })
    db.exec("CREATE TRIGGER no_write BEFORE INSERT ON intake BEGIN SELECT RAISE(IGNORE); END")
    await expect(submit(message())).rejects.toThrow()
    db.exec('DROP TRIGGER no_write')
    db.close()
    const old = message()
    old.message.platform_timestamp = new Date(Date.now() - limits.lifetimeMs).toISOString()
    await expect(submit(old)).rejects.toThrow()
    const fits = await submit(message())
    await expect(submit(message('large', 'x'.repeat(limits.bytes)))).rejects.toThrow()
    expect(await submit(message())).toEqual(fits)
    fs.renameSync(dbPath(), dbPath() + '.original')
    fs.writeFileSync(dbPath(), 'unrelated', { mode: 0o600 })
    await expect(submit(message())).rejects.toThrow()
  })
  it('keeps the original receipts and text private even when two instances receive identical platform IDs', async () => {
    const otherDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'c-channel-other-'))
    const other = new SystemChannelIntake(otherDir, limits, hooks)
    try {
      await open()
      await other.accept({ origin, intake: { action: 'open', account } })
      const first = await submit(message('42', 'first-private-original'))
      const second = await other.accept({ origin, intake: { action: 'submit', account, original: message('42', 'second-private-original') } })
      expect(first).not.toEqual(second)
      expect(fs.readFileSync(dbPath()).includes(Buffer.from('second-private-original'))).toBe(false)
      expect(fs.readFileSync(path.join(otherDir, 'system-channel-intake', 'messages.sqlite')).includes(Buffer.from('first-private-original'))).toBe(false)
    } finally {
      other.close()
      fs.rmSync(otherDir, { recursive: true, force: true })
    }
  })
  it('stores only a dedup marker for an already attempted control, with no original body or unused transport URL', async () => {
    await open()
    classify.mockResolvedValue({ state: 'control' })
    handleControl.mockResolvedValue(false)
    const request = message('control', '/apply')
    request.message.content.media_url = 'https://example.invalid/private-original-query'
    await expect(submit(request)).rejects.toThrow()
    expect(fs.readFileSync(dbPath()).includes(Buffer.from('private-original-query'))).toBe(false)
  })
  it('revocation during classification cannot create or acknowledge a waiting message', async () => {
    await open()
    let proceed!: () => void
    const started = Promise.withResolvers<void>()
    classify.mockImplementationOnce(async (_o, m) => {
      started.resolve()
      await new Promise<void>(r => { proceed = r })
      return authorized(m)
    })
    const pending = submit(message())
    await started.promise
    allowedOrigin = 'other-run'
    proceed()
    await expect(pending).rejects.toThrow()
    const db = new Database(dbPath(), { readonly: true })
    expect(db.prepare('select count(*) as n from intake').get()).toEqual({ n: 0 })
    db.close()
  })
  it('durably marks original handoff before sending and after restart only reads a lost receipt', async () => {
    await open()
    const received = await submit(message())
    if (received.state === 'ready') throw Error('expected receipt')
    const id = received.receipt_id
    expect(store.pendingWork().map(w => w.id)).toEqual([id])
    const attempt = await store.beginHandoff(id, { action: 'submit' }, () => true)
    expect(attempt?.params.authorized.friend.id).toBe('fA')
    store.close()
    store = new SystemChannelIntake(dir, limits, hooks)
    await open()
    const work = store.pendingWork()
    expect(work[0].phase).toBe('attempted')
    expect(await store.beginHandoff(id, { action: 'submit' }, () => true)).toBeUndefined()
    store.observe(work[0].ref, { state: 'unconfirmed' })
    expect(store.pendingWork()[0].phase).toBe('attempted')
    expect(() => store.observe({ ...work[0].ref, session_id: 'other' }, { state: 'recorded' })).toThrow()
    store.observe(work[0].ref, { state: 'recorded' })
    expect(store.pendingWork()).toHaveLength(0)
  })
  it('only a proved refusal of the original append releases it to become a new task, and an old reply cannot undo a new attempt', async () => {
    await open()
    const received = await submit(message())
    if (received.state === 'ready') throw Error('expected receipt')
    const id = received.receipt_id
    const old = await store.beginHandoff(id, { action: 'append', turn_id: 'original-active-turn' }, () => true)
    expect(old).toBeDefined()
    store.finishHandoff(old!, { state: 'not_accepting' })
    expect(store.pendingWork()[0].phase).toBe('waiting')
    expect(await store.beginHandoff(id, { action: 'submit' }, () => false)).toBeUndefined()
    const replacement = await store.beginHandoff(id, { action: 'submit' }, () => true)
    expect(() => store.finishHandoff(old!, { state: 'not_accepting' })).toThrow()
    store.finishHandoff(replacement!, { state: 'enqueued' })
    expect(store.pendingWork()[0].phase).toBe('enqueued')
    expect(await store.beginHandoff(id, { action: 'submit' }, () => true)).toBeUndefined()
  })
  it('reauthorizes before handoff and holds work from a retired binding even if the former account later returns', async () => {
    await open()
    const received = await submit(message())
    if (received.state === 'ready') throw Error('expected receipt')
    classify.mockResolvedValueOnce({ state: 'ignored' })
    expect(await store.beginHandoff(received.receipt_id, { action: 'submit' }, () => true)).toBeUndefined()
    expect(store.pendingWork()).toHaveLength(0)
    await submit(message('35'))
    expect(store.pendingWork()).toHaveLength(1)
    allowedOrigin = 'run-other'
    await open({ platform_account_id: 'bot-B' }, { ...origin, runtime_id: allowedOrigin })
    allowedOrigin = 'new-original'
    await open(account, { ...origin, runtime_id: allowedOrigin })
    expect(store.pendingWork()).toHaveLength(0)
  })
  it('retires only never-sent originals of an explicitly disabled authenticated account, preserving unknown attempts and ordinary restarts', async () => {
    await open()
    await submit(message('waiting'))
    const sent = await submit(message('attempted'))
    if (sent.state !== 'accepted') throw Error('expected receipt')
    await store.beginHandoff(sent.receipt_id, { action: 'submit' }, () => true)
    expect(store.retire(origin, { platform_account_id: 'somebody-else' })).toBe(false)
    expect(store.retire({ ...origin, runtime_id: 'late' }, account)).toBe(false)
    store.revoke(origin)
    expect(store.pendingWork().map(x => x.phase)).toEqual(['attempted'])
    await open()
    expect(store.pendingWork().map(x => x.phase)).toEqual(['waiting', 'attempted'])
    expect(store.retire(origin, account)).toBe(true)
    await open()
    expect(store.pendingWork().map(x => x.phase)).toEqual(['attempted'])
  })
  it('retains uncertain attempts beyond the ordinary window and only retires proved terminal records after their retention period', async () => {
    await open()
    const gone = message('gone')
    classify.mockResolvedValueOnce({ state: 'ignored' })
    await submit(gone)
    const waiting = await submit(message('pending'))
    if (waiting.state === 'ready') throw Error('expected receipt')
    await store.beginHandoff(waiting.receipt_id, { action: 'submit' }, () => true)
    vi.setSystemTime(new Date(Date.now() + limits.lifetimeMs + 1))
    expect(store.pendingWork().map(r => r.phase)).toEqual(['attempted'])
    await expect(submit(gone)).rejects.toThrow('过期')
    const check = new Database(dbPath(), { readonly: true })
    expect(check.prepare('select count(*) n from intake').get()).toEqual({ n: 1 })
    check.close()
  })
  it('verifies the Feishu resource against its original authenticated app, Bot, tenant and chat without retaining its download key', async () => {
    const o = { ...origin, implementation_id: 'channel-feishu' }
    const a = { platform_service_id: 'feishu', platform_account_id: 'app', platform_bot_id: 'bot' }
    await open(a, o)
    const m = message('om_file')
    m.platform_tenant_id = 'tenant'
    const key = 'private-platform-resource'
    const id = systemChannelAttachmentId(a, 'tenant', 'chat', 'om_file', key)
    m.attachment_ids = [id]
    m.message.content = { type: 'file', filename: 'report.txt', handle: 'fm_1a2b3c4d5e6f' }
    const cd = path.join(dir, 'channels', origin.channel_id)
    fs.mkdirSync(cd, { recursive: true, mode: 0o700 })
    const creds = { ...a, platform_tenant_id:'tenant', platform_session_id:'chat', platform_message_id:'om_file', file_key:key, file_unique_id:id }
    const write = (patch = {}) => fs.writeFileSync(path.join(cd, 'media-handles.json'), JSON.stringify({
      fm_1a2b3c4d5e6f: { kind:'file', session_id:'my-session', credential: { ...creds, ...patch } }
    }),{mode:0o600})
    for (const wrong of [{platform_service_id:'lark'},{platform_bot_id:'other'},{platform_tenant_id:'other'},{file_key:'different'}]) {
      write(wrong)
      await expect(submit(m,a,o)).rejects.toThrow('report.txt')
    }
    write()
    expect((await submit(m,a,o)).state).toBe('accepted')
    expect(fs.readFileSync(dbPath()).includes(Buffer.from(key))).toBe(false)
  })
  it.each(['image', 'file'] as const)('核回微信 %s 私有句柄内登记的原 Connector、Puppet、登录账号、会话及数据库编号', async kind => {
    const o = { ...origin, implementation_id: 'channel-wechat' }
    const a = { platform_service_id: 'a'.repeat(64), platform_account_id: 'wxid_self', platform_bot_id: 'puppet' }
    await open(a, o)
    const file = message('db-file'), handle = 'fm_1a2b3c4d5e6f'
    const id = systemChannelAttachmentId(a, '', 'chat', 'db-file', kind + ':db-file')
    file.attachment_ids = [id]
    const name = kind === 'file' ? 'report.txt' : '图片附件'
    file.message.content = kind === 'file' ? { type: kind, filename: name, handle } : { type: kind, image_quality: 'thumbnail', handle }
    const cd = path.join(dir, 'channels', o.channel_id)
    fs.mkdirSync(cd, { recursive: true, mode: 0o700 })
    const credential = {
      ...a, platform_message_id: 'db-file', platform_session_id: 'chat', message_id: 'db-file', file_unique_id: id,
      platform_sender_id: file.message.sender.platform_user_id, platform_timestamp: file.message.platform_timestamp
    }
    const write = (change = {}) => fs.writeFileSync(path.join(cd, 'media-handles.json'), JSON.stringify({
      [handle]: { kind, session_id: 'my-session', credential: { ...credential, ...change } }
    }), { mode: 0o600 })
    for (const wrong of [{ platform_service_id: 'b'.repeat(64) }, { platform_bot_id: 'other' }, { platform_account_id: 'other' },
    { platform_session_id: 'next' }, { message_id: 'other-db-id' }, { file_unique_id: 'replacement' },
    { platform_sender_id: 'other' }, { platform_timestamp: '2026-12-15T00:00:00Z' }]) {
      write(wrong)
      await expect(submit(file, a, o)).rejects.toThrow(name)
    }
    write()
    expect((await submit(file, a, o)).state).toBe('accepted')
    expect(fs.readFileSync(dbPath()).includes(Buffer.from('media-handles.json'))).toBe(false)
  })
  it('verifies persisted Telegram attachments in the original account and never stores downloaded credentials or remote URLs', async () => {
    await open()
    const channelDir = path.join(dir, 'channels', origin.channel_id)
    fs.mkdirSync(channelDir, { recursive: true, mode: 0o700 })
    const file = message('f1'), handle = 'fm_1a2b3c4d5e6f'
    file.attachment_ids = ['stable-file']
    file.message.content = { type: 'file', handle, filename: 'report.txt' }
    await expect(submit(file)).rejects.toThrow('report.txt')
    const mapping = {
      kind: 'file', session_id: 'my-session', credential: {
        file_id: 'private-download-secret', file_unique_id: 'stable-file',
        platform_account_id: account.platform_account_id, platform_session_id: 'chat', platform_message_id: 'f1'
      }
    }
    const index = path.join(channelDir, 'media-handles.json')
    fs.writeFileSync(index, JSON.stringify({ [handle]: { ...mapping, credential: { ...mapping.credential, platform_account_id: 'other' } } }), { mode: 0o600 })
    await expect(submit(file)).rejects.toThrow('report.txt')
    fs.writeFileSync(index, JSON.stringify({ [handle]: mapping }))
    fs.chmodSync(index, 0o644)
    await expect(submit(file)).rejects.toThrow('report.txt')
    fs.chmodSync(index, 0o600)
    expect((await submit(file)).state).toBe('accepted')
    const photo = message('img')
    photo.attachment_ids = ['stable-photo']
    photo.message.content = { type: 'image', media_url: 'https://example.invalid/x?token=private-query-secret' }
    await expect(submit(photo)).rejects.toThrow()
    const media = path.join(channelDir, 'media')
    fs.mkdirSync(media, { mode: 0o700 })
    photo.message.content.media_url = path.join(media, 'stable-photo.jpg')
    fs.writeFileSync(photo.message.content.media_url, 'fixture', { mode: 0o600 })
    const receipt = await submit(photo)
    if (receipt.state !== 'accepted') throw Error('expected original photo receipt')
    fs.writeFileSync(photo.message.content.media_url, 'changed')
    expect(await store.beginHandoff(receipt.receipt_id, { action: 'submit' }, () => true)).toBeUndefined()
    const check = new Database(dbPath(), { readonly: true })
    try {
      expect(check.prepare('select phase,reason from intake where id=?').get(receipt.receipt_id))
        .toEqual({ phase: 'terminal', reason: 'attachment_unavailable' })
    } finally { check.close() }
    expect(await store.attachmentFailures(origin, account)).toEqual([{
      receipt_id: receipt.receipt_id, platform_message_id: 'img', reason: 'attachment_unavailable', filenames: ['图片附件']
    }])
    await expect(store.attachmentFailures(origin,{platform_account_id:'another-account'})).rejects.toThrow()
    await expect(store.attachmentFailures({...origin, runtime_id:'retired'}, account)).rejects.toThrow()
    const bytes = fs.readFileSync(dbPath())
    for (const secret of ['private-download-secret', 'private-query-secret']) expect(bytes.includes(Buffer.from(secret))).toBe(false)
  })
})
