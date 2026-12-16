import { RuntimeRpcError, sha256CanonicalJson } from 'crabot-shared'
import { isPersonalExternalWorkerOpenAtCapacity } from './personal-external-client.js'
import { parsePersonalExternalSourceCheck, parsePersonalExternalWorkerRequest,
  type PersonalExternalSourceResult, type PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'

interface OriginalOperation {
  readonly deadlineAt: number
  readonly recheck: (challengeId: string, action: 'check' | 'claim') => Promise<void>
  claimed: boolean
  verifiedClaim: boolean
}
const denied = () => new RuntimeRpcError('FORBIDDEN', '无法核实本次派工来源、输入或当前权限。')

/** Only the original Manager/Harness operation may register here. Incoming Core challenges can only look it up. */
export class PersonalExternalWorkerSources {
  private readonly active = new Map<string, OriginalOperation>()
  private closed = false

  async during<T>(request: PersonalExternalWorkerRequest, deadlineAt: number, recheck: OriginalOperation['recheck'], submit: () => Promise<T>): Promise<T> {
    const original = parsePersonalExternalWorkerRequest(request)
    if (this.closed || (original.operation !== 'open' && original.operation !== 'input')
      || !Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now()) throw denied()
    const digest = sha256CanonicalJson(original)
    if (this.active.has(digest)) throw denied()
    const bound = { deadlineAt, recheck, claimed: false, verifiedClaim: false }
    this.active.set(digest, bound)
    try {
      const result = await submit()
      if (!bound.verifiedClaim || this.active.get(digest) !== bound || Date.now() >= deadlineAt) {
        throw new RuntimeRpcError('OUTCOME_UNKNOWN', '原请求未能核实本次投递结果。')
      }
      return result
    } catch (error) {
      if (isPersonalExternalWorkerOpenAtCapacity(error)
        && (bound.claimed || this.active.get(digest) !== bound || Date.now() >= deadlineAt)) {
        throw new RuntimeRpcError('OUTCOME_UNKNOWN', '无法核实本次启动确实未派发。')
      }
      throw error
    } finally { this.active.delete(digest) }
  }

  async verify(input: unknown): Promise<PersonalExternalSourceResult> {
    const { request_sha256: digest, challenge_id, action } = parsePersonalExternalSourceCheck(input)
    const original = this.active.get(digest)
    if (!original || original.claimed || original.deadlineAt <= Date.now()) throw denied()
    if (action === 'claim') original.claimed = true
    try { await original.recheck(challenge_id, action) } catch { throw denied() }
    if (this.active.get(digest) !== original || original.deadlineAt <= Date.now() || (action === 'check' && original.claimed)) throw denied()
    if (action === 'claim') original.verifiedClaim = true
    return { verified: true, challenge_id }
  }

  close(): void {
    this.closed = true
    this.active.clear()
  }
}
