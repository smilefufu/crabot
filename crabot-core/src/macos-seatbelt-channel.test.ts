import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createMacSeatbeltReceipt } from './macos-seatbelt-receipt.js'
import { createMacSeatbeltShellBackend, openMacSeatbeltShell } from './macos-seatbelt-channel.js'

it.skipIf(process.platform !== 'darwin' || !process.getuid?.())('withdraws the original FD if the workspace, Agent or installed work programs changed before launch', async () => {
  const directory = fs.realpathSync(fs.mkdtempSync('/private/tmp/crabot-mac-cancel-shell-'))
  try {
    const domainId = randomUUID(), binding = 'b'.repeat(64)
    const receipt = createMacSeatbeltReceipt(directory, domainId, binding)
    const authority = {
      programs: { coreRoot: directory, python: directory + '/unused', assertCurrent: vi.fn() }, privateDirectory: directory, workspace: directory,
      receipt, domainId, binding, resources: { pids: 3, memory_bytes: 1048576, nano_cpus: 250000000 },
      limits: { cpu_seconds: 2, file_bytes: 524288, file_descriptors: 64, timeout_ms: 5000 },
      assertCurrent: vi.fn(async () => {}), confirmPrepared: vi.fn(), recordSourceOffer: vi.fn(),
      settlement: { confirmWorkStopped: vi.fn(() => false), requireWorkspace: vi.fn(async () => directory) },
    }
    const request = { operation: 'prepare' as const, attempt_id: randomUUID(), task_workspace: {
      layout: 'default_task' as const, device: '1', inode: '2', worker_id: 'w-' + randomUUID() }, stdin_bytes: 1, source_sha256: 'c'.repeat(64) }
    const allowed = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw Error('withdrawn') })
    await expect(openMacSeatbeltShell(authority, request, () => {}, allowed, new AbortController().signal)).rejects.toThrow('withdrawn')
    expect(() => fs.fstatSync(receipt.fd)).toThrow()
    expect(authority.assertCurrent).toHaveBeenCalledOnce()
    expect(authority.settlement.requireWorkspace).toHaveBeenCalledWith(request.task_workspace)
    expect(authority.confirmPrepared).not.toHaveBeenCalled()
    expect(authority.recordSourceOffer).not.toHaveBeenCalled()
    expect(fs.readFileSync(directory + '/' + domainId + '.receipt', 'utf8')).toBe(binding + '\n')

    const otherDomain = randomUUID(), other = createMacSeatbeltReceipt(directory, otherDomain, binding)
    authority.settlement.requireWorkspace.mockResolvedValueOnce(directory + '/registered')
    await expect(openMacSeatbeltShell({ ...authority, receipt: other, domainId: otherDomain },
      request, () => {}, () => {}, new AbortController().signal)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(() => fs.fstatSync(other.fd)).toThrow()
    expect(authority.confirmPrepared).not.toHaveBeenCalled()
    expect(authority.recordSourceOffer).not.toHaveBeenCalled()
    expect(fs.readFileSync(directory + '/' + otherDomain + '.receipt', 'utf8')).toBe(binding + '\n')

    const thirdDomain = randomUUID(), third = createMacSeatbeltReceipt(directory, thirdDomain, binding)
    authority.programs.assertCurrent.mockImplementationOnce(() => { throw Error('original work program changed') })
    await expect(openMacSeatbeltShell({ ...authority, receipt: third, domainId: thirdDomain },
      request, () => {}, () => {}, new AbortController().signal)).rejects.toThrow('original work program changed')
    expect(() => fs.fstatSync(third.fd)).toThrow()
    expect(authority.recordSourceOffer).not.toHaveBeenCalled()
    expect(fs.readFileSync(directory + '/' + thirdDomain + '.receipt', 'utf8')).toBe(binding + '\n')
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

it('checks the current Agent, original programs and current workspace before reserving any native work', async () => {
  const request = { operation: 'prepare' as const, attempt_id: randomUUID(), stdin_bytes: 11, source_sha256: 'b'.repeat(64),
    task_workspace: { layout: 'default_task' as const, device: '2', inode: '3', worker_id: 'w-' + randomUUID() } }
  const execution = 'builtin-shell-' + request.attempt_id
  const ledger = {
    requireWorkspace: vi.fn(async () => '/original/workspace'), reserve: vi.fn(() => ({ status: 'capacity_wait' as const, scope: 'platform' as const })),
    commit: vi.fn(), createReceipt: vi.fn(), recordSourceOffer: vi.fn(), confirmWorkStopped: vi.fn(), channelEnded: vi.fn(),
  }
  const installed = {
    selected: { assertCurrent: vi.fn() }, programs: { coreRoot: '/original/core', python: '/original/core/python', assertCurrent: vi.fn() },
    budget: { work: { pids: 8, memory_bytes: 134217728, nano_cpus: 250000000 },
      shell: { cpu_seconds: 3, file_bytes: 1048576, file_descriptors: 64, timeout_ms: 5000 } },
  }
  const backend = createMacSeatbeltShellBackend(installed, ledger, '/original/private')
  const verify = vi.fn(), allowed = vi.fn(), signal = new AbortController()
  await expect(backend.open(request, execution + '-other', verify, allowed, signal.signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(backend.open(request, execution, verify, allowed, AbortSignal.abort())).rejects.toThrow()
  verify.mockImplementationOnce(() => { throw Error('original Agent changed') })
  await expect(backend.open(request, execution, verify, allowed, signal.signal)).rejects.toThrow('original Agent changed')
  ledger.requireWorkspace.mockRejectedValueOnce(Error('workspace changed'))
  await expect(backend.open(request, execution, verify, allowed, signal.signal)).rejects.toThrow('workspace changed')
  installed.programs.assertCurrent.mockImplementationOnce(() => { throw Error('fixed program changed') })
  await expect(backend.open(request, execution, verify, allowed, signal.signal)).rejects.toThrow('fixed program changed')
  let revoked = false
  ledger.requireWorkspace.mockImplementationOnce(async () => { revoked = true; return '/original/workspace' })
  await expect(backend.open(request, execution, verify, () => { if (revoked) throw Error('revoked while opening') }, signal.signal))
    .rejects.toThrow('revoked while opening')
  expect(ledger.reserve).not.toHaveBeenCalled()
  await expect(backend.open(request, execution, verify, allowed, signal.signal)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
  expect(ledger.reserve.mock.calls).toEqual([[execution, { pids: 8, memory_bytes: 134217728 }]])
  expect(ledger.commit).not.toHaveBeenCalled()
  expect(ledger.createReceipt).not.toHaveBeenCalled()
})
