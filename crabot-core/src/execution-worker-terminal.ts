import type { ExecutionTaskWorkspaceBinding } from 'crabot-shared'
import {
  encodeExecutionTerminalFrame,
  parseExecutionTerminalRequest,
  parseExecutionTerminalResponse,
  readExecutionTerminalFrames,
  type ExecutionTerminalOperation,
  type ExecutionTerminalRequest,
  type ExecutionTerminalResponse,
  type ExecutionWorkerRuntimeBinding,
} from 'crabot-shared/dist/execution-terminal.js'
import type { connectExecutionControl } from './execution-control-client.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'

type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Start = Extract<ExecutionTerminalOperation, { operation: 'start' }>
type Domain = Pick<ExecutionDomainChannel, 'stdin' | 'stdout' | 'stderr' | 'setOutputReadEnabled' | 'close'>
const commandWaitMs = 20_000
const unknown = () => new ExecutionControlError('OUTCOME_UNKNOWN')

/** Consumes replies from one admitted terminal. Only the original domain proves final cleanup. */
export class ExecutionWorkerTerminal {
  private readonly frames: AsyncGenerator<Buffer>
  private state: 'starting' | 'running' | 'closing' = 'starting'
  private inFlight = false
  private sequence = 0
  private closing?: Promise<void>

  constructor(private readonly domain: Domain, private readonly verify: () => void) {
    this.frames = readExecutionTerminalFrames(domain.stdout)
    domain.setOutputReadEnabled(false)
    // The guest's fixed error marker is not a terminal result or a durable log.
    domain.stderr.resume()
  }

  async request(operation: ExecutionTerminalOperation): Promise<ExecutionTerminalResponse> {
    if (this.state === 'closing') throw new ExecutionControlError('NOT_READY')
    if (this.inFlight) throw new ExecutionControlError('CAPACITY_WAIT')
    if ((this.state === 'starting') !== (operation.operation === 'start')) throw new ExecutionControlError('INVALID_REQUEST')
    let frame: Buffer, request: ExecutionTerminalRequest
    try {
      frame = encodeExecutionTerminalFrame({ ...operation, id: this.sequence + 1 })
      request = parseExecutionTerminalRequest(frame.subarray(4))
    } catch { throw new ExecutionControlError('INVALID_REQUEST') }

    this.inFlight = true
    let submitted = false
    try {
      this.verify()
      this.sequence = request.id
      submitted = true
      const response = await this.exchange(frame, request)
      if (this.closing) throw unknown()
      this.verify()
      if (!response.ok) {
        if (response.error !== 'NOT_READY' || request.operation === 'start' || request.operation === 'stop') {
          void this.close().catch(() => {})
        }
        return response
      }
      if (request.operation === 'start') this.state = 'running'
      if (request.operation === 'stop') await this.close()
      return response
    } catch (error) {
      void this.close().catch(() => {})
      if (submitted) throw unknown()
      throw error
    } finally { this.inFlight = false }
  }

  close(): Promise<void> {
    this.state = 'closing'
    this.closing ??= this.domain.close()
    return this.closing
  }

  private async exchange(frame: Buffer, request: ExecutionTerminalRequest): Promise<ExecutionTerminalResponse> {
    let timer: NodeJS.Timeout | undefined
    this.domain.setOutputReadEnabled(true)
    try {
      const reply = this.frames.next()
      const write = new Promise<void>((resolve, reject) =>
        this.domain.stdin.write(frame, error => error ? reject(error) : resolve()))
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(unknown()), commandWaitMs) })
      const [output] = await Promise.race([Promise.all([reply, write]), deadline])
      if (output.done) throw unknown()
      return parseExecutionTerminalResponse(output.value, request)
    } finally {
      clearTimeout(timer)
      this.domain.setOutputReadEnabled(false)
    }
  }
}

/** Preparation owns cancellation until the original terminal is published to its caller. */
export async function openExecutionWorkerTerminal(connect: () => Promise<Client>, owner: ExecutionResourceOwner,
  bindings: { incarnation_id: string; task_workspace: ExecutionTaskWorkspaceBinding; worker_runtime: ExecutionWorkerRuntimeBinding; provider_hostname?: string },
  workload: Start['workload'], verify: () => void, signal?: AbortSignal): Promise<ExecutionWorkerTerminal> {
  let published = false
  const verifyPreparing = () => {
    verify()
    if (!published && signal?.aborted) throw new ExecutionControlError('NOT_READY')
  }
  verifyPreparing()
  const originalBindings = structuredClone(bindings)
  if (!controlUuid(originalBindings.incarnation_id)) throw new ExecutionControlError('INVALID_REQUEST')
  const executionId = 'worker-terminal-' + originalBindings.incarnation_id.toLowerCase()
  const originalWorkload = structuredClone(workload)
  const client = await connect()
  let domain: ExecutionDomainChannel | undefined
  try {
    verifyPreparing()
    domain = await ExecutionDomainChannel.open(client, owner, {
      execution_id: executionId, profile_id: 'worker-terminal-v1',
      workspace_id: 'default', task_workspace: originalBindings.task_workspace, worker_runtime: originalBindings.worker_runtime,
      ...(originalBindings.provider_hostname === undefined ? {} : { provider_hostname: originalBindings.provider_hostname }),
    }, {
      version: 1, argv: ['/opt/crabot-runtime/bin/node', '/opt/crabot-runtime/crabot-agent/dist/workers/tmux/managed-terminal-main.js'],
      cwd: '/workspace', env: {},
    }, { inputBytes: 65536, outputBytes: 65536, checks: 8, pollMs: 100, openMs: 45000, closeMs: 45000 },
    signal, undefined, verifyPreparing)
    const terminal = new ExecutionWorkerTerminal(domain, verifyPreparing)
    const result = await terminal.request({ operation: 'start', workload: originalWorkload })
    if (!result.ok) throw new ExecutionControlError(result.error)
    verifyPreparing()
    published = true
    return terminal
  } catch (error) {
    if (domain) await domain.close()
    else client.close()
    throw error
  }
}
