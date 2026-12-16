import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError, sha256CanonicalJson } from 'crabot-shared'
import { parsePersonalExternalSourceResult, type PersonalExternalSourceCheck,
  type PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import type { RuntimeRpcCall } from 'crabot-shared/dist/runtime-rpc.js'

/** Supplied by the installation's original task reader, never by an Agent RPC. */
export interface OriginalWorkerPermissionRead {
  readonly method: 'resolve_request_permission_source' | 'resolve_principal_permissions'
  readonly params: unknown
  readonly deadlineAt: number
  permits(result: unknown): boolean
}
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
    const { method } = permission
    if ((method !== 'resolve_request_permission_source' && method !== 'resolve_principal_permissions')
      || !Number.isSafeInteger(permission.deadlineAt)) throw denied()
    const expectedParams = structuredClone(permission.params)
    const deadline = Math.min(permission.deadlineAt, Date.now() + 3000)
    let reading = false, verified = false
    const remaining = () => {
      peers.current()
      const timeLeft = deadline - Date.now()
      if (signal.aborted || !this.pending.has(challenge_id) || !Number.isSafeInteger(timeLeft) || timeLeft <= 0) throw denied()
      return timeLeft
    }
    this.pending.set(challenge_id, async (child, call) => {
      if (child !== peers.child || call.source !== 'crabot-agent' || call.target !== peers.adminPort
        || call.method !== method || call.metadata?.authorizationBearer !== peers.bearer || reading
        || !isDeepStrictEqual(call.params, expectedParams)) throw denied()
      reading = true
      const result = await peers.readAdmin({ target: peers.adminPort, source: 'crabot-agent', method,
        params: expectedParams, metadata: { authorizationBearer: peers.bearer } }, remaining())
      remaining()
      if (permission.permits(result) !== true) throw denied()
      verified = true
      return result
    })
    try {
      parsePersonalExternalSourceResult(check, await peers.askAgent(check, remaining()))
      remaining()
      if (!verified) throw denied()
    } catch { throw denied() }
    finally { this.pending.delete(challenge_id) }
  }
}
