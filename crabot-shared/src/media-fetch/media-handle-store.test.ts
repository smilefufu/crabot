import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MediaHandleStore } from './media-handle-store.js'

function mkdtemp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mhs-test-'))
}

test('verified system media cannot acknowledge an in-memory handle or overwrite unreadable originals', async t => {
  const dir = mkdtemp()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'media-handles.json')
  fs.writeFileSync(file, '{bad', {mode:0o600})
  const store = new MediaHandleStore(dir, true)
  await assert.rejects(store.init())
  assert.equal(fs.readFileSync(file,'utf8'),'{bad')
  fs.unlinkSync(file)
  await store.init()
  fs.mkdirSync(file)
  await assert.rejects(store.put({kind:'file',session_id:'one',credential:{file_unique_id:'original'}}))
  assert.equal(fs.readdirSync(dir).length,1)
})

test('verified media survives overlapping saves, reopens the same scoped original, and keeps the peer session separate', async t => {
  const dir = mkdtemp()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new MediaHandleStore(dir, true)
  await store.init()
  const items = Array.from({length:10},(_,i)=>({kind:'file' as const,session_id:'chat-a',credential:{id:String(i)}}))
  const handles = await Promise.all(items.map(rec=>store.put(rec)))
  await store.markDownloaded(handles[0],'/fixture/user-file')
  assert.equal(await store.put(items[0]),handles[0])
  const other = await store.put({...items[0],session_id:'chat-b'})
  assert.notEqual(other,handles[0])
  const reopened=new MediaHandleStore(dir,true)
  await reopened.init()
  for (const [i,handle] of handles.entries()) {
    assert.deepEqual(reopened.get(handle)?.credential,items[i].credential)
    assert.equal(reopened.get(handle)?.session_id,'chat-a')
  }
  assert.equal(reopened.get(other)?.session_id,'chat-b')
  assert.equal(fs.statSync(path.join(dir,'media-handles.json')).mode & 0o777,0o600)
})

test('put 返回 fm_ 前缀的 12 位 hex handle', async () => {
  const store = new MediaHandleStore(mkdtemp())
  const handle = await store.put({ kind: 'image', credential: { url: 'https://example.com/img.png' } })
  assert.match(handle, /^fm_[0-9a-f]{12}$/)
})

test('get 取回与 credential 相符的 record', async () => {
  const store = new MediaHandleStore(mkdtemp())
  const credential = { platform_message_id: 'msg_001', file_key: 'fk_abc' }
  const handle = await store.put({ kind: 'file', filename: 'report.pdf', credential })
  const rec = store.get(handle)
  assert.ok(rec)
  assert.equal(rec.kind, 'file')
  assert.equal(rec.filename, 'report.pdf')
  assert.deepEqual(rec.credential, credential)
})

test('markDownloaded 写入 downloaded_file_path', async () => {
  const dir = mkdtemp()
  const store = new MediaHandleStore(dir)
  const handle = await store.put({ kind: 'image', credential: {} })
  const filePath = path.join(dir, 'img.jpg')
  await store.markDownloaded(handle, filePath)
  const rec = store.get(handle)
  assert.ok(rec)
  assert.equal(rec.downloaded_file_path, filePath)
})

test('setSessionId 写入 session_id', async () => {
  const store = new MediaHandleStore(mkdtemp())
  const handle = await store.put({ kind: 'file', credential: {} })
  await store.setSessionId(handle, 'sess_xyz')
  const rec = store.get(handle)
  assert.ok(rec)
  assert.equal(rec.session_id, 'sess_xyz')
})

test('init 从磁盘恢复 records', async () => {
  const dir = mkdtemp()
  const store1 = new MediaHandleStore(dir)
  const cred = { file_id: 'tg_12345' }
  const handle = await store1.put({ kind: 'file', credential: cred })

  const store2 = new MediaHandleStore(dir)
  await store2.init()
  const rec = store2.get(handle)
  assert.ok(rec)
  assert.deepEqual(rec.credential, cred)
})

test('未知 handle 的 get 返回 undefined', () => {
  const store = new MediaHandleStore(mkdtemp())
  assert.equal(store.get('fm_nonexistent'), undefined)
})

test('未知 handle 的 markDownloaded 静默 no-op', async () => {
  const store = new MediaHandleStore(mkdtemp())
  // 不应抛错
  await store.markDownloaded('fm_nonexistent', '/some/path')
})

test('未知 handle 的 setSessionId 静默 no-op', async () => {
  const store = new MediaHandleStore(mkdtemp())
  // 不应抛错
  await store.setSessionId('fm_nonexistent', 'sess_abc')
})

test('findByCredential 按 credential 找到已有 handle', async () => {
  const store = new MediaHandleStore(mkdtemp())
  const credA = { platform_message_id: 'msg_001', file_key: 'fk_abc' }
  const credB = { platform_message_id: 'msg_002', file_key: 'fk_xyz' }
  const handleA = await store.put({ kind: 'file', credential: credA })
  await store.put({ kind: 'file', credential: credB })

  const found = store.findByCredential({ platform_message_id: 'msg_001', file_key: 'fk_abc' })
  assert.equal(found, handleA)
})

test('findByCredential 不存在的 credential 返回 undefined', () => {
  const store = new MediaHandleStore(mkdtemp())
  assert.equal(store.findByCredential({ platform_message_id: 'msg_999', file_key: 'noexist' }), undefined)
})

test('findByCredential 空 store 返回 undefined', () => {
  const store = new MediaHandleStore(mkdtemp())
  assert.equal(store.findByCredential({ anything: 'x' }), undefined)
})

test('findByCredential 部分匹配不命中', async () => {
  const store = new MediaHandleStore(mkdtemp())
  await store.put({ kind: 'file', credential: { platform_message_id: 'msg_001', file_key: 'fk_abc' } })
  // 只提供 platform_message_id 不提供 file_key → 不匹配
  assert.equal(store.findByCredential({ platform_message_id: 'msg_001' }), undefined)
  // 多一个字段也不匹配
  assert.equal(store.findByCredential({ platform_message_id: 'msg_001', file_key: 'fk_abc', extra: 'x' }), undefined)
})

test('findByCredential 忽略顺序差异', async () => {
  const store = new MediaHandleStore(mkdtemp())
  const handle = await store.put({ kind: 'file', credential: { file_key: 'fk_abc', platform_message_id: 'msg_001' } })
  // 查询时顺序不同
  const found = store.findByCredential({ platform_message_id: 'msg_001', file_key: 'fk_abc' })
  assert.equal(found, handle)
})

test('update 合并 credential 与 size 并持久化', async () => {
  const dir = mkdtemp()
  const store = new MediaHandleStore(dir)
  const handle = await store.put({ kind: 'file', filename: 'a.pdf', session_id: 'sess_1', credential: { message_id: 'm1' } })

  await store.update(handle, { credential: { message_id: 'm1', url: 'http://cdn/a.pdf' }, size: 2048 })

  const rec = store.get(handle)
  assert.equal(rec?.credential['url'], 'http://cdn/a.pdf')
  assert.equal(rec?.credential['message_id'], 'm1')
  assert.equal(rec?.size, 2048)
  // 未动的字段保留
  assert.equal(rec?.filename, 'a.pdf')
  assert.equal(rec?.session_id, 'sess_1')

  // 持久化：新实例 init 后仍可见
  const store2 = new MediaHandleStore(dir)
  await store2.init()
  assert.equal(store2.get(handle)?.credential['url'], 'http://cdn/a.pdf')
})

test('update 未知 handle no-op 不抛错', async () => {
  const store = new MediaHandleStore(mkdtemp())
  await store.update('fm_nonexistent', { size: 1 })
})
