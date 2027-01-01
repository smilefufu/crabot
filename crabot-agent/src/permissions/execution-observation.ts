import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  DurableStorageCorruptionError,
  readJsonDurable,
  writeJsonDurable,
  type DurableReadCorruptionEvent,
  type ExecutionObservation,
} from 'crabot-shared'
import type { ToolDefinition } from '../engine/types.js'
import { readExecutionResources } from '../engine/tool-resources.js'
import { assertAuthorizedTools } from './tool-authorization.js'

export function executionObservation(input: Pick<ExecutionObservation, 'role' | 'impl' | 'source'> & Partial<ExecutionObservation>): ExecutionObservation {
  const resources = input.resources === undefined && input.source !== 'legacy' && input.state !== 'legacy_unknown' && ['builtin', 'manager'].includes(input.impl)
    ? { resources: readExecutionResources() } : {}
  return { ...resources, schema_version: 1, policy_version: 1, state: 'planned', observed_at: null, revision: null,
    tools: null, child_profiles: [], mcp_servers: [], skills: [], native_tools: null, constraints: [], ...input }
}

export function requestObservation(tools: readonly ToolDefinition[], input: Pick<ExecutionObservation, 'role' | 'impl' | 'source'> & Partial<ExecutionObservation>): ExecutionObservation {
  assertAuthorizedTools(tools)
  const definitions = tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
    role: tool.authorization!.role, entry: tool.authorization!.entry }))
  const mcpServers = [...new Set(tools.flatMap(tool => typeof tool.traceMetadata?.mcp_server === 'string' ? [tool.traceMetadata.mcp_server] : /^mcp__(.+?)__/.exec(tool.name)?.[1] ?? []))]
  const resources = ['builtin', 'manager'].includes(input.impl) ? readExecutionResources() : undefined
  const facts = { ...(resources ? { resources } : {}), role: input.role, impl: input.impl, definitions, child_profiles: input.child_profiles ?? [],
    skills: input.skills ?? [], constraints: input.constraints ?? [], mcp_servers: mcpServers,
    ...(input.authorization_revision ? { authorization_revision: input.authorization_revision } : {}) }
  return executionObservation({ ...input, resources, state: 'assembled', observed_at: new Date().toISOString(),
    revision: createHash('sha256').update(JSON.stringify({ policy_version: 1, ...facts })).digest('hex'),
    tools: tools.map(tool => tool.name),
    mcp_servers: mcpServers,
  })
}

function safeId(value: string): string {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || value.includes('\0')) throw new Error('Invalid execution observation identity')
  return encodeURIComponent(value)
}
export function observationFile(workersDir: string, workerId: string, incarnationId: string, childId?: string): string {
  return path.join(workersDir, safeId(workerId), 'observations', childId ? `child-${safeId(childId)}.json` : `${safeId(incarnationId)}.json`)
}

/** Must complete before the provider request / CLI spawn; failure propagates to lifecycle cleanup. */
export async function persistObservation(file: string, observation: ExecutionObservation): Promise<void> {
  await writeJsonDurable(file, observation, { spaces: 0, mode: 0o600 })
}

function isValidObservation(candidate: unknown, fallback: ExecutionObservation): candidate is ExecutionObservation {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
  const value = candidate as ExecutionObservation
  return value.schema_version === 1 && value.policy_version === 1 && value.state === 'assembled'
    && value.role === fallback.role && value.impl === fallback.impl && value.worker_id === fallback.worker_id
    && (fallback.incarnation_id === undefined || value.incarnation_id === fallback.incarnation_id) && value.subagent_id === fallback.subagent_id
    && typeof value.observed_at === 'string' && Number.isFinite(Date.parse(value.observed_at))
    && typeof value.revision === 'string' && /^[a-f0-9]{64}$/.test(value.revision)
    && (value.authorization_revision === undefined || (typeof value.authorization_revision === 'string' && /^[a-f0-9]{64}$/.test(value.authorization_revision)))
    && (value.resources === undefined || validResources(value.resources))
    && value.native_tools === null
    && (value.tools === null || (Array.isArray(value.tools) && value.tools.every(item => typeof item === 'string')))
    && [value.child_profiles, value.mcp_servers, value.skills, value.constraints].every(list => Array.isArray(list) && list.every(item => typeof item === 'string'))
    && ['manager_request', 'builtin_request', 'cli_provision'].includes(value.source)
}

export async function readObservation(
  file: string,
  fallback: ExecutionObservation,
  options?: { onWarning?: (event: DurableReadCorruptionEvent) => void },
): Promise<ExecutionObservation> {
  let value: ExecutionObservation | undefined
  try {
    value = await readJsonDurable<ExecutionObservation>(file, {
      onCorrupt: 'throw',
      onWarning: options?.onWarning,
      validate: (candidate) => isValidObservation(candidate, fallback),
    })
  } catch (error) {
    if (error instanceof DurableStorageCorruptionError) {
      throw Object.assign(new Error('Corrupt execution observation'), { cause: error })
    }
    throw error
  }
  return value ?? fallback
}

function validResources(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const r = value as import('crabot-shared').ExecutionResources
  const positiveOrNull = (v: unknown) => v === null || typeof v === 'number' && Number.isFinite(v) && v > 0
  return !!r.declared && !!r.observed && !!r.effective
    && [r.declared.cpu, r.declared.memory_bytes, r.observed.cpu_quota, r.observed.memory_bytes, r.effective.memory_bytes].every(positiveOrNull)
    && Number.isSafeInteger(r.observed.visible_cpu_count) && r.observed.visible_cpu_count > 0
    && Number.isSafeInteger(r.effective.cpu_count) && r.effective.cpu_count > 0
    && ['unprotected', 'cgroup_v2', 'unavailable'].includes(r.protection)
}
