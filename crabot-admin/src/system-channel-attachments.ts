import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { systemChannelAttachmentId, type SystemChannelAccount, type SystemChannelOriginal, type SystemChannelOrigin } from 'crabot-shared/dist/system-channel-intake.js'

export type SystemChannelMediaProof =
  | { kind: 'handle'; id: string; handle: string }
  | { kind: 'file'; id: string; sha256: string; size: number }

export function systemChannelAttachmentNames(original: SystemChannelOriginal): string[] {
  const content = original.message.content
  const names = content.media?.length ? content.media.map(part => part.filename) : [content.filename]
  const fallback = content.type === 'image' ? '图片附件' : '文件附件'
  return names.map((name, index) => {
    // A transport URL, local path or control sequence is not a display filename.
    const leaf = typeof name === 'string' && !/[:?#\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name)
      ? basename(name.replace(/\\/g, '/')).trim().slice(0, 120) : ''
    return leaf && leaf !== '.' && leaf !== '..' ? leaf : names.length > 1 ? fallback + ' ' + (index + 1) : fallback
  })
}

/** Verify the ordinary channel's own retained reference. Only opaque IDs and verified file digests leave this function. */
export async function verifySystemChannelMedia(adminDir: string, origin: SystemChannelOrigin, account: SystemChannelAccount,
  original: SystemChannelOriginal, indexBytes: number): Promise<SystemChannelMediaProof[]> {
  const content = original.message.content
  const ids = original.attachment_ids ?? []
  if (!ids.length) {
    if (content.handle || content.file_path || content.media_url || content.media?.length) throw new Error('缺少原平台附件编号。请重新发送该附件。')
    return []
  }
  try {
    if (origin.channel_id !== basename(origin.channel_id) || ['.', '..'].includes(origin.channel_id)) throw new Error()
    const dir = join(adminDir, 'channels', origin.channel_id)
    const folder = await lstat(dir)
    if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o022) || await realpath(dir) !== dir) throw new Error()
    const proofs: SystemChannelMediaProof[] = []
    if (content.handle) {
      if (ids.length !== 1 || !['channel-telegram', 'channel-feishu', 'channel-wechat'].includes(origin.implementation_id) || !/^fm_[a-f0-9]{12}$/.test(content.handle)) throw new Error()
      const file = join(dir, 'media-handles.json')
      const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const before = await fd.stat()
        if (!before.isFile() || before.nlink !== 1 || before.uid !== folder.uid || (before.mode & 0o7777) !== 0o600 || before.size > indexBytes) throw new Error()
        const bytes = Buffer.alloc(before.size)
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) throw new Error()
          offset += bytesRead
        }
        const record = JSON.parse(bytes.toString('utf8'))[content.handle]
        const credential = record?.credential
        if (record?.kind !== content.type || record.session_id !== original.message.session.session_id || !credential
          || credential.file_unique_id !== ids[0] || credential.platform_account_id !== account.platform_account_id
          || credential.platform_session_id !== original.platform_session_id || credential.platform_message_id !== original.message.platform_message_id) throw new Error()
        if (origin.implementation_id === 'channel-telegram') {
          if (typeof credential.file_id !== 'string' || !credential.file_id) throw new Error()
        } else if (origin.implementation_id === 'channel-wechat') {
          if (!account.platform_bot_id || !/^[a-f0-9]{64}$/.test(account.platform_service_id ?? '') || original.platform_tenant_id !== undefined
            || credential.platform_bot_id !== account.platform_bot_id || credential.platform_service_id !== account.platform_service_id
            || credential.platform_sender_id !== original.message.sender.platform_user_id || credential.platform_timestamp !== original.message.platform_timestamp
            || credential.message_id !== original.message.platform_message_id || !['image', 'file'].includes(content.type)
            || systemChannelAttachmentId(account, '', original.platform_session_id, credential.message_id, content.type + ':' + credential.message_id) !== ids[0]) throw new Error()
        } else if (!original.platform_tenant_id || !account.platform_bot_id || !['feishu', 'lark'].includes(account.platform_service_id ?? '')
          || credential.platform_service_id !== account.platform_service_id || credential.platform_bot_id !== account.platform_bot_id
          || credential.platform_tenant_id !== original.platform_tenant_id || typeof credential.file_key !== 'string' || !credential.file_key
          || systemChannelAttachmentId(account, original.platform_tenant_id, original.platform_session_id,
            original.message.platform_message_id, credential.file_key) !== ids[0]) throw new Error()
        const after = await lstat(file)
        if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs) throw new Error()
        proofs.push({ kind: 'handle', id: ids[0], handle: content.handle })
      } finally { await fd.close() }
    }
    if (content.file_path && content.media_url && content.file_path !== content.media_url) throw new Error()
    const single = content.file_path || content.media_url
    if (content.media?.length && single && content.media[0].media_url !== single) throw new Error()
    const paths = content.media?.map(m => m.media_url) ?? (single ? [single] : [])
    if (paths.length !== ids.length && !(proofs.length && !paths.length)) throw new Error()
    for (const [i, file] of paths.entries()) {
      if (!isAbsolute(file) || dirname(file) !== join(dir, 'media') || await realpath(file) !== file) throw new Error()
      // Managed Telegram and Feishu cache the file under its verified platform resource identity.
      if (['channel-telegram', 'channel-feishu'].includes(origin.implementation_id) && basename(file) !== ids[i] && !basename(file).startsWith(ids[i] + '.')) throw new Error()
      const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const before = await fd.stat()
        if (!before.isFile() || before.nlink !== 1 || before.uid !== folder.uid || (before.mode & 0o022)) throw new Error()
        const expectedSize = content.media?.[i]?.size ?? (paths.length === 1 ? content.size : undefined)
        if (expectedSize !== undefined && before.size !== expectedSize) throw new Error()
        const hash = createHash('sha256')
        let bytes = 0
        for await (const chunk of fd.createReadStream({ autoClose: false, highWaterMark: 65536 })) {
          bytes += chunk.length
          if (bytes > before.size) throw new Error()
          hash.update(chunk)
        }
        await fd.sync()
        const containing = await open(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        try { await containing.sync() } finally { await containing.close() }
        const after = await lstat(file)
        if (bytes !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
          || before.ctimeMs !== after.ctimeMs || await realpath(file) !== file) throw new Error()
        proofs.push({ kind: 'file', id: ids[i], sha256: hash.digest('hex'), size: bytes })
      } finally { await fd.close() }
    }
    return proofs
  } catch {
    throw new Error('无法核实本人原附件「' + systemChannelAttachmentNames(original).join('、').slice(0, 240) + '」。请重新发送该附件。')
  }
}
