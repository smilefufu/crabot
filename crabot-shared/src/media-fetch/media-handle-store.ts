/**
 * MediaHandleStore — handle → 下载凭证 的持久化映射。
 *
 * 入站非图片文件登记一条映射；agent 用 handle 调 fetch_media 时凭此重新解析
 * credential 下载。本地文件被 GC 后仍可凭 handle 重下，故映射须独立于 data/media 持久化。
 */
import fs from 'node:fs/promises'
import { constants, type Stats } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { MediaHandleRecord } from './types.js'

export class MediaHandleStore {
  private readonly filePath: string
  private map: Map<string, MediaHandleRecord> = new Map()
  private writeTail = Promise.resolve()
  private directory?: Stats
  private savedFile?: Stats

  constructor(dataDir: string, private readonly durable = false) {
    this.filePath = path.join(dataDir, 'media-handles.json')
  }

  async init(): Promise<void> {
    if (this.durable) {
      const dir = await fs.lstat(path.dirname(this.filePath))
      if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o022)) throw new Error('请核对原渠道附件目录。')
      this.directory = dir
      this.savedFile = await this.inspectFile()
      if (!this.savedFile) return
    }
    try {
      const raw = JSON.parse(this.durable ? await this.readOriginal() : await fs.readFile(this.filePath, 'utf-8')) as Record<string, MediaHandleRecord>
      if (this.durable && (!raw || typeof raw !== 'object' || Array.isArray(raw)
        || !Object.entries(raw).every(([h, r]) => /^fm_[0-9a-f]{12}$/.test(h) && r && ['image','file'].includes(r.kind)
          && r.credential && typeof r.credential === 'object' && !Array.isArray(r.credential)))) throw new Error('原附件记录不可核实。')
      if (this.durable) await this.checkOriginal()
      this.map = new Map(Object.entries(raw))
    } catch (error) {
      if (this.durable) { this.directory = undefined; throw error }
      /* 首次启动无文件 */
    }
  }

  async put(rec: MediaHandleRecord): Promise<string> {
    const existing = this.durable ? [...this.map].find(([, item]) => item.session_id === rec.session_id
      && item.kind === rec.kind && this.credentialMatch(item.credential, rec.credential))?.[0] : undefined
    const handle = existing ?? `fm_${randomBytes(6).toString('hex')}`
    if (!existing) this.map = new Map(this.map).set(handle, rec)
    try {
      await this.persist()
    } catch (err) {
      if (this.durable) throw err
      // 落盘失败：handle 本次进程内有效（已在内存 map），但重启后丢失。
      // 不上抛——避免一条媒体消息因落盘问题被整体丢弃。
      console.warn('[MediaHandleStore] persist failed, handle will be lost on restart:', err)
    }
    return handle
  }

  get(handle: string): MediaHandleRecord | undefined {
    return this.map.get(handle)
  }

  /** 标记 handle 已下载，缓存本地路径。未知 handle 静默 no-op。落盘失败降级为告警。 */
  async markDownloaded(handle: string, filePath: string): Promise<void> {
    const rec = this.map.get(handle)
    if (!rec) return
    this.map = new Map(this.map).set(handle, { ...rec, downloaded_file_path: filePath })
    try {
      await this.persist()
    } catch (err) {
      console.warn('[MediaHandleStore] markDownloaded persist failed:', err)
    }
  }

  /**
   * 按 credential 查找已有 handle。遍历全表 O(n)，但 handle 总数通常在数百以内。
   * 返回第一个匹配的 handle，或 undefined。
   */
  findByCredential(credential: Record<string, unknown>): string | undefined {
    for (const [handle, rec] of this.map) {
      if (this.credentialMatch(rec.credential, credential)) return handle
    }
    return undefined
  }

  /** Internal lookup for on-demand requests that carry the original message ID instead of a download handle. */
  findBoundOriginal(kind: MediaHandleRecord['kind'], sessionId: string, originalId: string): MediaHandleRecord | undefined {
    if (!this.durable) return undefined
    let saved: MediaHandleRecord | undefined
    for (const record of this.map.values()) {
      if (record.kind !== kind || record.session_id !== sessionId || record.credential.file_unique_id !== originalId) continue
      if (saved) throw new Error('原渠道有多个不一致的附件登记。')
      saved = record
    }
    return saved
  }

  /** 补写 crabot session id（入站时 session 在 applyMediaContent 之后才解析，故分两步）。未知 handle no-op。 */
  async setSessionId(handle: string, sessionId: string): Promise<void> {
    const rec = this.map.get(handle)
    if (!rec) return
    this.map = new Map(this.map).set(handle, { ...rec, session_id: sessionId })
    try {
      await this.persist()
    } catch (err) {
      console.warn('[MediaHandleStore] setSessionId persist failed:', err)
    }
  }

  /** 渠道侧补写 credential / size（如 wechat 重查拿到迟到的 file_url 后回写）。未知 handle no-op。 */
  async update(handle: string, patch: Partial<Pick<MediaHandleRecord, 'credential' | 'size'>>): Promise<void> {
    const rec = this.map.get(handle)
    if (!rec) return
    this.map = new Map(this.map).set(handle, { ...rec, ...patch })
    try {
      await this.persist()
    } catch (err) {
      console.warn('[MediaHandleStore] update persist failed:', err)
    }
  }

  /** 比较两个 credential 是否逻辑相等（按 key-value 逐项相等，忽略顺序）。 */
  private credentialMatch(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
    const aKeys = Object.keys(a).sort()
    const bKeys = Object.keys(b).sort()
    if (aKeys.length !== bKeys.length) return false
    for (let i = 0; i < aKeys.length; i++) {
      if (aKeys[i] !== bKeys[i]) return false
      if (a[aKeys[i]] !== b[bKeys[i]]) return false
    }
    return true
  }

  private async inspectFile(): Promise<Stats | undefined> {
    try {
      const file = await fs.lstat(this.filePath)
      if (!file.isFile() || file.nlink !== 1 || file.uid !== this.directory?.uid || (file.mode & 0o022)) throw new Error('请核对原渠道附件记录。')
      return file
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
  }

  private async checkOriginal(): Promise<void> {
    const dir = await fs.lstat(path.dirname(this.filePath)), file = await this.inspectFile()
    if (!this.directory || dir.dev !== this.directory.dev || dir.ino !== this.directory.ino
      || dir.uid !== this.directory.uid || (dir.mode & 0o022)
      || file?.dev !== this.savedFile?.dev || file?.ino !== this.savedFile?.ino) throw new Error('原渠道附件位置已改变。')
  }

  private async readOriginal(): Promise<string> {
    const fd = await fs.open(this.filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const current = await fd.stat()
      if (current.dev !== this.savedFile?.dev || current.ino !== this.savedFile.ino) throw new Error('原渠道附件文件已改变。')
      return await fd.readFile('utf8')
    } finally { await fd.close() }
  }

  private persist(): Promise<void> {
    if (!this.durable) return this.writeSnapshot()
    // The next original writer sees the latest map even if an earlier write failed or completed late.
    const write = this.writeTail.then(() => this.writeSnapshot())
    this.writeTail = write.catch(() => {})
    return write
  }

  private async writeSnapshot(): Promise<void> {
    const bytes = JSON.stringify(Object.fromEntries(this.map), null, 2)
    const tmp = `${this.filePath}.${randomBytes(4).toString('hex')}.tmp`
    if (!this.durable) {
      await fs.writeFile(tmp, bytes, 'utf-8')
      await fs.rename(tmp, this.filePath)
      return
    }
    await this.checkOriginal()
    const fd = await fs.open(tmp, 'wx+', 0o600)
    let renamed = false
    try {
      await fd.writeFile(bytes)
      await fd.sync()
      const written = await fd.stat()
      await this.checkOriginal()
      await fs.rename(tmp, this.filePath)
      renamed = true
      this.savedFile = written
      const dir = await fs.open(path.dirname(this.filePath), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try { await dir.sync() } finally { await dir.close() }
      await this.checkOriginal()
      if (await this.readOriginal() !== bytes) throw new Error('无法核回原渠道附件记录。')
      await this.checkOriginal()
    } finally {
      await fd.close()
      if (!renamed) await fs.unlink(tmp).catch((error:NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
    }
  }
}
