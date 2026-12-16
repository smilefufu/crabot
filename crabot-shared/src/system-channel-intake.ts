import type { ModuleId, SessionId } from './base-protocol.js'
import { sha256CanonicalJson } from './canonical-json.js'
import type { ChannelMessage, Friend } from './channel-protocol.js'

export interface SystemChannelOrigin {
  channel_id: ModuleId
  implementation_id: ModuleId
  runtime_id: string
}
export interface SystemChannelAccount {
  platform_account_id: string
  platform_service_id?: string
  platform_tenant_id?: string
  platform_bot_id?: string
}
export interface SystemChannelOriginal {
  kind: 'original' | 'edit'
  platform_session_id: string
  platform_tenant_id?: string
  platform_text?: string
  attachment_ids?: string[]
  message: ChannelMessage
  crab_display_name?: string
  crab_self_handle?: string
}
export type SystemChannelIntakeParams =
  | { action: 'open'; account: SystemChannelAccount }
  | { action: 'submit'; account: SystemChannelAccount; original: SystemChannelOriginal }
export type SystemChannelIntakeResult =
  | { state: 'ready' }
  | { state: 'accepted' | 'ignored' | 'handled' | 'conflict'; receipt_id: string; original_sha256: string }
export interface AcceptSystemChannelIntakeParams {
  origin: SystemChannelOrigin
  intake: SystemChannelIntakeParams
}
export interface SystemChannelReceiptRef {
  receipt_id: string
  original_sha256: string
  channel_id: ModuleId
  account: SystemChannelAccount
  platform_tenant_id?: string
  platform_session_id: string
  session_id: SessionId
  platform_message_id: string
  thread_id?: string
}
export interface SystemChannelAuthorized {
  message: ChannelMessage
  friend: Friend
  crab_display_name?: string
  crab_self_handle?: string
}
export type SystemChannelHandoffParams =
  | { action: 'active' | 'read'; ref: SystemChannelReceiptRef }
  | { action: 'append'; ref: SystemChannelReceiptRef; turn_id: string; authorized: SystemChannelAuthorized }
  | { action: 'submit'; ref: SystemChannelReceiptRef; authorized: SystemChannelAuthorized }
export type SystemChannelHandoffResult =
  | { state: 'active'; turn_id: string }
  | { state: 'not_accepting' | 'enqueued' | 'recorded' | 'terminal' | 'unconfirmed' }

function fields(v: unknown, required: string[], optional: string[] = []): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
    && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
    && required.every(k => Object.hasOwn(v, k))
    && Object.keys(v).every(k => required.includes(k) || optional.includes(k))
}
function id(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && !/[\u0000-\u001f\u007f]/u.test(v)
}
function optionalIds(v: Record<string, unknown>, names: string[]): boolean {
  return names.every(k => !Object.hasOwn(v, k) || id(v[k]))
}
function optionalStrings(v: Record<string, unknown>, names: string[]): boolean {
  return names.every(k => !Object.hasOwn(v, k) || typeof v[k] === 'string')
}
function oneOf(v: unknown, values: string[]): boolean { return typeof v === 'string' && values.includes(v) }
function validSize(v: unknown): boolean { return Number.isSafeInteger(v) && Number(v) >= 0 }
function time(v: unknown): v is string { return typeof v === 'string' && Number.isFinite(Date.parse(v)) }
function account(v: unknown): v is SystemChannelAccount {
  const optional = ['platform_service_id', 'platform_tenant_id', 'platform_bot_id']
  return fields(v, ['platform_account_id'], optional) && id(v.platform_account_id) && optionalIds(v, optional)
}
function content(v: unknown): boolean {
  const strings = ['text', 'media_url', 'file_path', 'filename', 'mime_type', 'handle']
  return fields(v, ['type'], [...strings, 'size', 'status', 'image_quality', 'media'])
    && oneOf(v.type, ['text', 'image', 'file']) && optionalStrings(v, strings)
    && (!Object.hasOwn(v, 'size') || validSize(v.size))
    && (!Object.hasOwn(v, 'status') || oneOf(v.status, ['ready', 'not_fetched', 'fetching', 'failed']))
    && (!Object.hasOwn(v, 'image_quality') || oneOf(v.image_quality, ['thumbnail', 'hd', 'unknown']))
    && (!Object.hasOwn(v, 'media') || (Array.isArray(v.media) && v.media.every(m =>
      fields(m, ['media_url', 'mime_type'], ['filename', 'size']) && typeof m.media_url === 'string'
      && typeof m.mime_type === 'string' && optionalStrings(m, ['filename']) && (!Object.hasOwn(m, 'size') || validSize(m.size)))))
}
function message(v: unknown, authorized: boolean): v is ChannelMessage {
  if (!fields(v, ['platform_message_id', 'session', 'sender', 'content', 'features', 'platform_timestamp'])) return false
  const session = v.session, sender = v.sender, f = v.features
  const references = ['quote_message_id', 'reply_to_message_id', 'thread_id']
  return id(v.platform_message_id) && time(v.platform_timestamp) && content(v.content)
    && fields(session, ['channel_id', 'session_id', 'type']) && id(session.channel_id) && id(session.session_id)
    && (session.type === 'private' || session.type === 'group')
    && fields(sender, ['platform_user_id', 'platform_display_name'], authorized ? ['friend_id'] : [])
    && id(sender.platform_user_id) && typeof sender.platform_display_name === 'string' && optionalIds(sender, ['friend_id'])
    && fields(f, ['is_mention_crab'], ['mentions', ...references]) && typeof f.is_mention_crab === 'boolean'
    && optionalIds(f, references) && (!Object.hasOwn(f, 'mentions') || (Array.isArray(f.mentions)
      && f.mentions.every(m => fields(m, ['friend_id', 'platform_user_id']) && typeof m.friend_id === 'string' && id(m.platform_user_id))))
}
/** Telegram decorates replies for display; remove only the sender label and time in its actual quote header. */
function quotedBody(message: ChannelMessage, raw: string): string | undefined {
  const text = message.content.text ?? ''
  const header = /^> \[引用 [^\r\n]+ [0-2]\d:[0-5]\d msg_id=(\d+)\] /u.exec(text)
  if (!header || header[1] !== message.features.reply_to_message_id || !text.endsWith('\n\n' + raw)) return undefined
  const end = text.length - raw.length - 2
  return end < header[0].length ? undefined : text.slice(header[0].length, end)
}
function original(v: unknown): v is SystemChannelOriginal {
  if (!fields(v, ['kind', 'platform_session_id', 'message'],
    ['platform_tenant_id', 'platform_text', 'attachment_ids', 'crab_display_name', 'crab_self_handle'])
    || (v.kind !== 'original' && v.kind !== 'edit') || !id(v.platform_session_id) || !optionalIds(v, ['platform_tenant_id'])
    || !optionalStrings(v, ['platform_text', 'crab_display_name', 'crab_self_handle']) || !message(v.message, false)) return false
  if (typeof v.platform_text === 'string' && v.message.content.text !== v.platform_text
    && quotedBody(v.message, v.platform_text) === undefined) return false
  const mediaCount = v.message.content.media?.length || (v.message.content.type === 'text' ? 0 : 1)
  if (!mediaCount) return !Object.hasOwn(v, 'attachment_ids')
  return Array.isArray(v.attachment_ids) && v.attachment_ids.length === mediaCount && v.attachment_ids.every(id)
}
export function isSystemChannelIntakeParams(v: unknown): v is SystemChannelIntakeParams {
  if (!fields(v, ['action', 'account'], ['original'])) return false
  if (v.action === 'open') return fields(v, ['action', 'account']) && account(v.account)
  return v.action === 'submit' && fields(v, ['action', 'account', 'original']) && account(v.account) && original(v.original)
    && (!v.account.platform_tenant_id || !v.original.platform_tenant_id || v.account.platform_tenant_id === v.original.platform_tenant_id)
}
export function isAcceptSystemChannelIntakeParams(v: unknown): v is AcceptSystemChannelIntakeParams {
  return fields(v, ['origin', 'intake']) && fields(v.origin, ['channel_id', 'implementation_id', 'runtime_id'])
    && id(v.origin.channel_id) && id(v.origin.implementation_id) && id(v.origin.runtime_id) && isSystemChannelIntakeParams(v.intake)
    && (v.intake.action === 'open' || v.intake.original.message.session.channel_id === v.origin.channel_id)
}

/** Opaque identity for a resource whose platform download key remains inside its authenticated channel. */
export function systemChannelAttachmentId(account: SystemChannelAccount, tenant: string, chat: string, messageId: string, resource: string): string {
  return sha256CanonicalJson([account, tenant, chat, messageId, resource])
}

/** Hash the authenticated platform facts; display prefixes, newly fetched paths and transport IDs may change. */
export function systemChannelOriginalSha256(account: SystemChannelAccount, original: SystemChannelOriginal): string {
  const { message: { session, sender, content, features, platform_message_id, platform_timestamp } } = original
  return sha256CanonicalJson({
    account, kind: original.kind, platform_tenant_id: original.platform_tenant_id ?? null,
    platform_session_id: original.platform_session_id, channel_id: session.channel_id, session_type: session.type,
    platform_message_id, platform_timestamp, sender_id: sender.platform_user_id, type: content.type,
    text: original.platform_text ?? content.text ?? '', quoted_text: original.platform_text === undefined
      ? null : quotedBody(original.message, original.platform_text) ?? null,
    filename: content.filename ?? null, mime_type: content.mime_type ?? null,
    size: content.size ?? null, attachment_ids: original.attachment_ids ?? [], is_mention_crab: features.is_mention_crab,
    mentions: features.mentions?.map(m => m.platform_user_id) ?? [], thread_id: features.thread_id ?? null,
    quote_message_id: features.quote_message_id ?? null, reply_to_message_id: features.reply_to_message_id ?? null,
  })
}
export function isSystemChannelIntakeResult(v: unknown, params: SystemChannelIntakeParams): v is SystemChannelIntakeResult {
  if (params.action === 'open') return fields(v, ['state']) && v.state === 'ready'
  return fields(v, ['state', 'receipt_id', 'original_sha256']) && id(v.receipt_id)
    && oneOf(v.state, ['accepted', 'ignored', 'handled', 'conflict'])
    && v.original_sha256 === systemChannelOriginalSha256(params.account, params.original)
}
function receipt(v: unknown): v is SystemChannelReceiptRef {
  return fields(v, ['receipt_id', 'original_sha256', 'channel_id', 'account', 'platform_session_id', 'session_id', 'platform_message_id'],
    ['platform_tenant_id', 'thread_id']) && id(v.receipt_id) && id(v.channel_id) && account(v.account) && id(v.platform_session_id)
    && id(v.session_id) && id(v.platform_message_id) && optionalIds(v, ['platform_tenant_id', 'thread_id'])
    && (!v.account.platform_tenant_id || !v.platform_tenant_id || v.account.platform_tenant_id === v.platform_tenant_id)
    && typeof v.original_sha256 === 'string' && /^[a-f0-9]{64}$/.test(v.original_sha256)
}
function authorized(v: unknown, ref: SystemChannelReceiptRef): v is SystemChannelAuthorized {
  if (!fields(v, ['message', 'friend'], ['crab_display_name', 'crab_self_handle']) || !message(v.message, true)
    || !optionalStrings(v, ['crab_display_name', 'crab_self_handle'])) return false
  const { session, sender, features, platform_message_id } = v.message
  const f = v.friend
  if (session.channel_id !== ref.channel_id || session.session_id !== ref.session_id || platform_message_id !== ref.platform_message_id
    || features.thread_id !== ref.thread_id || !fields(f, ['id', 'display_name', 'permission', 'channel_identities', 'created_at', 'updated_at'],
      ['permission_template_id']) || !id(f.id) || typeof f.display_name !== 'string' || !oneOf(f.permission, ['normal', 'master'])
    || !time(f.created_at) || !time(f.updated_at) || !optionalIds(f, ['permission_template_id']) || !Array.isArray(f.channel_identities)
    || !f.channel_identities.every(i => fields(i, ['channel_id', 'platform_user_id', 'platform_display_name'])
      && id(i.channel_id) && id(i.platform_user_id) && typeof i.platform_display_name === 'string')
    || !f.channel_identities.some(i => i.channel_id === ref.channel_id && i.platform_user_id === sender.platform_user_id)) return false
  if (sender.friend_id) return sender.friend_id === f.id
  return session.type === 'group' && f.permission === 'normal' && f.id === 'guest:' + ref.channel_id + ':' + sender.platform_user_id
}
export function isSystemChannelHandoffParams(v: unknown): v is SystemChannelHandoffParams {
  if (!fields(v, ['action', 'ref'], ['authorized', 'turn_id'])) return false
  if (v.action === 'active' || v.action === 'read') return fields(v, ['action', 'ref']) && receipt(v.ref)
  if (v.action !== 'append' && v.action !== 'submit') return false
  return fields(v, ['action', 'ref', 'authorized', ...(v.action === 'append' ? ['turn_id'] : [])])
    && (v.action !== 'append' || id(v.turn_id)) && receipt(v.ref) && authorized(v.authorized, v.ref)
}
export function isSystemChannelHandoffResult(v: unknown, params: SystemChannelHandoffParams): v is SystemChannelHandoffResult {
  if (params.action === 'active' && fields(v, ['state', 'turn_id'])) return v.state === 'active' && id(v.turn_id)
  if (!fields(v, ['state'])) return false
  if (v.state === 'unconfirmed') return true
  if (params.action === 'active') return v.state === 'not_accepting'
  if (params.action === 'read') return v.state === 'recorded' || v.state === 'terminal'
  return v.state === 'enqueued' || v.state === 'recorded' || v.state === 'terminal'
    || (params.action === 'append' && v.state === 'not_accepting')
}
