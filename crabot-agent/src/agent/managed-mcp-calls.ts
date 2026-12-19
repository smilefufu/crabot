import { AsyncLocalStorage } from 'node:async_hooks'
import {
  isJSONRPCErrorResponse, isJSONRPCRequest, isJSONRPCResultResponse,
  type JSONRPCMessage, type RequestId,
} from '@modelcontextprotocol/sdk/types.js'

export const managedMcpParallelRead = Symbol('managed MCP parallel read')

const messages = {
  capacity_wait: 'MCP_CAPACITY_WAIT 沙盒工作位或调用名额暂满，请稍后发起新请求。',
  outcome_unknown: 'MCP_CALL_OUTCOME_UNKNOWN 原调用是否结束尚未确认。请在管理后台查看此服务。手动重连会结束此服务上的其它调用。',
  cleanup_unknown: 'MCP_CLEANUP_OUTCOME_UNKNOWN 原工作域的资源归还尚未确认。请管理员在执行保护中核对原工作域退出和额度归还，确认后可重连此服务。',
  cancelled: 'MCP_CANCELLED',
  catalog_changed: 'TOOL_CATALOG_CHANGED',
  catalog_unavailable: 'MCP_CATALOG_UNAVAILABLE 内置工具目录无法核验，请管理员修复当前安装。',
  permission_changed: 'MCP_PERMISSION_CHANGED 原请求当前未获工具调用授权。',
  not_ready: 'MCP 执行通道未就绪，请在管理后台查看此服务。',
} as const

export class ManagedMcpCallError extends Error {
  constructor(readonly code: keyof typeof messages) { super(messages[code]) }
}

interface Call {
  name: string
  shared: boolean
  signal: AbortSignal
  assertCurrent: () => void
  authorize?: () => Promise<void>
  id?: RequestId
  state: 'unsent' | 'dispatched' | 'completed' | 'unknown'
}
type Waiter = (error?: ManagedMcpCallError) => void

/** Logical calls within one already reserved domain. Root retains the physical commitment. */
export class ManagedMcpCalls {
  private readonly scope = new AsyncLocalStorage<Call>()
  private readonly active = new Set<Call>()
  private readonly waiting = new Map<Call, Waiter>()
  private unavailable?: ManagedMcpCallError

  constructor(private readonly capacity: 1 | 2) {}

  get paused(): string | undefined {
    return this.unavailable?.code === 'outcome_unknown' ? this.unavailable.message : undefined
  }

  allowsParallelRead(name: string): boolean { return this.capacity === 2 && name === 'document_symbols' }

  async run<T>(name: string, controller: AbortController, assertCurrent: () => void, invoke: () => Promise<T>, authorize?: () => Promise<void>): Promise<T> {
    const { signal } = controller
    const call: Call = { name, shared: this.allowsParallelRead(name), signal, assertCurrent, authorize, state: 'unsent' }
    await this.admit(call)
    const cancel = () => { if (call.state === 'dispatched') this.pause(call) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      this.check(call)
      return await this.scope.run(call, invoke)
    } catch (error) {
      if (call.state === 'dispatched' || call.state === 'unknown') {
        this.pause(call)
        throw new ManagedMcpCallError('outcome_unknown')
      }
      if (signal.aborted) throw new ManagedMcpCallError('cancelled')
      // The SDK's send rejection alone does not remove its response handler.
      // Abort this proven-unsent request while its cancellation frame can still be suppressed.
      if (call.state === 'unsent' && call.id !== undefined) controller.abort()
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
      if (call.state === 'unsent') this.release(call)
    }
  }

  bind(message: JSONRPCMessage): Call | undefined {
    if (!isJSONRPCRequest(message) || message.method !== 'tools/call') return
    const call = this.scope.getStore()
    if (!call || call.id !== undefined || message.params?.name !== call.name) throw new ManagedMcpCallError('not_ready')
    call.id = message.id
    this.check(call)
    return call
  }

  dispatch(call: Call): void {
    this.check(call)
    call.state = 'dispatched'
  }

  suppressCancellation(message: JSONRPCMessage): boolean {
    if (!('method' in message) || message.method !== 'notifications/cancelled') return false
    const call = [...this.active].find(call => call.id !== undefined && call.id === message.params?.requestId)
    if (!call) return false
    if (call.state === 'unsent') return true
    this.pause(call)
    return false
  }

  receive(message: JSONRPCMessage): void {
    if (!isJSONRPCResultResponse(message) && !isJSONRPCErrorResponse(message)) return
    const call = [...this.active].find(call => call.state === 'dispatched' && call.id === message.id)
    if (call && !call.signal.aborted) {
      call.state = 'completed'
      this.release(call)
    }
  }

  close(): void {
    this.unavailable = new ManagedMcpCallError('not_ready')
    for (const settle of this.waiting.values()) settle(this.unavailable)
    this.active.clear()
    this.scope.disable()
  }

  private check(call: Call): void {
    if (call.signal.aborted) throw new ManagedMcpCallError('cancelled')
    if (this.unavailable) throw this.unavailable
    if (!this.active.has(call)) throw new ManagedMcpCallError('not_ready')
    call.assertCurrent()
  }

  private admit(call: Call): Promise<void> {
    if (call.signal.aborted) return Promise.reject(new ManagedMcpCallError('cancelled'))
    if (this.unavailable) return Promise.reject(this.unavailable)
    if (this.waiting.size >= 8) return Promise.reject(new ManagedMcpCallError('capacity_wait'))
    return new Promise((resolve, reject) => {
      const settle: Waiter = error => {
        this.waiting.delete(call)
        call.signal.removeEventListener('abort', cancel)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
      const cancel = () => {
        settle(new ManagedMcpCallError('cancelled'))
        this.drain()
      }
      const timer = setTimeout(() => {
        settle(new ManagedMcpCallError('capacity_wait'))
        this.drain()
      }, 5000)
      this.waiting.set(call, settle)
      call.signal.addEventListener('abort', cancel, { once: true })
      this.drain()
    })
  }

  private release(call: Call): void {
    this.active.delete(call)
    this.drain()
  }

  private drain(): void {
    if (this.unavailable) return
    for (const [call, settle] of this.waiting) {
      if (this.active.size >= this.capacity || this.active.size > 0 && (!call.shared || [...this.active].some(item => !item.shared))) return
      this.active.add(call)
      settle()
    }
  }

  private pause(call: Call): void {
    call.state = 'unknown'
    this.unavailable ??= new ManagedMcpCallError('outcome_unknown')
    for (const settle of this.waiting.values()) settle(this.unavailable)
  }
}
