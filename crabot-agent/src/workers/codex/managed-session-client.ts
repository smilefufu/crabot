import { RuntimeRpcError } from 'crabot-shared'
import { parseAgentManagedCodexSessionRequest, type AgentManagedCodexSessionRequest, type AgentManagedCodexSessionResult } from 'crabot-shared/dist/agent-managed-codex-session.js'
import { isManagedCodexId, parseManagedCodexResponse, type ManagedCodexObservation } from 'crabot-shared/dist/managed-codex-session.js'

export type AgentManagedCodexRpc = (request: AgentManagedCodexSessionRequest) => Promise<AgentManagedCodexSessionResult>
type Open = Extract<AgentManagedCodexSessionRequest, { operation: 'open' }>
type Command = Extract<AgentManagedCodexSessionRequest, { operation: 'call' }>['command']

export interface ManagedCodexSession {
  readonly thread_id: string
  submit(text: string): Promise<string>
  observe(): Promise<ManagedCodexObservation>
  decline(approval_id: string): Promise<void>
  interrupt(): Promise<void>
  close(): Promise<void>
}

const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '原受管 Codex 操作的结果无法核验，请查看任务和执行保护状态。')
const notReady = () => new RuntimeRpcError('NOT_READY', '原受管 Codex 会话正在停止。')
const capacity = () => new RuntimeRpcError('CAPACITY_WAIT', '原受管 Codex 会话正在处理操作。')
const fields = (value: unknown, keys: string): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === keys

/** The caller supplies original task bindings and current authority; Core independently proves the Work domain. */
export async function openManagedCodexSession(rpc: AgentManagedCodexRpc, request: Open,
  verify: () => Promise<void>): Promise<ManagedCodexSession> {
  const input = parseAgentManagedCodexSessionRequest(request)
  if (input.operation !== 'open') throw new RuntimeRpcError('INVALID_PARAMS', '请从原任务创建受管 Codex 会话。')
  await verify()
  let opened: unknown
  try { opened = await rpc(input) }
  catch (error) {
    if (error instanceof RuntimeRpcError && error.code === 'CAPACITY_WAIT') throw capacity()
    throw unknown()
  }
  if (!fields(opened, 'session_id,thread_id') || !isManagedCodexId(opened.session_id) || !isManagedCodexId(opened.thread_id)) throw unknown()
  const session_id = opened.session_id, thread_id = opened.thread_id
  let closing: Promise<void> | undefined, busy = false, lastReply = 1
  const close = (): Promise<void> => {
    closing ??= Promise.resolve().then(async () => {
      try {
        const result: unknown = await rpc({ operation: 'close', session_id })
        if (!fields(result, 'stopped') || result.stopped !== true) throw unknown()
      } catch { throw unknown() }
    })
    return closing
  }
  try { await verify() } catch (error) { await close(); throw error }
  const retireUnknown = (): never => {
    void close().catch(() => {})
    throw unknown()
  }
  const call = async (command: Command) => {
    if (closing) throw notReady()
    if (busy) throw capacity()
    // Validation happens before any asynchronous dispatch and never accepts an Agent approval.
    if (command.operation === 'answer' && command.decision !== 'decline') throw new RuntimeRpcError('FORBIDDEN', '请由本人在管理后台确认原任务。')
    const wire = parseAgentManagedCodexSessionRequest({ operation: 'call', session_id, command })
    busy = true
    try {
      try { await verify() } catch (error) { await close(); throw error }
      if (closing) throw notReady()
      let result: unknown
      try { result = await rpc(wire) }
      catch (error) {
        if (error instanceof RuntimeRpcError && error.code === 'CAPACITY_WAIT') throw capacity()
        return retireUnknown()
      }
      try { await verify() } catch { return retireUnknown() }
      if (closing || !fields(result, 'reply')) return retireUnknown()
      const reply = result.reply as { id?: unknown }
      if (!reply || typeof reply.id !== 'number' || !Number.isSafeInteger(reply.id) || reply.id <= lastReply) return retireUnknown()
      let response
      try { response = parseManagedCodexResponse(Buffer.from(JSON.stringify(reply)), { ...command, id: reply.id }) }
      catch { return retireUnknown() }
      lastReply = reply.id
      if (response.ok) return response.result
      if (response.error === 'NOT_READY') throw new RuntimeRpcError('NOT_READY', '原受管 Codex 暂不接受本次操作。')
      return retireUnknown()
    } finally { busy = false }
  }
  return {
    thread_id,
    close,
    submit: async text => {
      const result = await call({ operation: 'submit', text })
      if (!('turn_id' in result)) return retireUnknown()
      return result.turn_id
    },
    observe: async () => {
      const result = await call({ operation: 'observe' })
      if (!('observation' in result)) return retireUnknown()
      return result.observation
    },
    decline: async approval_id => { await call({ operation: 'answer', approval_id, decision: 'decline' }) },
    interrupt: async () => { await call({ operation: 'interrupt' }) },
  }
}
