import { afterEach, expect, it, vi } from 'vitest'
import { createLegacyLinuxExecutionServices as createLinuxExecutionServices } from './execution-linux-service.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'

const network = vi.hoisted(() => ({ construct: vi.fn(), control: vi.fn(() => true) }))
vi.mock('./execution-linux-network.js', () => ({ LinuxExecutionManagementNetwork: class {
  constructor(...args: unknown[]) { network.construct(...args) }
  verifyControl = network.control
  get lastFailure() { return 'CONTROL_NAMESPACE' }
} }))
vi.mock('./durable-execution-resource-ledger.js', () => ({ DurableExecutionResourceLedger: vi.fn() }))
afterEach(() => { vi.restoreAllMocks();vi.mocked(DurableExecutionResourceLedger).mockReset();network.construct.mockReset();network.control.mockReset().mockReturnValue(true) })

function fixture() {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'getuid').mockReturnValue(0)
  const configuration = { state: '/var/lib/crabot-execution', capacity: { memory_bytes: 1000, pids: 10 },
    instance_limits: new Map(), records: { ledger_bytes: 8192 }, baselines: [] } as unknown as Parameters<typeof createLinuxExecutionServices>[0]
  const qualifyControl = vi.fn(async () => true), assertOwner = vi.fn()
  const native = { inspectProcess: vi.fn((pid: number) => ({ pid, parent: 1, owner: '0', started: 'original', executable: '/fixed/node' })) }
  const dependencies = { qualifyControl, native, network: { anchor: { pid: 1400, parent: 1, owner: '0', started: 'anchor', executable: '/usr/bin/sleep' }, backend: vi.fn(() => null) } } as unknown as Parameters<typeof createLinuxExecutionServices>[1]
  return { configuration, dependencies, qualifyControl, assertOwner,
    open: () => createLinuxExecutionServices(configuration, dependencies, 'generation', assertOwner) }
}

it.each([false, undefined])('does not load or mutate platform state without a literal true qualification: %s', async result => {
  const f = fixture();f.qualifyControl.mockResolvedValue(result as boolean)
  await expect(f.open()).rejects.toMatchObject({ code: 'NOT_READY' })
  expect(DurableExecutionResourceLedger).not.toHaveBeenCalled()
  expect(network.construct).not.toHaveBeenCalled()
})

it('rejects an unverified management namespace before reading or initializing shared state', async () => {
  const f = fixture();network.control.mockReturnValue(false)
  await expect(f.open()).rejects.toMatchObject({ code: 'NOT_READY', stage: 'management_network', reason: 'CONTROL_NAMESPACE' })
  expect(network.construct).toHaveBeenCalledOnce();expect(DurableExecutionResourceLedger).not.toHaveBeenCalled()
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
