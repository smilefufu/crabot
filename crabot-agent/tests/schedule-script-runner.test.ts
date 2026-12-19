import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentScheduleScriptRequest, AgentScheduleScriptResult } from 'crabot-shared'

import { TraceStore } from '../src/core/trace-store.js'
import {
  parseScheduleScriptLauncherNonce,
  ScheduleScriptRunner,
  type ScheduleScriptDelivery,
  type ScheduleScriptRunnerDeps,
} from '../src/schedule-script-runner.js'

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('waitUntil timed out')
}

describe('ScheduleScriptRunner', () => {
  const roots: string[] = []
  const runners: ScheduleScriptRunner[] = []

  afterEach(async () => {
    await Promise.all(runners.splice(0).map(runner => runner.stop()))
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 5 })))
  })

  async function fixture(
    deliver = vi.fn<(result: ScheduleScriptDelivery) => Promise<void>>().mockResolvedValue(undefined),
    overrides: Partial<ScheduleScriptRunnerDeps> = {},
  ) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schedule-script-'))
    roots.push(root)
    const traceStore = new TraceStore(100, path.join(root, 'traces'))
    const markerDir = path.join(root, 'active')
    const runner = new ScheduleScriptRunner({
      traceStore,
      moduleId: 'agent-test',
      markerDir,
      cwd: root,
      deliver,
      readProcessIdentity: async (pid) => String(pid),
      ...overrides,
    })
    runners.push(runner)
    return { root, traceStore, markerDir, runner, deliver }
  }

  const managedDomain = {
    domain_id: '9d0c8248-a491-46cb-bce8-0fa3574181cb',
    execution_id: 'schedule-script-b0ab34cb-6341-41b4-84f3-8d7f6e22321f',
  }
  const managedHandle = 'f1a6a35e-c96a-4a13-b014-87c4952ddae8'
  const managedRun = {
    scheduleId: 'managed-plan', triggerId: 'managed-trigger', scheduleName: 'managed script',
    source: 'printf fixture', sourceSha256: createHash('sha256').update('printf fixture').digest('hex'),
    timeoutSeconds: 2, deliverResult: true,
    targetSession: { channel_id: 'telegram', session_id: 'original-target', type: 'private' as const },
  }

  it('closes the trace without starting a host script when execution protection cannot be resolved', async () => {
    const runProcess = vi.fn()
    const f = await fixture(undefined, {
      managedScript: () => { throw new Error('private fixture path') },
      runProcess,
    })
    await expect(f.runner.admit(managedRun)).rejects.toThrow('Schedule script execution protection is unavailable')
    const trace = f.traceStore.getTraces(10, 0).traces[0]
    expect(trace).toMatchObject({ status: 'failed' })
    expect(trace.spans[0]).toMatchObject({ status: 'failed', details: { failure_kind: 'spawn_error' } })
    expect(runProcess).not.toHaveBeenCalled()
    expect(f.deliver).not.toHaveBeenCalled()
  })

  it('persists a managed-domain marker before the single script submission and retains the original delivery target', async () => {
    let markerPath = ''
    const managed = vi.fn(async (request: AgentScheduleScriptRequest): Promise<AgentScheduleScriptResult> => {
      if (request.operation === 'prepare') return { prepared: true, handle_id: managedHandle, domain: managedDomain }
      if (request.operation !== 'run') throw new Error('Unexpected request')
      const marker = JSON.parse(await fs.readFile(markerPath, 'utf8'))
      expect(marker).toMatchObject({ schema_version: 2, domain: managedDomain, trigger_id: managedRun.triggerId })
      expect(marker).not.toHaveProperty('source')
      expect(marker).not.toHaveProperty('pid')
      expect(request).toEqual({ operation: 'run', handle_id: managedHandle, source: managedRun.source })
      return { outcome: { kind: 'exit', exit_code: 0, stdout_bytes: 7, stderr_bytes: 0,
        stdout_has_non_whitespace: true, output_tail: 'fixture', cleanup: 'complete' } }
    })
    const runProcess = vi.fn()
    const f = await fixture(undefined, { managedScript: () => managed, runProcess })
    markerPath = path.join(f.markerDir, managedRun.triggerId + '.json')
    await f.runner.admit(managedRun)
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
    expect(runProcess).not.toHaveBeenCalled()
    expect(managed.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'run'])
    expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({
      targetSession: managedRun.targetSession, outputTail: 'fixture', outcome: 'succeeded',
    }))
  })

  it('retains an unresolved original domain during recovery without preparing a second execution', async () => {
    const managed = vi.fn(async (request: AgentScheduleScriptRequest): Promise<AgentScheduleScriptResult> => {
      expect(request).toEqual({ operation: 'reconcile', domain: managedDomain })
      return { stopped: false }
    })
    const f = await fixture(undefined, { managedScript: () => managed })
    await fs.mkdir(f.markerDir)
    const marker = {
      schema_version: 2, domain: managedDomain, schedule_id: managedRun.scheduleId, trigger_id: managedRun.triggerId,
      source_sha256: managedRun.sourceSha256, created_at: new Date().toISOString(),
    }
    const markerPath = path.join(f.markerDir, managedRun.triggerId + '.json')
    await fs.writeFile(markerPath, JSON.stringify(marker))
    await f.runner.recover()
    await f.runner.admit({ ...managedRun, triggerId: 'later-trigger' })
    expect(JSON.parse(await fs.readFile(markerPath, 'utf8'))).toEqual(marker)
    expect(managed).toHaveBeenCalledOnce()
    expect(f.deliver).not.toHaveBeenCalled()
    expect(f.traceStore.getTraces(10, 0).traces[0].spans[0]).toMatchObject({ details: { outcome: 'skipped' } })
  })

  it('delivers once and later rechecks an ended managed script without replaying its input', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout')
    try {
      const managed = vi.fn(async (request: AgentScheduleScriptRequest): Promise<AgentScheduleScriptResult> => {
        if (request.operation === 'prepare') return { prepared: true, handle_id: managedHandle, domain: managedDomain }
        if (request.operation === 'reconcile') {
          expect(request).toEqual({ operation: 'reconcile', domain: managedDomain })
          return { stopped: true }
        }
        if (request.operation !== 'run') throw new Error('Unexpected request')
        return { outcome: { kind: 'timed_out', exit_code: null, stdout_bytes: 0, stderr_bytes: 0,
          stdout_has_non_whitespace: false, output_tail: '', cleanup: 'unknown' } }
      })
      const f = await fixture(undefined, { managedScript: () => managed })
      await f.runner.admit(managedRun)
      await waitUntil(() => timers.mock.calls.some(([, delay]) => delay === 90_000))
      const markerPath = path.join(f.markerDir, managedRun.triggerId + '.json')
      await expect(fs.access(markerPath)).resolves.toBeUndefined()
      expect(f.deliver).toHaveBeenCalledTimes(1)
      expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }))
      const [recheck] = timers.mock.calls.find(([, delay]) => delay === 90_000)!
      recheck()
      await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
      expect(managed.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'run', 'reconcile'])
      expect(f.deliver).toHaveBeenCalledTimes(1)
      expect(f.traceStore.getTraces(10, 0).traces[0].spans[0]).toMatchObject({ details: { failure_kind: 'timeout' } })
    } finally { timers.mockRestore() }
  })

  it('shares a late check with the next distinct trigger and only starts that trigger after settlement', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout')
    let finish!: (result: AgentScheduleScriptResult) => void
    const receipt = new Promise<AgentScheduleScriptResult>(resolve => { finish = resolve })
    try {
      let runs = 0
      const managed = vi.fn(async (request: AgentScheduleScriptRequest): Promise<AgentScheduleScriptResult> => {
        if (request.operation === 'prepare') return { prepared: true, handle_id: managedHandle, domain: managedDomain }
        if (request.operation === 'reconcile') return receipt
        if (request.operation !== 'run') throw new Error('Unexpected request')
        return { outcome: { kind: 'exit', exit_code: 0, stdout_bytes: 0, stderr_bytes: 0,
          stdout_has_non_whitespace: false, output_tail: '', cleanup: ++runs === 1 ? 'unknown' : 'complete' } }
      })
      const f = await fixture(undefined, { managedScript: () => managed })
      await f.runner.admit(managedRun)
      await waitUntil(() => timers.mock.calls.some(([, delay]) => delay === 90_000))
      const later = f.runner.admit({ ...managedRun, triggerId: 'independent-later-trigger' })
      await waitUntil(() => managed.mock.calls.some(([request]) => request.operation === 'reconcile'))
      const [recheck] = timers.mock.calls.find(([, delay]) => delay === 90_000)!
      recheck()
      expect(managed.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'run', 'reconcile'])
      finish({ stopped: true })
      await later
      await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
      expect(managed.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'run', 'reconcile', 'prepare', 'run'])
      expect(f.deliver.mock.calls.map(([result]) => result.triggerId)).toEqual([managedRun.triggerId, 'independent-later-trigger'])
    } finally {
      finish({ stopped: false })
      timers.mockRestore()
    }
  })

  it.each(['replacement', 'shutdown'] as const)('keeps the marker if %s happens during the original-domain recheck', async (change) => {
    const timers = vi.spyOn(globalThis, 'setTimeout')
    let finish!: (result: AgentScheduleScriptResult) => void
    const receipt = new Promise<AgentScheduleScriptResult>(resolve => { finish = resolve })
    try {
      const managed = vi.fn(async (request: AgentScheduleScriptRequest): Promise<AgentScheduleScriptResult> => {
        if (request.operation === 'prepare') return { prepared: true, handle_id: managedHandle, domain: managedDomain }
        if (request.operation === 'reconcile') return receipt
        if (request.operation !== 'run') throw new Error('Unexpected request')
        return { outcome: { kind: 'exit', exit_code: 0, stdout_bytes: 0, stderr_bytes: 0,
          stdout_has_non_whitespace: false, output_tail: '', cleanup: 'unknown' } }
      })
      const f = await fixture(undefined, { managedScript: () => managed })
      await f.runner.admit(managedRun)
      await waitUntil(() => timers.mock.calls.some(([, delay]) => delay === 90_000))
      const later = f.runner.admit({ ...managedRun, triggerId: 'checked-replacement' })
      await waitUntil(() => managed.mock.calls.some(([request]) => request.operation === 'reconcile'))
      const markerPath = path.join(f.markerDir, managedRun.triggerId + '.json')
      const original = await fs.readFile(markerPath, 'utf8')
      const asWritten = change === 'replacement' ? JSON.stringify({ ...JSON.parse(original), created_at: 'changed' }) + '\n' : original
      if (change === 'replacement') await fs.writeFile(markerPath, asWritten)
      else await f.runner.stop()
      finish({ stopped: true })
      if (change === 'shutdown') await expect(later).rejects.toThrow('Schedule script runner is closing')
      else {
        await later
        expect(f.traceStore.getTraces(10, 0).traces[0].spans[0]).toMatchObject({ details: { outcome: 'skipped' } })
      }
      expect(await fs.readFile(markerPath, 'utf8')).toBe(asWritten)
      expect(managed.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'run', 'reconcile'])
    } finally {
      finish({ stopped: false })
      timers.mockRestore()
    }
  })

  it('cancels the original preparation when permission is revoked before committing input', async () => {
    const managed = vi.fn(async (request: AgentScheduleScriptRequest): Promise<AgentScheduleScriptResult> => {
      if (request.operation === 'prepare') return { prepared: true, handle_id: managedHandle, domain: managedDomain }
      if (request.operation === 'cancel') return { cancelled: true }
      throw new Error('Script dispatch must remain blocked')
    })
    const f = await fixture(undefined, { managedScript: () => managed })
    const revoked = Object.assign(new Error('Schedule authorization revoked'), { code: 'AGENT_SCHEDULE_AUTH_REVOKED' })
    await expect(f.runner.admit(managedRun, async () => { throw revoked })).rejects.toBe(revoked)
    await waitUntil(() => managed.mock.calls.length === 2)
    const [prepare, cancel] = managed.mock.calls.map(([request]) => request)
    expect(prepare.operation).toBe('prepare')
    expect(cancel).toEqual({ operation: 'cancel', preparation_id: 'preparation_id' in prepare ? prepare.preparation_id : null })
    expect(f.deliver).not.toHaveBeenCalled()
  })

  it('admits only after a 0600 marker exists, then records and delivers the bounded result', async () => {
    const f = await fixture(undefined, { readProcessIdentity: undefined })
    const source = "printf 'ok'; sleep 0.15; printf 'err' >&2"
    await f.runner.admit({
      scheduleId: 'schedule-1', triggerId: 'trigger-1', scheduleName: 'script one',
      source, sourceSha256: 'hash-1', timeoutSeconds: 2, deliverResult: true,
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })

    const markerPath = path.join(f.markerDir, 'trigger-1.json')
    // Windows reports emulated mode bits; this assertion is POSIX-specific.
    if (process.platform !== 'win32') expect((await fs.stat(markerPath)).mode & 0o777).toBe(0o600)
    const marker = await fs.readFile(markerPath, 'utf8')
    expect(marker).not.toContain(source)
    expect(JSON.parse(marker).process_start_identity).toMatch(/\|nonce=[0-9a-f-]{36}$/i)
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)

    expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({
      scheduleId: 'schedule-1', triggerId: 'trigger-1', outcome: 'succeeded', outputTail: 'okerr',
    }))
    const trace = f.traceStore.getTraces(10, 0).traces[0]
    expect(trace).toMatchObject({ status: 'completed', trigger: { type: 'schedule', source: 'schedule-1' } })
    expect(trace.spans.map((span) => [span.type, span.status])).toEqual([
      ['schedule_script_execution', 'completed'],
      ['schedule_result_delivery', 'completed'],
    ])
  })

  it('does not deliver a result when active marker admission fails', async () => {
    const f = await fixture(undefined, {
      readProcessIdentity: async () => { throw new Error('identity unavailable') },
    })

    await expect(f.runner.admit({
      scheduleId: 'schedule-admission-failure', triggerId: 'trigger-admission-failure',
      scheduleName: 'admission failure', source: 'printf should-not-run', sourceSha256: 'hash-admission-failure',
      timeoutSeconds: 2, deliverResult: true,
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })).rejects.toThrow('Schedule script admission failed')
    await f.runner.stop()

    expect(f.deliver).not.toHaveBeenCalled()
    const trace = f.traceStore.getTraces(10, 0).traces[0]
    expect(trace).toMatchObject({ status: 'failed' })
    expect(trace.spans.map((span) => [span.type, span.status])).toEqual([
      ['schedule_script_execution', 'failed'],
    ])
  })

  it('skips overlap without starting a second process and aborts the active tree on stop', async () => {
    const f = await fixture()
    const first = {
      scheduleId: 'schedule-2', triggerId: 'trigger-a', scheduleName: 'long script',
      source: 'sleep 5', sourceSha256: 'hash-a', timeoutSeconds: 10, deliverResult: false,
      targetSession: { channel_id: 'admin-web', session_id: 'system-tasks', type: 'private' as const },
    }
    await f.runner.admit(first)
    await f.runner.admit({ ...first, triggerId: 'trigger-b', sourceSha256: 'hash-b' })

    const skipped = f.traceStore.getTraces(10, 0).traces.find((trace) => trace.trigger.summary.includes('trigger-b'))
    expect(skipped).toMatchObject({ status: 'completed', outcome: { summary: expect.stringContaining('skipped') } })
    expect(skipped?.spans[0]).toMatchObject({
      type: 'schedule_script_execution', status: 'completed', details: { outcome: 'skipped' },
    })

    await f.runner.stop()
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
    const interrupted = f.traceStore.getTraces(10, 0).traces.find((trace) => trace.trigger.summary.includes('trigger-a'))
    expect(interrupted).toMatchObject({ status: 'failed', outcome: { summary: expect.stringContaining('interrupted') } })
  })

  it('scrubs credentials and keeps a valid UTF-8 50,000-byte delivery tail', async () => {
    const previousToken = process.env.CRABOT_TOKEN
    const previousAnthropicKey = process.env.ANTHROPIC_API_KEY
    process.env.CRABOT_TOKEN = 'must-not-leak'
    process.env.ANTHROPIC_API_KEY = 'provider-secret-must-not-leak'
    try {
      const f = await fixture()
      const source = "printf 'x%.0s' {1..50001}; printf '%s|%s' \"$CRABOT_TOKEN\" \"$ANTHROPIC_API_KEY\"; printf '😀'"
      await f.runner.admit({
        scheduleId: 'schedule-tail', triggerId: 'trigger-tail', scheduleName: 'tail',
        source, sourceSha256: 'hash-tail', timeoutSeconds: 2, deliverResult: true,
        targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
      })
      await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)

      const delivered = f.deliver.mock.calls[0][0]
      expect(Buffer.byteLength(delivered.outputTail, 'utf8')).toBeLessThanOrEqual(50_000)
      expect(delivered.outputTail.endsWith('😀')).toBe(true)
      expect(delivered.outputTail).not.toContain('\uFFFD')
      expect(delivered.outputTail).not.toContain('must-not-leak')
      expect(delivered.outputTail).not.toContain('provider-secret-must-not-leak')
      expect(JSON.stringify(f.traceStore.getTraces(10, 0).traces[0])).not.toContain(source)
    } finally {
      if (previousToken === undefined) delete process.env.CRABOT_TOKEN
      else process.env.CRABOT_TOKEN = previousToken
      if (previousAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = previousAnthropicKey
    }
  })

  it('keeps execution success independent from result delivery failure', async () => {
    const f = await fixture(vi.fn<(result: ScheduleScriptDelivery) => Promise<void>>()
      .mockRejectedValue(new Error('delivery unavailable')))
    await f.runner.admit({
      scheduleId: 'schedule-delivery', triggerId: 'trigger-delivery', scheduleName: 'delivery',
      source: 'exit 0', sourceSha256: 'hash-delivery', timeoutSeconds: 2, deliverResult: true,
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)

    const trace = f.traceStore.getTraces(10, 0).traces[0]
    expect(trace.status).toBe('completed')
    expect(trace.spans.map((span) => [span.type, span.status])).toEqual([
      ['schedule_script_execution', 'completed'],
      ['schedule_result_delivery', 'failed'],
    ])
  })

  it('recovers matching active processes without signalling a reused pid', async () => {
    const terminateProcess = vi.fn<(pid: number) => Promise<void>>().mockResolvedValue(undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const f = await fixture(undefined, {
      readProcessIdentity: async (pid) => pid === 101 ? 'same-start|nonce=nonce-a' : 'same-start|nonce=nonce-c',
      terminateProcess,
    })
    await fs.mkdir(f.markerDir, { recursive: true })
    const marker = (trigger_id: string, pid: number, nonce: string) => ({
      schema_version: 1,
      schedule_id: `schedule-${pid}`,
      trigger_id,
      source_sha256: `hash-${pid}`,
      pid,
      process_start_identity: `same-start|nonce=${nonce}`,
      created_at: NOW,
    })
    const NOW = '2026-09-10T00:00:00.000Z'
    await fs.writeFile(path.join(f.markerDir, 'matching.json'), JSON.stringify(marker('matching', 101, 'nonce-a')))
    await fs.writeFile(path.join(f.markerDir, 'reused.json'), JSON.stringify(marker('reused', 102, 'nonce-b')))

    await f.runner.recover()

    expect(terminateProcess).toHaveBeenCalledTimes(1)
    expect(terminateProcess).toHaveBeenCalledWith(101)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('identity mismatch'))
    expect(await fs.readdir(f.markerDir)).toEqual([])
    const traces = f.traceStore.getTraces(10, 0).traces
    expect(traces).toHaveLength(2)
    for (const trace of traces) expect(trace.spans[0].details).not.toHaveProperty('source')
    warn.mockRestore()
  })

  it('extracts the launcher nonce used in the process identity', () => {
    expect(parseScheduleScriptLauncherNonce(
      'node --crabot-schedule-launcher=123e4567-e89b-12d3-a456-426614174000 /bin/bash',
    )).toBe('123e4567-e89b-12d3-a456-426614174000')
    expect(() => parseScheduleScriptLauncherNonce('bash -s')).toThrow('schedule script launcher nonce unavailable')
  })
  it('does not classify a resource-limited zero exit as successful or change its delivery target', async () => {
    const f = await fixture(undefined, { runProcess: async spec => {
      await spec.beforeStdin?.({ pid: 777 } as import('node:child_process').ChildProcess)
      return { kind: 'resource_limit', exitCode: 0, signal: null, stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0,
        resources: { status: 'limit', exit_code: 0, signal: null, memory_events: {}, pids_events: { max: 1 }, memory_peak_bytes: 0, cleanup: 'complete' } }
    } })
    const targetSession = { channel_id: 'telegram', session_id: 'private-1', type: 'private' as const }
    await f.runner.admit({ scheduleId: 's-resource', triggerId: 't-resource', scheduleName: 'resource', source: 'fixture', sourceSha256: 'original-source',
      timeoutSeconds: 2, deliverResult: true, targetSession })
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
    expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed', targetSession, sourceSha256: 'original-source', exitCode: 0 }))
    expect(f.traceStore.getTraces(10, 0).traces[0].spans[0].details).toMatchObject({ outcome: 'failed', failure_kind: 'resource_limit', resource_result: { cleanup: 'complete' } })
  })

  it.each([null, 0, { version: 0 }])('retains unverifiable scope %j without signalling a PID or claiming recovery', async resource_scope => {
    const terminateProcess = vi.fn().mockResolvedValue(undefined)
    const f = await fixture(undefined, { terminateProcess })
    await fs.mkdir(f.markerDir, { recursive: true })
    const marker = { schema_version: 1, schedule_id: 's', trigger_id: 't', source_sha256: 'original', pid: 101,
      process_start_identity: 'old', created_at: new Date().toISOString(), resource_scope }
    await fs.writeFile(path.join(f.markerDir, 'unknown.json'), JSON.stringify(marker))
    await f.runner.recover()
    expect(terminateProcess).not.toHaveBeenCalled()
    expect(await fs.readdir(f.markerDir)).toEqual(['unknown.json'])
    expect(f.traceStore.getTraces(10, 0).traces).toHaveLength(0)
  })

  it('retains marker and overlap admission when resource cleanup is unknown', async () => {
    let executions = 0
    const f = await fixture(undefined, { runProcess: async spec => {
      executions++
      await spec.beforeStdin?.({ pid: 777 } as import('node:child_process').ChildProcess)
      return { kind: 'resource_limit', exitCode: null, signal: null, stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0,
        resources: { status: 'unknown', exit_code: null, signal: null, memory_events: {}, pids_events: {}, memory_peak_bytes: null, cleanup: 'unknown' } }
    } })
    const run = { scheduleId: 's-unknown', triggerId: 't-unknown', scheduleName: 'unknown', source: 'fixture', sourceSha256: 'original',
      timeoutSeconds: 2, deliverResult: true, targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' as const } }
    await f.runner.admit(run)
    await waitUntil(() => f.deliver.mock.calls.length === 1)
    await f.runner.admit({ ...run, triggerId: 'next-trigger' })
    expect(executions).toBe(1)
    expect(await fs.readdir(f.markerDir)).toEqual(['t-unknown.json'])
  })

  it('skips delivery and omits output_tail when non_empty exits 0 with empty or whitespace stdout (ignoring stderr)', async () => {
    const f = await fixture()
    await f.runner.admit({
      scheduleId: 's-empty-ws', triggerId: 't-empty-ws', scheduleName: 'empty-ws',
      source: "printf '  \\n\\t\\r\\n'; printf 'warn on stderr\\n' >&2",
      sourceSha256: 'hash-empty-ws', timeoutSeconds: 2, deliverResult: true, deliverCondition: 'non_empty',
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)

    expect(f.deliver).not.toHaveBeenCalled()
    const trace = f.traceStore.getTraces(10, 0).traces[0]
    expect(trace.status).toBe('completed')
    expect(trace.spans.map((span) => [span.type, span.status])).toEqual([
      ['schedule_script_execution', 'completed'],
    ])
    const details = trace.spans[0].details as Record<string, unknown>
    expect(details.delivery_skipped).toBe('empty_output')
    expect(details.stderr_bytes).toBeGreaterThan(0)
    expect(details).not.toHaveProperty('output_tail')
  })

  it('delivers under non_empty when stdout has early content followed by >50KB trailing whitespace', async () => {
    const f = await fixture()
    await f.runner.admit({
      scheduleId: 's-tail-ws', triggerId: 't-tail-ws', scheduleName: 'tail-ws',
      source: "printf 'ALERT'; printf ' %.0s' {1..50500}; printf 'err-note' >&2",
      sourceSha256: 'hash-tail-ws', timeoutSeconds: 5, deliverResult: true, deliverCondition: 'non_empty',
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)

    expect(f.deliver).toHaveBeenCalledTimes(1)
    expect(f.deliver.mock.calls[0][0]).toMatchObject({
      outcome: 'succeeded',
      outputTail: expect.stringContaining('err-note'),
    })
    const trace = f.traceStore.getTraces(10, 0).traces[0]
    expect(trace.spans.map((span) => [span.type, span.status])).toEqual([
      ['schedule_script_execution', 'completed'],
      ['schedule_result_delivery', 'completed'],
    ])
    expect(trace.spans[0].details).toHaveProperty('output_tail')
    expect(trace.spans[0].details).not.toHaveProperty('delivery_skipped')
  })

  it('handles multi-byte UTF-8 split across stdout chunks for non_empty', async () => {
    const ideographicSpace = Buffer.from('\u3000', 'utf8') // E3 80 80
    const fBlank = await fixture(undefined, {
      runProcess: async (spec) => {
        await spec.beforeStdin?.({ pid: 778 } as import('node:child_process').ChildProcess)
        spec.onStdoutChunk?.(ideographicSpace.subarray(0, 2))
        spec.onStdoutChunk?.(ideographicSpace.subarray(2))
        return { kind: 'exit', exitCode: 0, signal: null, stdout: '\u3000', stderr: '', stdoutBytes: 3, stderrBytes: 0 }
      },
    })
    await fBlank.runner.admit({
      scheduleId: 's-utf8-ws', triggerId: 't-utf8-ws', scheduleName: 'utf8-ws',
      source: 'fixture', sourceSha256: 'hash-utf8-ws', timeoutSeconds: 2,
      deliverResult: true, deliverCondition: 'non_empty',
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(async () => (await fs.readdir(fBlank.markerDir)).length === 0)
    expect(fBlank.deliver).not.toHaveBeenCalled()
    expect((fBlank.traceStore.getTraces(10, 0).traces[0].spans[0].details as Record<string, unknown>).delivery_skipped).toBe('empty_output')

    const cjkChar = Buffer.from('中', 'utf8') // E4 B8 AD
    const fNonBlank = await fixture(undefined, {
      runProcess: async (spec) => {
        await spec.beforeStdin?.({ pid: 779 } as import('node:child_process').ChildProcess)
        spec.onStdoutChunk?.(cjkChar.subarray(0, 2))
        spec.onStdoutChunk?.(cjkChar.subarray(2))
        return { kind: 'exit', exitCode: 0, signal: null, stdout: '中', stderr: '', stdoutBytes: 3, stderrBytes: 0 }
      },
    })
    await fNonBlank.runner.admit({
      scheduleId: 's-utf8-ok', triggerId: 't-utf8-ok', scheduleName: 'utf8-ok',
      source: 'fixture', sourceSha256: 'hash-utf8-ok', timeoutSeconds: 2,
      deliverResult: true, deliverCondition: 'non_empty',
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(async () => (await fs.readdir(fNonBlank.markerDir)).length === 0)
    expect(fNonBlank.deliver).toHaveBeenCalledWith(expect.objectContaining({ outputTail: '中' }))
  })

  it('delivers under non_empty on nonzero exit, timeout, and stop() interruption even when stdout is empty', async () => {
    const f = await fixture()
    await f.runner.admit({
      scheduleId: 's-nonzero', triggerId: 't-nonzero', scheduleName: 'nonzero',
      source: 'exit 2', sourceSha256: 'hash-nonzero', timeoutSeconds: 2,
      deliverResult: true, deliverCondition: 'non_empty',
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
    expect(f.deliver).toHaveBeenLastCalledWith(expect.objectContaining({
      triggerId: 't-nonzero', outcome: 'failed', exitCode: 2,
    }))

    await f.runner.admit({
      scheduleId: 's-timeout', triggerId: 't-timeout', scheduleName: 'timeout',
      source: 'sleep 5', sourceSha256: 'hash-timeout', timeoutSeconds: 0.1,
      deliverResult: true, deliverCondition: 'non_empty',
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(() => f.deliver.mock.calls.length === 2, 4_000)
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
    expect(f.deliver).toHaveBeenLastCalledWith(expect.objectContaining({
      triggerId: 't-timeout', outcome: 'failed',
    }))

    await f.runner.admit({
      scheduleId: 's-interrupt', triggerId: 't-interrupt', scheduleName: 'interrupt',
      source: 'sleep 5', sourceSha256: 'hash-interrupt', timeoutSeconds: 10,
      deliverResult: true, deliverCondition: 'non_empty',
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await f.runner.stop()
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
    expect(f.deliver).toHaveBeenLastCalledWith(expect.objectContaining({
      triggerId: 't-interrupt', outcome: 'interrupted',
    }))
  })

  it('supports on_error (skips succeeded even with stdout, delivers on failure) and preserves always default', async () => {
    const f = await fixture()
    await f.runner.admit({
      scheduleId: 's-on-err-ok', triggerId: 't-on-err-ok', scheduleName: 'on-err-ok',
      source: "printf 'non-empty-but-ok'", sourceSha256: 'hash-on-err-ok', timeoutSeconds: 2,
      deliverResult: true, deliverCondition: 'on_error',
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
    expect(f.deliver).not.toHaveBeenCalled()
    const skippedTrace = f.traceStore.getTraces(10, 0).traces[0]
    expect(skippedTrace.spans.map((span) => [span.type, span.status])).toEqual([
      ['schedule_script_execution', 'completed'],
    ])
    expect(skippedTrace.spans[0].details).toMatchObject({ delivery_skipped: 'succeeded_on_error' })
    expect(skippedTrace.spans[0].details).not.toHaveProperty('output_tail')

    await f.runner.admit({
      scheduleId: 's-on-err-fail', triggerId: 't-on-err-fail', scheduleName: 'on-err-fail',
      source: 'exit 1', sourceSha256: 'hash-on-err-fail', timeoutSeconds: 2,
      deliverResult: true, deliverCondition: 'on_error',
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
    expect(f.deliver).toHaveBeenCalledTimes(1)
    expect(f.deliver.mock.calls[0][0]).toMatchObject({ triggerId: 't-on-err-fail', outcome: 'failed' })

    // Backward compatibility: deliverResult: true without deliverCondition defaults to 'always'
    await f.runner.admit({
      scheduleId: 's-default-always', triggerId: 't-default-always', scheduleName: 'default-always',
      source: 'exit 0', sourceSha256: 'hash-always', timeoutSeconds: 2,
      deliverResult: true,
      targetSession: { channel_id: 'telegram', session_id: 'private-1', type: 'private' },
    })
    await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
    expect(f.deliver).toHaveBeenCalledTimes(2)
    expect(f.deliver.mock.calls[1][0]).toMatchObject({ triggerId: 't-default-always', outcome: 'succeeded' })
  })

  it('persists and settles schema_version 2 markers on win32 without opening the directory handle', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const open = vi.spyOn(fs, 'open')
    const managed = vi.fn(async (request: AgentScheduleScriptRequest): Promise<AgentScheduleScriptResult> => {
      if (request.operation === 'prepare') return { prepared: true, handle_id: managedHandle, domain: managedDomain }
      if (request.operation !== 'run') throw new Error('Unexpected request')
      return { outcome: { kind: 'exit', exit_code: 0, stdout_bytes: 2, stderr_bytes: 0,
        stdout_has_non_whitespace: true, output_tail: 'ok', cleanup: 'complete' } }
    })
    try {
      const f = await fixture(undefined, { managedScript: () => managed })
      await f.runner.admit(managedRun)
      await waitUntil(async () => (await fs.readdir(f.markerDir)).length === 0)
      expect(open.mock.calls.some(([targetPath]) => String(targetPath) === f.markerDir)).toBe(false)
      expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'succeeded', outputTail: 'ok' }))
    } finally {
      open.mockRestore()
      platform.mockRestore()
    }
  })

})
