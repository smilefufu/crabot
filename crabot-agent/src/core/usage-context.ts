/**
 * AsyncLocalStorage-scoped execution context for Harness LLM usage attribution.
 *
 * Isolates usage recording per UnifiedAgent / ManagerStack / test instance so
 * concurrent executions and parallel Vitest suites never cross-contaminate.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

export type HarnessActorKind =
  | 'manager'
  | 'builtin_worker'
  | 'subagent'
  | 'claude_code_worker'
  | 'codex_worker'
  | 'system'

export type HarnessCallPurpose =
  | 'inference'
  | 'compaction'
  | 'delegation_review'
  | 'daily_reflection'
  | 'helper'

export interface ObservedLlmUsageEvent {
  readonly id: string
  readonly ts: string
  readonly duration_ms?: number
  readonly actor_kind: HarnessActorKind
  readonly purpose: HarnessCallPurpose
  readonly provider_id?: string
  readonly format?: string
  readonly model_id: string
  readonly manager_key?: string
  readonly worker_id?: string
  readonly input_tokens: number
  readonly output_tokens: number
  readonly cache_read_tokens: number
  readonly cache_creation_tokens: number
  readonly usage_source: 'provider' | 'estimated'
  readonly tool_calls: number
}

export type UsageRecorder = (event: ObservedLlmUsageEvent) => void

export interface UsageExecutionScope {
  readonly recorder?: UsageRecorder
  readonly actorKind?: HarnessActorKind
  readonly purpose?: HarnessCallPurpose
  readonly managerKey?: string
  readonly workerId?: string
}

const usageStorage = new AsyncLocalStorage<UsageExecutionScope>()

export function runWithUsageScope<T>(scope: UsageExecutionScope, fn: () => T): T {
  const parent = usageStorage.getStore()
  const merged: UsageExecutionScope = parent
    ? {
        recorder: scope.recorder ?? parent.recorder,
        actorKind: scope.actorKind ?? parent.actorKind,
        purpose: scope.purpose ?? parent.purpose,
        managerKey: scope.managerKey ?? parent.managerKey,
        workerId: scope.workerId ?? parent.workerId,
      }
    : scope
  return usageStorage.run(merged, fn)
}

export function getCurrentUsageScope(): UsageExecutionScope | undefined {
  return usageStorage.getStore()
}
