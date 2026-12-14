import { once } from 'node:events'
import { createConnection, type Socket } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { isDeepStrictEqual } from 'node:util'
import { EXECUTION_CONTROL_REASON_CODES } from 'crabot-shared/dist/execution-protection-status.js'
import { readExecutionControlDescriptor } from './execution-control-listener.js'
import { controlErrorCode, controlId, controlUuid, ExecutionControlError, parseExecutionControlRequest, validateExecutionOutput } from './execution-control-protocol.js'
import type { ExecutionControlDescriptor, ExecutionControlRequest } from './execution-control-types.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import { validateExecutionRpcLimits, type ExecutionRpcLimits } from './execution-rpc-session.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'
import { MacUserGuestChannels } from './macos-user-guest-channels.js'

const workDirectory = '/run/crabot-mac-guest/work'
const failed = (): never => { throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const fields = (value: unknown, keys: string): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === keys
interface RootEndpoint { descriptor: ExecutionControlDescriptor; stream: Duplex; current(): boolean }

/** The measured ordinary guest service can connect only to the Root work endpoint. */
async function openGuestWorkRoot(): Promise<RootEndpoint> {
  if (process.platform !== 'linux' || !process.getuid?.() || process.getuid() !== process.geteuid!()) return failed()
  const native = require('../../scripts/lib/process-identity.cjs')
  const descriptor = readExecutionControlDescriptor(workDirectory)
  const socket = createConnection(path.join(workDirectory, descriptor.socket_name))
  socket.on('error', () => {})
  const current = () => {
    const fd = (socket as Socket & { _handle?: { fd?: number } })._handle?.fd
    if (socket.destroyed || fd === undefined || fd < 0 || !isDeepStrictEqual(readExecutionControlDescriptor(workDirectory), descriptor)) return false
    const peer = native.inspectPeerCredentials(fd)
    return peer?.owner === '0' && peer.pid === descriptor.server.pid && peer.started === descriptor.server.started
  }
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(4500) })
    if (!current()) failed()
    return { descriptor, stream: socket, current }
  } catch { socket.destroy(); return failed() }
}

function response(request: ExecutionControlRequest, value: unknown, acceptOwner: (owner: ExecutionResourceOwner) => void): void {
  if (fields(value, 'error,id,ok,version')) {
    if (value.version !== 1 || value.id !== request.id || value.ok !== false || !fields(value.error, 'code') || !controlErrorCode(value.error.code)) failed()
    return
  }
  if (!fields(value, 'id,ok,result,version') || value.version !== 1 || value.id !== request.id || value.ok !== true) return failed()
  const result = value.result
  switch (request.method) {
    case 'get_status': {
      if (!fields(result, 'owner,reason_codes,state') || !fields(result.owner, 'instance_id,runtime_id') || !digest(result.owner.instance_id)
        || !digest(result.owner.runtime_id) || typeof result.state !== 'string' || !['ready','not_ready','unknown'].includes(result.state) || !Array.isArray(result.reason_codes)
        || result.reason_codes.length > EXECUTION_CONTROL_REASON_CODES.length || result.reason_codes.some(c => !EXECUTION_CONTROL_REASON_CODES.includes(c))
        || result.state === 'ready' && result.reason_codes.length > 0) return failed()
      acceptOwner({ instance_id: result.owner.instance_id as string, runtime_id: result.owner.runtime_id as string })
      return
    }
    case 'write_input':
      if (!fields(result, 'accepted,input_sequence') || result.accepted !== true || result.input_sequence !== request.input_sequence) failed()
      return
    case 'read_output': {
      const output = validateExecutionOutput(result, request.offset, request.max_bytes)
      if (!isDeepStrictEqual(output, result)) failed()
      return
    }
    case 'retire_domain':
      if (result !== null) failed()
      return
    default:
      if (result === null && (request.method === 'inspect_execution' || request.method === 'get_domain')) return
      if (!fields(result, 'domain_id,execution_id,prior_runtime,state,stop_requested') || !controlId(result.domain_id) || !controlId(result.execution_id)
        || typeof result.state !== 'string' || !['preparing','ready','stopping','unknown','stopped'].includes(result.state) || typeof result.prior_runtime !== 'boolean'
        || typeof result.stop_requested !== 'boolean' || ('execution_id' in request && (result.execution_id !== request.execution_id || result.prior_runtime))
        || ('domain_id' in request && result.domain_id !== request.domain_id)) failed()
  }
}

/** One role-qualified physical guest session. All channels keep the same original Root and account. */
export class MacUserGuestWorkRelay {
  private readonly channels: MacUserGuestChannels
  private root?: ExecutionControlDescriptor
  private owner?: ExecutionResourceOwner
  private closed = false

  constructor(physical: Duplex, private readonly vmId: string, private readonly currentService: () => boolean,
    private readonly limits: ExecutionRpcLimits, private readonly instanceId: string, private readonly openRoot = openGuestWorkRoot) {
    if (!controlUuid(vmId) || !digest(instanceId)) failed()
    validateExecutionRpcLimits(limits)
    this.channels = MacUserGuestChannels.guest(physical, currentService, channel => this.attach(channel))
    physical.once('close', () => this.close())
  }
  close(): void { this.closed = true; this.channels.close() }

  private async attach(channel: Duplex): Promise<void> {
    let endpoint: RootEndpoint
    try { endpoint = await this.openRoot() }
    catch { if (this.root) this.close(); return failed() }
    const current = () => {
      try {
        if (this.closed || this.currentService() !== true || endpoint.current() !== true
          || this.root && !isDeepStrictEqual(this.root, endpoint.descriptor)) failed()
      } catch { this.close(); failed() }
    }
    try {
      current()
      if (channel.destroyed) failed()
      this.root ??= structuredClone(endpoint.descriptor)
      this.forward(channel, endpoint, current)
    } catch { endpoint.stream.destroy(); return failed() }
  }

  private forward(channel: Duplex, endpoint: RootEndpoint, current: () => void): void {
    const pending = new Map<number, { request: ExecutionControlRequest; timer: NodeJS.Timeout }>()
    let lastId = 0, verified = false, closed = false
    const close = () => {
      if (closed) return
      closed = true
      for (const { timer } of pending.values()) clearTimeout(timer)
      pending.clear(); channel.destroy(); endpoint.stream.destroy()
    }
    const host = new ExecutionControlWire(channel, this.limits.frameBytes, this.limits.pendingBytes, value => {
      current()
      const request = parseExecutionControlRequest(value)
      if (request.generation !== this.vmId || request.id !== lastId + 1 || pending.size >= this.limits.inFlight
        || !verified && request.method !== 'get_status') return close()
      lastId = request.id
      pending.set(request.id, { request, timer: setTimeout(close, this.limits.requestMs) })
      void root.send({ ...request, generation: endpoint.descriptor.generation }).catch(close)
    }, close)
    const root = new ExecutionControlWire(endpoint.stream, this.limits.frameBytes, this.limits.pendingBytes, value => {
      current()
      if (!value || typeof value !== 'object') return close()
      const id = (value as { id?: number }).id, active = id !== undefined && pending.get(id)
      if (!active) return close()
      response(active.request, value, owner => {
        if (owner.instance_id !== this.instanceId || this.owner && !isDeepStrictEqual(this.owner, owner)) { this.close(); return failed() }
        this.owner ??= owner
        verified = true
      })
      clearTimeout(active.timer); pending.delete(active.request.id)
      void host.send(value).catch(close)
    }, close)
  }
}
