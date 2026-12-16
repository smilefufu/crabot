import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createMacSeatbeltReceipt } from './macos-seatbelt-receipt.js'
import { openMacSeatbeltShell } from './macos-seatbelt-channel.js'

it.skipIf(process.platform !== 'darwin' || !process.getuid?.())('withdraws the original FD when the workspace or Agent is no longer current before launch', async () => {
  const directory = fs.realpathSync(fs.mkdtempSync('/private/tmp/crabot-mac-cancel-shell-'))
  try {
    const domainId = randomUUID(), binding = 'b'.repeat(64)
    const receipt = createMacSeatbeltReceipt(directory, domainId, binding)
    const authority = {
      coreRoot: directory, python: directory + '/unused', privateDirectory: directory, workspace: directory,
      receipt, domainId, binding, resources: { pids: 3, memory_bytes: 1048576 },
      limits: { cpu_seconds: 2, file_bytes: 524288, file_descriptors: 64, timeout_ms: 5000 },
      assertCurrent: vi.fn(async () => {}), confirmPrepared: vi.fn(), recordSourceOffer: vi.fn(),
      settlement: { confirmWorkStopped: vi.fn(() => false) },
    }
    const request = { operation: 'prepare' as const, attempt_id: randomUUID(), task_workspace: {
      layout: 'default_task' as const, device: '1', inode: '2', worker_id: 'w-' + randomUUID() }, stdin_bytes: 1, source_sha256: 'c'.repeat(64) }
    const allowed = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw Error('withdrawn') })
    await expect(openMacSeatbeltShell(authority, request, () => {}, allowed, new AbortController().signal)).rejects.toThrow('withdrawn')
    expect(() => fs.fstatSync(receipt.fd)).toThrow()
    expect(authority.assertCurrent).toHaveBeenCalledOnce()
    expect(authority.confirmPrepared).not.toHaveBeenCalled()
    expect(authority.recordSourceOffer).not.toHaveBeenCalled()
    expect(fs.readFileSync(directory + '/' + domainId + '.receipt', 'utf8')).toBe(binding + '\n')
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})
