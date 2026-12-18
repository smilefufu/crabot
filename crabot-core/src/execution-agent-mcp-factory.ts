import { isExecutionControlStatus } from './execution-control-status.js'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { RuntimeRpcError, type AgentMcpRequest } from 'crabot-shared'
import type { AgentMcpPreparation } from './execution-agent-mcp-broker.js'
import type { connectExecutionControl } from './execution-control-client.js'
import type { ExecutionResourceOwner, ExecutionResourceVector } from './execution-resource-types.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import { ExecutionManagedDesktopChannel } from './execution-managed-desktop-channel.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'

type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Open = Extract<AgentMcpRequest, { operation: 'open' }>
const desktopArgument = '--crabot-desktop-stdio-v1'
// Viewer frames and input proofs share the UID's Root request budget with task readiness.
export const managedDesktopControlPollMs = 200
const forbiddenDesktop = () => new RuntimeRpcError('FORBIDDEN', 'Managed desktop requires the fixed service and its current Admin authorization')

export interface ManagedScraplingDesktopPreparation {
  readonly dataDirectory: string
  assertCurrent(): void
  publish(channel: ExecutionManagedDesktopChannel): void
}

/** Fixed installed programs are interpreted only inside the non-root domain. No host spawn. */
export function beginAgentMcpDomain(root: string, connect: () => Promise<Client>, request: Open, signal: AbortSignal,
  expectedOwner: ExecutionResourceOwner, work: ExecutionResourceVector,
  desktop?: ManagedScraplingDesktopPreparation): AgentMcpPreparation {
  const bundledLsp = request.server_name === 'lsp' && request.command === 'node'
    && request.args.length === 1 && request.args[0] === path.join(root, 'crabot-mcp-tools/dist/lsp/main.js')
    && Object.keys(request.env).length === 0
  const call_concurrency = bundledLsp && work.memory_bytes >= 1024 ** 3 && work.pids >= 128 ? 2 : 1
  const execution_id = 'mcp-' + randomUUID()
  let owner: ExecutionResourceOwner | undefined, channel: ExecutionDomainChannel | undefined
  let sent = false, knownFailure = false
  const map = (value: string): string => value.startsWith(root + path.sep)
    ? '/opt/crabot-runtime/' + path.relative(root, value).split(path.sep).join('/') : value
  const command = ['node', 'nodejs'].includes(request.command) ? '/opt/crabot-runtime/bin/node'
    : ['python', 'python3'].includes(request.command) ? '/usr/bin/python3' : map(request.command)
  const prepared = Promise.resolve().then(async () => {
    if (signal.aborted) throw new ExecutionControlError('NOT_READY')
    if (request.args.includes(desktopArgument)) throw forbiddenDesktop()
    const client = await connect()
    try {
      const status = await client.call({ method: 'get_status' })
      if (!isExecutionControlStatus(status) || status.owner.instance_id !== expectedOwner.instance_id || status.owner.runtime_id !== expectedOwner.runtime_id
        || status.state !== 'ready' || status.reason_codes.length) throw new ExecutionControlError('NOT_READY')
      owner = { ...status.owner }
      let env = request.env
      const argv = [command, ...request.args.map(map)]
      if (request.server_name === 'scrapling' && request.command.startsWith(root + '/.scrapling-runtime-')
        && request.args.length === 3 && request.args[0] === '-I' && request.args[1] === '-B') {
        const { directory, manifest } = require('../../scripts/lib/scrapling-runtime.cjs').loadRuntime(root)
        if (request.command === path.join(directory, manifest.command) && request.args[2] === path.join(directory, 'server.py')) {
          env = { ...request.env, CRABOT_SCRAPLING_DATA_DIR: '/workspace/.crabot-mcp', CRABOT_SCRAPLING_SYSTEM: '1' }
          if (desktop) {
            const ordinary = {
              CRABOT_SCRAPLING_DATA_DIR: path.resolve(desktop.dataDirectory), CRABOT_SCRAPLING_SYSTEM: '1',
              PLAYWRIGHT_BROWSERS_PATH: path.join(directory, 'browsers'),
              PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
            }
            if (Object.keys(request.env).length !== Object.keys(ordinary).length
              || !Object.entries(ordinary).every(([name, value]) => request.env[name] === value)) {
              throw forbiddenDesktop()
            }
            desktop.assertCurrent()
            argv.push(desktopArgument)
            env = { ...ordinary, CRABOT_SCRAPLING_DATA_DIR: '/workspace/.crabot-mcp',
              PLAYWRIGHT_BROWSERS_PATH: map(ordinary.PLAYWRIGHT_BROWSERS_PATH) }
          }
        }
      }
      if (desktop && argv[argv.length - 1] !== desktopArgument) throw forbiddenDesktop()
      const call = client.call.bind(client)
      client.call = async request => {
        if (request.method !== 'create_domain') return call(request)
        sent = true
        try { return await call(request) } catch (error) {
          knownFailure = error instanceof ExecutionControlError && error.code !== 'OUTCOME_UNKNOWN'
          throw error
        }
      }
      const original = await ExecutionDomainChannel.open(client, owner, { execution_id, profile_id: 'mcp-stdio-v1', workspace_id: 'default' },
        { version: 1, argv, cwd: '/workspace', env },
        { inputBytes: 65536, outputBytes: 65536, checks: 8, pollMs: desktop ? managedDesktopControlPollMs : 100, openMs: 45000, closeMs: 45000 }, signal,
        original => { channel = original })
      if (!desktop) return original
      const channelWithDesktop = new ExecutionManagedDesktopChannel(original)
      await channelWithDesktop.waitForDesktop()
      await channelWithDesktop.assertCurrent()
      desktop.assertCurrent()
      desktop.publish(channelWithDesktop)
      return channelWithDesktop
    } catch (error) { if (!channel) client.close();throw error }
  })
  // Observation/cleanup owns rejection as well as the initiating RPC.
  void prepared.catch(() => {})
  return {
    call_concurrency,
    channel: prepared,
    revokeInput: () => channel?.revokeInput(),
    stop: async () => { await prepared.catch(() => {});await channel?.close() },
    observeStopped: async () => {
      await prepared.catch(() => {})
      if (!sent) return true
      if (!owner) return false
      const client = await connect()
      try {
        const status = await client.call({ method: 'get_status' })
        if (!isExecutionControlStatus(status) || status.owner.instance_id !== owner.instance_id || status.owner.runtime_id !== owner.runtime_id) return false
        const value = await client.call({ method: 'inspect_execution', execution_id })
        if (value === null) return knownFailure || channel?.stopConfirmed === true && controlUuid(channel.domainId)
        return Object.keys(value).sort().join(',') === 'domain_id,execution_id,prior_runtime,state,stop_requested'
          && 'domain_id' in value && controlUuid(value.domain_id) && value.execution_id === execution_id
          && value.prior_runtime === false && value.state === 'stopped' && value.stop_requested === true
      } finally { client.close() }
    },
  }
}
