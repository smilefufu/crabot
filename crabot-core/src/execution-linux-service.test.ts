import { afterEach, expect, it, vi } from 'vitest'
import { createLinuxExecutionServices } from './execution-linux-service.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'

vi.mock('./durable-execution-resource-ledger.js', () => ({ DurableExecutionResourceLedger: vi.fn() }))
afterEach(() => { vi.restoreAllMocks();vi.mocked(DurableExecutionResourceLedger).mockReset() })

function fixture() {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'getuid').mockReturnValue(0)
  const configuration = { state: '/var/lib/crabot-execution', capacity: { memory_bytes: 1000, pids: 10 },
    instance_limits: new Map(), records: { ledger_bytes: 8192 }, baselines: [] } as unknown as Parameters<typeof createLinuxExecutionServices>[0]
  const qualifyControl = vi.fn(async () => true), assertOwner = vi.fn()
  const dependencies = { qualifyControl } as unknown as Parameters<typeof createLinuxExecutionServices>[1]
  return { configuration, dependencies, qualifyControl, assertOwner,
    open: () => createLinuxExecutionServices(configuration, dependencies, 'generation', assertOwner) }
}

it.each([false, undefined])('does not load or mutate platform state without a literal true qualification: %s', async result => {
  const f = fixture();f.qualifyControl.mockResolvedValue(result as boolean)
  await expect(f.open()).rejects.toMatchObject({ code: 'NOT_READY' })
  expect(DurableExecutionResourceLedger).not.toHaveBeenCalled()
})

it('does not load state when asynchronous control qualification fails', async () => {
  const f = fixture();f.qualifyControl.mockRejectedValue(new Error('native boundary unavailable'))
  await expect(f.open()).rejects.toThrow('native boundary unavailable')
  expect(DurableExecutionResourceLedger).not.toHaveBeenCalled()
})

it('rechecks actual ownership after the qualification wait before loading any state', async () => {
  const f = fixture();f.assertOwner.mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('owner revoked') })
  await expect(f.open()).rejects.toThrow('owner revoked')
  expect(f.qualifyControl).toHaveBeenCalledOnce();expect(DurableExecutionResourceLedger).not.toHaveBeenCalled()
})

it('propagates a missing recovery journal and never initializes replacement state', async () => {
  const f = fixture(), missing = Object.assign(new Error('original ledger missing'), { code: 'ENOENT' })
  vi.mocked(DurableExecutionResourceLedger).mockImplementation(() => { throw missing })
  await expect(f.open()).rejects.toBe(missing)
  expect(DurableExecutionResourceLedger).toHaveBeenCalledOnce()
})
