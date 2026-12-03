import { describe, expect, it, vi } from 'vitest'
import AdminModule from './index.js'

function createSubject(): any {
  const subject = Object.create(AdminModule.prototype) as any
  subject.managementOnly = true
  subject.cutoverActivated = false
  subject.cutoverAttempt = null
  subject.cutoverRecoveryReason = null
  subject.config = { moduleId: 'admin-web' }
  subject.voiceAdmin = { replayPending: vi.fn().mockResolvedValue(undefined), stop: vi.fn() }
  subject.publishAgentConfigInvalidation = vi.fn().mockResolvedValue(undefined)
  subject.pushProxyConfigToModule = vi.fn().mockResolvedValue(undefined)
  return subject
}

describe('D3A: core Agent cutover wakeup and single-flight retry', () => {
  it('module_manager.module_started (crabot-agent) wakes waitForCoreAgentReady immediately and updates agentPort', async () => {
    const subject = createSubject()
    let healthCalls = 0
    subject.agentPort = null
    subject.ensureAgentPort = vi.fn(async () => subject.agentPort)
    subject.rpcClient = {
      call: vi.fn(async (port: number, method: string) => {
        if (method === 'health') {
          healthCalls += 1
          return { status: 'healthy', details: { llm_status: 'ready' }, port }
        }
        return {}
      }),
    }

    const startedAt = Date.now()
    const waiting = (AdminModule.prototype as any).waitForCoreAgentReady.call(subject, { attempts: 3, delayMs: 5_000 })
    // Yield so the first attempt observes missing agentPort and sleeps.
    await new Promise((resolve) => setTimeout(resolve, 20))
    await (AdminModule.prototype as any).onEvent.call(subject, {
      type: 'module_manager.module_started',
      payload: { module_id: 'crabot-agent', module_type: 'agent', port: 19321 },
    })

    await expect(waiting).resolves.toBeUndefined()
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(subject.agentPort).toBe(19321)
    expect(healthCalls).toBe(1)
  })

  it('scheduleCoreAgentCutoverRetry runs single-flight, cancels timer on module_started, and invokes onRecovered once', async () => {
    const subject = createSubject()
    let releaseFirst!: () => void
    let attempts = 0
    subject.completeCoreAgentCutover = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve })
        throw new Error('still booting')
      }
      subject.cutoverActivated = true
    })
    const onRecovered = vi.fn()

    subject.scheduleCoreAgentCutoverRetry({ retryDelayMs: 5_000, onRecovered })
    expect(subject.cutoverRetryTimer).toBeDefined()

    // Wake while waiting on the 5s retry timer -> starts attempt 1 immediately.
    await (AdminModule.prototype as any).onEvent.call(subject, {
      type: 'module_manager.module_started',
      payload: { module_id: 'crabot-agent', module_type: 'agent', port: 19322 },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(attempts).toBe(1)
    expect(subject.cutoverRetryTimer).toBeUndefined()

    // Second wakeup while attempt 1 is in-flight queues one serialized follow-up rather than overlapping.
    await (AdminModule.prototype as any).onEvent.call(subject, {
      type: 'module_manager.module_started',
      payload: { module_id: 'crabot-agent', module_type: 'agent', port: 19322 },
    })
    expect(attempts).toBe(1)

    releaseFirst()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(attempts).toBe(2)
    expect(subject.cutoverActivated).toBe(true)
    expect(onRecovered).toHaveBeenCalledTimes(1)
    expect(subject.cutoverRetryTimer).toBeUndefined()
    expect(subject.cutoverRetryTrigger).toBeNull()
  })

  it('onStop() clears cutoverRetryTimer and aborts sleeping waitForCoreAgentReady without scheduling further retries', async () => {
    const subject = createSubject()
    subject.onboardingManager = { shutdown: vi.fn().mockResolvedValue(undefined) }
    subject.workspaceService = { close: vi.fn().mockResolvedValue(undefined) }
    subject.desktopSessions = { close: vi.fn().mockResolvedValue(undefined) }
    subject.computerUseSetup = { close: vi.fn().mockResolvedValue(undefined) }
    subject.scheduleEngine = { stop: vi.fn() }
    subject.saveData = vi.fn().mockResolvedValue(undefined)
    subject.browserManager = { stop: vi.fn().mockResolvedValue(undefined) }
    subject.chatManager = { close: vi.fn() }
    subject.voiceGateway = { close: vi.fn() }
    subject.completeCoreAgentCutover = vi.fn().mockRejectedValue(new Error('pending'))
    subject.scheduleCoreAgentCutoverRetry({ retryDelayMs: 5_000 })
    expect(subject.cutoverRetryTimer).toBeDefined()

    subject.ensureAgentPort = vi.fn(async () => null)
    subject.rpcClient = { call: vi.fn() }
    const waiting = (AdminModule.prototype as any).waitForCoreAgentReady.call(subject, { attempts: 3, delayMs: 5_000 })
    await new Promise((resolve) => setTimeout(resolve, 20))

    const stopAt = Date.now()
    await (AdminModule.prototype as any).onStop.call(subject)
    await expect(waiting).rejects.toThrow('Core Agent readiness timed out: admin module stopped')
    expect(Date.now() - stopAt).toBeLessThan(1_000)
    expect(subject.cutoverRetryStopped).toBe(true)
    expect(subject.cutoverRetryTimer).toBeUndefined()
    expect(subject.cutoverRetryTrigger).toBeNull()
    expect(subject.completeCoreAgentCutover).not.toHaveBeenCalled()
  })
})
