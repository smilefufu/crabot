import { Command } from 'commander'
import { readFileSync } from 'node:fs'
import { createContext } from '../main.js'
import { renderResult, type Column, shortId } from '../output.js'
import { resolveRef } from '../resolve.js'
import { maskSensitive } from '../mask.js'
import { runWrite } from '../run-write.js'
import { CliError } from '../errors.js'
import { buildDeleteParams } from './_utils.js'

const COLUMNS: Column[] = [
  { key: 'id', header: 'ID', transform: (v) => shortId(String(v ?? '')) },
  { key: 'name', header: 'NAME' },
  { key: 'transport', header: 'TRANSPORT' },
  { key: 'enabled', header: 'ENABLED', transform: (v) => (v ? 'yes' : 'no') },
]

function collectValues(value: string, prev: string[] = []): string[] {
  return [...prev, value]
}

function parseEnvEntries(entries: string[] = []): Record<string, string> {
  const env: Record<string, string> = {}
  for (const raw of entries) {
    const idx = raw.indexOf('=')
    if (idx <= 0) {
      throw new CliError('INVALID_ARGUMENT', `Invalid --env entry "${raw}": expected KEY=VAL`)
    }
    const key = raw.slice(0, idx).trim()
    if (!key) {
      throw new CliError('INVALID_ARGUMENT', `Invalid --env entry "${raw}": empty key`)
    }
    env[key] = raw.slice(idx + 1)
  }
  return env
}

function parseManagedRuntime(raw?: string): 'python' | 'node' | null | undefined {
  if (raw === undefined) return undefined
  if (raw === 'none' || raw === 'null') return null
  if (raw === 'python' || raw === 'node') return raw
  throw new CliError('INVALID_ARGUMENT', `Invalid --managed-runtime "${raw}": expected python | node | none`)
}

export function registerMcpCommands(parent: Command): void {
  const mcp = parent.command('mcp').description('Manage MCP servers')

  mcp
    .command('list')
    .description('List all MCP servers')
    .action(async () => {
      const ctx = createContext(parent)
      const data = await ctx.client.get<unknown>('/api/mcp-servers')
      renderResult(maskSensitive(data), { mode: ctx.mode, columns: COLUMNS })
    })

  mcp
    .command('show <ref>')
    .description('Show an MCP server')
    .action(async (ref: string) => {
      const ctx = createContext(parent)
      const { id } = await resolveRef(ctx.client, 'mcp', ref)
      const data = await ctx.client.get<unknown>(`/api/mcp-servers/${id}`)
      renderResult(maskSensitive(data), { mode: ctx.mode, columns: COLUMNS })
    })

  mcp
    .command('add')
    .description('Add an MCP server')
    .requiredOption('--name <name>', 'Server name')
    .requiredOption('--command <cmd>', 'Command to run')
    .option('--args <args>', 'Comma-separated arguments')
    .option('--arg <value>', 'Single argument (repeatable; overrides --args)', collectValues)
    .option('--env <KEY=VAL>', 'Environment variable (repeatable)', collectValues)
    .option('--description <desc>', 'Server description')
    .option('--managed-runtime <runtime>', 'Managed runtime (python|node|none)')
    .action(async (opts: {
      name: string
      command: string
      args?: string
      arg?: string[]
      env?: string[]
      description?: string
      managedRuntime?: string
    }) => {
      const ctx = createContext(parent)
      const parsedEnv = opts.env?.length ? parseEnvEntries(opts.env) : undefined
      const managedRuntime = parseManagedRuntime(opts.managedRuntime)
      const body = {
        name: opts.name,
        transport: 'stdio',
        command: opts.command,
        args: opts.arg?.length ? opts.arg : (opts.args ? opts.args.split(',') : []),
        ...(parsedEnv ? { env: parsedEnv } : {}),
        ...(opts.description !== undefined ? { description: opts.description } : {}),
        ...(managedRuntime !== undefined ? { managed_runtime: managedRuntime } : {}),
      }
      const result = await runWrite({
        subcommand: 'mcp add',
        args: { '--name': opts.name, '--command': opts.command },
        command_text: `mcp add --name ${opts.name} --command ${opts.command}${opts.args ? ` --args ${opts.args}` : ''}`,
        execute: () => ctx.client.post('/api/mcp-servers', body),
        reverseFromResult: (r) => {
          const newId = (r as { id?: string })?.id ?? '<unknown>'
          return {
            command: `mcp delete ${newId}`,
            preview_description: `delete MCP server ${opts.name} (${newId})`,
          }
        },
        dataDir: ctx.dataDir,
        actor: ctx.actor,
        mode: ctx.mode,
      })
      renderResult(maskSensitive(result), { mode: ctx.mode })
    })

  mcp
    .command('update <ref>')
    .description('Update an MCP server configuration')
    .option('--name <name>', 'Server name')
    .option('--transport <type>', 'Transport type (stdio|streamable-http|sse)')
    .option('--command <cmd>', 'Command to run')
    .option('--args <args>', 'Comma-separated arguments')
    .option('--arg <value>', 'Single argument (repeatable; overrides --args)', collectValues)
    .option('--url <url>', 'HTTP/SSE URL')
    .option('--description <desc>', 'Server description')
    .option('--env <KEY=VAL>', 'Merge/set environment variable (repeatable)', collectValues)
    .option('--unset-env <KEY>', 'Remove environment variable (repeatable)', collectValues)
    .option('--managed-runtime <runtime>', 'Managed runtime (python|node|none)')
    .action(async (ref: string, opts: {
      name?: string
      transport?: 'stdio' | 'streamable-http' | 'sse'
      command?: string
      args?: string
      arg?: string[]
      url?: string
      description?: string
      env?: string[]
      unsetEnv?: string[]
      managedRuntime?: string
    }) => {
      const ctx = createContext(parent)
      const { id, name } = await resolveRef(ctx.client, 'mcp', ref)
      const existing = await ctx.client.get<{
        id: string
        name: string
        transport: string
        command?: string
        args?: string[]
        env?: Record<string, string>
        url?: string
        headers?: Record<string, string>
        description?: string
        managed_runtime?: 'python' | 'node'
      }>(`/api/mcp-servers/${id}`)

      const patch: Record<string, unknown> = {}
      if (opts.name !== undefined) patch.name = opts.name
      if (opts.transport !== undefined) patch.transport = opts.transport
      if (opts.command !== undefined) patch.command = opts.command
      if (opts.arg?.length) patch.args = opts.arg
      else if (opts.args !== undefined) patch.args = opts.args ? opts.args.split(',') : []
      if (opts.url !== undefined) patch.url = opts.url
      if (opts.description !== undefined) patch.description = opts.description
      const managedRuntime = parseManagedRuntime(opts.managedRuntime)
      if (managedRuntime !== undefined) patch.managed_runtime = managedRuntime
      if (opts.env?.length || opts.unsetEnv?.length) {
        const nextEnv: Record<string, string> = { ...(existing.env ?? {}) }
        for (const k of opts.unsetEnv ?? []) delete nextEnv[k]
        if (opts.env?.length) Object.assign(nextEnv, parseEnvEntries(opts.env))
        patch.env = nextEnv
      }
      if (Object.keys(patch).length === 0) {
        throw new CliError('INVALID_ARGUMENT', 'No update fields specified')
      }

      const snapshot = {
        name: existing.name,
        transport: existing.transport,
        ...(existing.command !== undefined ? { command: existing.command } : {}),
        ...(existing.args !== undefined ? { args: existing.args } : {}),
        ...(existing.env !== undefined ? { env: existing.env } : {}),
        ...(existing.url !== undefined ? { url: existing.url } : {}),
        ...(existing.headers !== undefined ? { headers: existing.headers } : {}),
        ...(existing.description !== undefined ? { description: existing.description } : {}),
        managed_runtime: existing.managed_runtime ?? null,
      }
      const result = await runWrite({
        subcommand: 'mcp update',
        args: { _positional: ref, ...patch },
        command_text: `mcp update ${ref}`,
        execute: () => ctx.client.patch(`/api/mcp-servers/${id}`, patch),
        reverse: {
          command: `mcp update ${id} --restore-snapshot`,
          preview_description: `restore MCP server ${name} (${id}) to previous configuration`,
        },
        snapshot,
        dataDir: ctx.dataDir,
        actor: ctx.actor,
        mode: ctx.mode,
      })
      renderResult(maskSensitive(result), { mode: ctx.mode })
    })

  mcp
    .command('restart <ref>')
    .description('Atomically reconnect a single enabled MCP server without restarting Agent')
    .action(async (ref: string) => {
      const ctx = createContext(parent)
      const { id } = await resolveRef(ctx.client, 'mcp', ref)
      const result = await ctx.client.post<unknown>(`/api/mcp-servers/${id}/restart`, {})
      renderResult(maskSensitive(result), { mode: ctx.mode })
    })

  mcp
    .command('import <file>')
    .description('Import MCP servers from a JSON file')
    .action(async (file: string) => {
      const ctx = createContext(parent)

      // admin handler 期望 body 是 { json: string }（自己负责 parse），不是 parse 好的对象
      const fileContent = readFileSync(file, 'utf-8')

      const result = await runWrite({
        subcommand: 'mcp import',
        args: { _positional: file },
        command_text: `mcp import ${file}`,
        execute: () => ctx.client.post('/api/mcp-servers/import-json', { json: fileContent }),
        reverseFromResult: (r) => {
          // admin 返回 { entries: [...], count: N }
          const result = r as { entries?: Array<{ id?: string }> }
          const ids = (result.entries ?? []).map((e) => e.id ?? '').filter(Boolean)
          const idList = ids.join(',')
          return {
            command: `mcp undo-import ${idList}`,
            preview_description: `delete ${ids.length} MCP server${ids.length !== 1 ? 's' : ''} imported from ${file}`,
          }
        },
        dataDir: ctx.dataDir,
        actor: ctx.actor,
        mode: ctx.mode,
      })
      renderResult(maskSensitive(result), { mode: ctx.mode })
    })

  mcp
    .command('delete <ref>')
    .description('Delete an MCP server')
    .option('--confirm <token>', 'Confirmation token from preview response')
    .action(async (ref: string, opts: { confirm?: string }) => {
      const ctx = createContext(parent)
      const { id } = await resolveRef(ctx.client, 'mcp', ref)
      const { args, command_text: cmdText } = buildDeleteParams('mcp delete', ref, opts.confirm)
      const result = await runWrite({
        subcommand: 'mcp delete',
        args,
        command_text: cmdText,
        execute: () => ctx.client.delete(`/api/mcp-servers/${id}`),
        collectPreview: async () => {
          const agents = await ctx.client.getList<{ id: string; name: string; mcp_ids?: string[] }>('/api/agent-instances')
          const refs = agents
            .filter((a) => (a.mcp_ids ?? []).includes(id))
            .map((a) => ({ id: a.id, name: a.name }))
          return {
            side_effects: refs.length > 0 ? [{ type: 'agent_unset', agents: refs }] : [],
            rollback_difficulty: 'mcp 配置可能复杂，重建容易出错',
          }
        },
        dataDir: ctx.dataDir,
        actor: ctx.actor,
        mode: ctx.mode,
      })
      renderResult(result, { mode: ctx.mode })
    })
}
