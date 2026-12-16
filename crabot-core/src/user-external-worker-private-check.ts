import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError, sha256CanonicalJson, type ConversationRequestSource } from 'crabot-shared'
import { parsePersonalExternalSourceResult, type PersonalExternalSourceCheck,
  type PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import type { RuntimeRpcCall } from 'crabot-shared/dist/runtime-rpc.js'

/** Supplied by the installation's original task reader, never by an Agent RPC. */
interface PermissionQuery {
  readonly method: 'resolve_request_permission_source' | 'resolve_principal_permissions'
  readonly params: unknown
  permits(result: unknown): boolean
}
export type OriginalWorkerPermissionRead = { readonly deadlineAt: number } & (PermissionQuery | { readonly sources: OriginalWorkerRequestSources })
type Kind = 'group' | 'friend'
type Subject<K extends Kind> = { readonly kind: K; readonly subject_id: string }
export type VerifyPersonalWorkerSource = (action: PersonalExternalSourceCheck['action'], permission: OriginalWorkerPermissionRead,
  signal: AbortSignal) => Promise<void>
interface OriginalPeers {
  child: object
  bearer: string
  adminPort: number
  current(): void
  readAdmin(call: RuntimeRpcCall, timeout: number): Promise<unknown>
  askAgent(check: PersonalExternalSourceCheck, timeout: number): Promise<unknown>
}
const denied = () => new RuntimeRpcError('FORBIDDEN', '原 Agent 与本人后台未能核实本次派工和当前权限。')

/** Scoped to the original session. Only a complete challenge can pin one of its original subjects. */
export class OriginalWorkerRequestSources {
  private readonly origin: ConversationRequestSource
  private readonly subjects = new Map<Kind, string>()
  private selected?: Kind

  constructor(origin: ConversationRequestSource, scope: 'group' | 'request',
    original: { group: Subject<'group'>; friend: Subject<'friend'> | null },
    private readonly permits: (kind: Kind, current: unknown) => boolean) {
    this.origin = structuredClone(origin)
    const group = origin.channel_id + '::' + origin.session_id
    if ((scope !== 'group' && scope !== 'request') || origin.session_type !== 'group'
      || !origin.channel_id || !origin.session_id || original.group.kind !== 'group' || original.group.subject_id !== group) throw denied()
    this.subjects.set('group', group)
    if (original.friend) {
      if (original.friend.kind !== 'friend' || !origin.sender_friend_id || original.friend.subject_id !== origin.sender_friend_id) throw denied()
      if (scope === 'request') this.subjects.set('friend', origin.sender_friend_id)
    }
  }

  match(call: RuntimeRpcCall): (PermissionQuery & { pin(): void }) | undefined {
    const method = 'resolve_request_permission_source'
    if (call.method !== method) return
    const kind = (call.params as {kind?: unknown} | null)?.kind
    if (kind !== 'group' && kind !== 'friend') return
    const subject = this.subjects.get(kind)
    if (!subject || (this.selected && this.selected !== kind)) return
    return {
      method, params: {kind, source: structuredClone(this.origin)},
      permits: reply => {
        const current = (reply as {source?: {kind?: unknown; subject_id?: unknown; is_master?: unknown}} | null)?.source
        return current?.kind === kind && current.subject_id === subject && typeof current.is_master === 'boolean'
          && (kind !== 'group' || !current.is_master) && this.permits(kind, current) === true
      },
      pin: () => {
        if (this.selected && this.selected !== kind) throw denied()
        this.selected = kind
      },
    }
  }
}

/** A sensitive reply can authorize only the one reverse check that observed it on the original private peers. */
export class PersonalExternalWorkerSourceChecks {
  private readonly pending = new Map<string, (child: object | undefined, call: RuntimeRpcCall) => Promise<unknown>>()

  read(id: string | undefined, child: object | undefined, call: RuntimeRpcCall): Promise<unknown> | undefined {
    return id === undefined ? undefined : this.pending.get(id)?.(child, call)
  }

  async verify(request: PersonalExternalWorkerRequest, action: PersonalExternalSourceCheck['action'],
    permission: OriginalWorkerPermissionRead, peers: OriginalPeers, signal: AbortSignal): Promise<void> {
    const challenge_id = randomUUID()
    const check = { action, challenge_id, request_sha256: sha256CanonicalJson(request) }
    if (!Number.isSafeInteger(permission.deadlineAt) || ('sources' in permission && 'method' in permission)) throw denied()
    const single = 'method' in permission
      ? { method: permission.method, params: structuredClone(permission.params), permits: (reply: unknown) => permission.permits(reply) } : undefined
    if (single && single.method !== 'resolve_request_permission_source' && single.method !== 'resolve_principal_permissions') throw denied()
    const deadline = Math.min(permission.deadlineAt, Date.now() + 3000)
    let reading = false, verified = false
    let pin: (() => void) | undefined
    const remaining = () => {
      peers.current()
      const timeLeft = deadline - Date.now()
      if (signal.aborted || !this.pending.has(challenge_id) || !Number.isSafeInteger(timeLeft) || timeLeft <= 0) throw denied()
      return timeLeft
    }
    this.pending.set(challenge_id, async (child, call) => {
      if (child !== peers.child || call.source !== 'crabot-agent' || call.target !== peers.adminPort
        || call.metadata?.authorizationBearer !== peers.bearer || reading) throw denied()
      const candidate = 'sources' in permission ? permission.sources.match(call) : undefined
      const query = candidate ?? single
      if (!query || call.method !== query.method || !isDeepStrictEqual(call.params, query.params)) throw denied()
      reading = true
      const result = await peers.readAdmin({ target: peers.adminPort, source: 'crabot-agent', method: query.method,
        params: query.params, metadata: { authorizationBearer: peers.bearer } }, remaining())
      remaining()
      if (query.permits(result) !== true) throw denied()
      pin = candidate?.pin
      verified = true
      return result
    })
    try {
      parsePersonalExternalSourceResult(check, await peers.askAgent(check, remaining()))
      remaining()
      if (!verified) throw denied()
      pin?.()
    } catch { throw denied() }
    finally { this.pending.delete(challenge_id) }
  }
}
