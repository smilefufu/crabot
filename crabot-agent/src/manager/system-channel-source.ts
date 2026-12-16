import { sha256CanonicalJson } from 'crabot-shared/dist/canonical-json.js'
import type { SystemChannelReceiptRef } from 'crabot-shared/dist/system-channel-intake.js'
import type { ChannelMessage } from '../types.js'
import type { TimedWakeEnvelope } from './loop.js'
import type { ManagerSessionState } from './types.js'

/** Digests of an original accepted by the same Admin. Channel account and tenant stay out of model context. */
export interface ChannelInputSource {
  receipt: string
  conversation: string
  message: string
}

export function channelReceiptKey(ref: SystemChannelReceiptRef): string { return sha256CanonicalJson(ref) }

export function channelConversationKey(ref: SystemChannelReceiptRef): string {
  return sha256CanonicalJson([ref.channel_id, ref.account, ref.platform_tenant_id ?? null, ref.platform_session_id, ref.session_id, ref.thread_id ?? null])
}

export function channelInputSource(ref: SystemChannelReceiptRef, message: ChannelMessage): ChannelInputSource {
  return { receipt: channelReceiptKey(ref), conversation: channelConversationKey(ref), message: sha256CanonicalJson(message) }
}

/** Original unsourced messages keep their existing platform IDs. Protected originals deduplicate by their complete receipt. */
export function humanInputKey(envelope: TimedWakeEnvelope, index: number, message: ChannelMessage): string {
  const source = envelope.correlation?.system_channel_sources?.[index]
  if (!source) return 'id:' + message.platform_message_id
  if (!/^[0-9a-f]{64}$/.test(source.receipt) || !/^[0-9a-f]{64}$/.test(source.conversation)
    || source.message !== sha256CanonicalJson(message)) throw new Error('Original channel input does not match its source')
  return 'receipt:' + source.receipt + '/' + source.message
}

export function committedInputKeys(state: ManagerSessionState): Set<string> {
  return new Set([...(state.committedHumanMessageIds ?? []).map(id => 'id:' + id),
    ...(state.committedSystemChannelReceipts ?? []).map(digest => 'receipt:' + digest)])
}

export function storedInputKeys(keys: Set<string>): Pick<ManagerSessionState, 'committedHumanMessageIds' | 'committedSystemChannelReceipts'> {
  const ordinary: string[] = []
  const protectedReceipts: string[] = []
  for (const key of keys) {
    if (key.startsWith('receipt:')) protectedReceipts.push(key.slice(8))
    else ordinary.push(key.slice(3))
  }
  return {
    committedHumanMessageIds: ordinary,
    ...(protectedReceipts.length ? { committedSystemChannelReceipts: protectedReceipts.slice(-4096) } : {}),
  }
}
