import { isExecutionTaskWorkspaceBinding, type ExecutionTaskWorkspaceBinding } from './agent-builtin-shell.js'
import {
  EXECUTION_WORKER_RUNTIME_DIR,
  isExecutionWorkerRuntimeBinding,
  parseExecutionTerminalRequest,
  type ExecutionTerminalOperation,
  type ExecutionTerminalResponse,
  type ExecutionWorkerRuntimeBinding,
} from './execution-terminal.js'
import { parseExecutionWorkloadRequest } from './execution-workload.js'

export type AgentWorkerTerminalCommand =
  | { operation: 'read' | 'readiness' | 'enter' | 'interrupt' }
  | Extract<ExecutionTerminalOperation, { operation: 'paste' | 'keys' }>

export type AgentWorkerTerminalRequest =
  | { operation: 'open'; incarnation_id: string; executor: 'codex' | 'claude-code'; task_workspace: ExecutionTaskWorkspaceBinding;
      worker_runtime: ExecutionWorkerRuntimeBinding; provider_hostname?: string; args: string[]; env: Record<string, string> }
  | { operation: 'command'; terminal_id: string; command: AgentWorkerTerminalCommand }
  | { operation: 'close'; terminal_id: string }

export type AgentWorkerTerminalResult =
  | { terminal_id: string }
  | { reply: ExecutionTerminalResponse }
  | { stopped: true }

type Open = Extract<AgentWorkerTerminalRequest, { operation: 'open' }>

export const CODEX_ADMIN_PROVIDER_KEY_ENV = 'CRABOT_WORKER_ADMIN_PROVIDER_KEY'
const connectionVariables: Record<Open['executor'], readonly string[]> = {
  codex: [CODEX_ADMIN_PROVIDER_KEY_ENV],
  'claude-code': ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL'],
}
const binaries = Object.freeze({
  codex: '/opt/crabot-runtime/worker-executors/bin/codex',
  'claude-code': '/opt/crabot-runtime/worker-executors/bin/claude',
})

export function managedWorkerExecutable(executor: Open['executor']): string {
  return binaries[executor]
}

export function isManagedProviderHostname(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 253) return false
  const labels = value.split('.'), suffix = labels[labels.length - 1]
  return labels.length >= 2 && /^[a-z]/.test(suffix)
    && !['local', 'localhost', 'internal', 'invalid', 'test', 'example'].includes(suffix)
    && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

export function managedProviderHostname(endpoint: string): string | undefined {
  try {
    const url = new URL(endpoint)
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
      && isManagedProviderHostname(url.hostname)) return url.hostname
  } catch { /* The configured Provider address is not usable by this carrier. */ }
}

/** The child environment for a parsed request in its original Work domain. */
export function managedWorkerPaneEnvironment(request: Pick<Open, 'executor' | 'env'>): Record<string, string> {
  const home = EXECUTION_WORKER_RUNTIME_DIR
  const codex = request.executor === 'codex'
  const native = home + (codex ? '/.codex' : '/.claude')
  return {
    ...request.env,
    HOME: home,
    PATH: '/opt/crabot-runtime/bin:/usr/local/bin:/usr/bin:/bin',
    CRABOT_ACTOR: 'agent',
    CRABOT_CLI_EVENTS_FILE: native + '/events-cli.jsonl',
    ...(codex ? { CODEX_HOME: native } : { CLAUDE_CONFIG_DIR: native, DISABLE_UPDATES: '1' }),
  }
}

const invalid = (): never => { throw Object.assign(new Error('Invalid worker terminal request'), { code: 'INVALID_PARAMS' }) }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const fields = (value: object, expected: string): boolean => Object.keys(value).sort().join(',') === expected
const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)

export function parseAgentWorkerTerminalRequest(value: unknown): AgentWorkerTerminalRequest {
  if (!record(value)) return invalid()
  if (value.operation === 'open') {
    const { incarnation_id, executor, task_workspace, worker_runtime, provider_hostname, args, env } = value
    const withProvider = Object.hasOwn(value, 'provider_hostname')
    const expected = withProvider ? 'args,env,executor,incarnation_id,operation,provider_hostname,task_workspace,worker_runtime'
      : 'args,env,executor,incarnation_id,operation,task_workspace,worker_runtime'
    if (!fields(value, expected) || (withProvider && !isManagedProviderHostname(provider_hostname))
      || !uuid(incarnation_id) || (executor !== 'codex' && executor !== 'claude-code')
      || !isExecutionTaskWorkspaceBinding(task_workspace) || !task_workspace.worker_id.startsWith('w-') || !uuid(task_workspace.worker_id.slice(2))
      || !isExecutionWorkerRuntimeBinding(worker_runtime)
      || !Array.isArray(args) || args.length > 255) return invalid()
    try {
      const cwd = '/workspace'
      const workload = parseExecutionWorkloadRequest({ version: 1, argv: [managedWorkerExecutable(executor), ...args], cwd, env })
      const fields = Object.keys(workload.env)
      const allowed = connectionVariables[executor]
      if ((fields.length > 0 || withProvider) && (fields.length !== allowed.length || !allowed.every(key => workload.env[key]?.trim()))) return invalid()
      if (typeof provider_hostname === 'string' && executor === 'claude-code'
        && managedProviderHostname(workload.env.ANTHROPIC_BASE_URL) !== provider_hostname) return invalid()
      return { operation: 'open', incarnation_id: incarnation_id.toLowerCase(), executor, task_workspace: { ...task_workspace },
        worker_runtime: { ...worker_runtime }, args: workload.argv.slice(1), env: workload.env,
        ...(typeof provider_hostname === 'string' ? { provider_hostname } : {}) }
    } catch { return invalid() }
  }
  const terminal_id = value.terminal_id
  if (!uuid(terminal_id)) return invalid()
  if (value.operation === 'close' && fields(value, 'operation,terminal_id')) return { operation: 'close', terminal_id }
  if (value.operation !== 'command' || !fields(value, 'command,operation,terminal_id') || !record(value.command)
    || 'id' in value.command) return invalid()
  const command = value.command
  try {
    const validated = parseExecutionTerminalRequest(Buffer.from(JSON.stringify({ id: 1, ...command })))
    switch (validated.operation) {
      case 'read':
      case 'readiness':
      case 'enter':
      case 'interrupt':
        return { operation: 'command', terminal_id, command: { operation: validated.operation } }
      case 'paste':
        return { operation: 'command', terminal_id, command: { operation: 'paste', text: validated.text } }
      case 'keys':
        return { operation: 'command', terminal_id, command: { operation: 'keys', keys: validated.keys } }
      default: return invalid()
    }
  } catch { return invalid() }
}
