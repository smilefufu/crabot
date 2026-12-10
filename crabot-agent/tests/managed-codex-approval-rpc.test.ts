import { expect, it, vi } from 'vitest'
import { UnifiedAgent } from '../src/unified-agent.js'

const target = { worker_id: 'w-22222222-2222-4222-8222-222222222222', incarnation_id: '11111111-1111-4111-8111-111111111111' }

it('keeps runtime configuration admission on both sides of the original task verification', async () => {
  const current = vi.fn(() => {}), verify = vi.fn(async () => ({ verified: true as const }))
  const app = Object.assign(Object.create(UnifiedAgent.prototype), { assertRuntimeExecutionAdmission: current,
    requireManagerStack: () => ({ harness: { verifyManagedCodexWorker: verify } }) })
  await expect(app.handleVerifyManagedCodexWorker(target)).resolves.toEqual({ verified: true })
  expect(current).toHaveBeenCalledTimes(2)
  expect(verify).toHaveBeenCalledWith(target)
  current.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('AGENT_RUNTIME_CONFIG_STALE') })
  await expect(app.handleVerifyManagedCodexWorker(target)).rejects.toThrow('AGENT_RUNTIME_CONFIG_STALE')
  current.mockImplementationOnce(() => { throw new Error('AGENT_SHUTTING_DOWN') })
  await expect(app.handleVerifyManagedCodexWorker(target)).rejects.toThrow('AGENT_SHUTTING_DOWN')
  expect(verify).toHaveBeenCalledTimes(2)
})
