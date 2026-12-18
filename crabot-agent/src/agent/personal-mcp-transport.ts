import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { buildMcpChildEnv, scrubChildEnv } from '../core/runtime-env.js'
import { assertHostExecutionAllowed } from '../engine/execution-protection.js'
import { ManagedMcpCallError } from './managed-mcp-calls.js'
import type { McpStdioTransportFactory } from './mcp-connector.js'

/** Only the explicitly selected personal path may open a local stdio server. */
export class PersonalMcpTransport extends StdioClientTransport {
  override async start(): Promise<void> {
    assertHostExecutionAllowed()
    await super.start()
  }

  override async send(message: JSONRPCMessage): Promise<void> {
    assertHostExecutionAllowed()
    await super.send(message)
  }
}

export function createPersonalMcpTransport(): McpStdioTransportFactory {
  return async (config, { signal, requireIdle, builtin }) => {
    if (signal.aborted) throw new ManagedMcpCallError('cancelled')
    if (!config.command || requireIdle) throw new ManagedMcpCallError('not_ready')
    assertHostExecutionAllowed()
    return new PersonalMcpTransport({
      command: builtin && config.name === 'lsp' ? process.execPath : config.command,
      args: config.args?.slice() ?? [],
      // A shared on-demand server outlives the task that first used it.
      env: builtin ? scrubChildEnv({ ...buildMcpChildEnv(), ...config.env }) : buildMcpChildEnv(config.env),
    })
  }
}
