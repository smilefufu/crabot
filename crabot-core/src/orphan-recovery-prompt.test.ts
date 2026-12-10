import { describe, expect, it, vi } from 'vitest'
import { createOrphanTerminationConfirmer, createStaleManagedRecordConfirmer } from './orphan-recovery-prompt.js'
import type { OrphanTerminationCandidate } from './module-runtime-registry.js'

const orphanCandidate: OrphanTerminationCandidate = {
  record: {
    schema_version: 1,
    instance_id: 'instance-1',
    runtime_id: 'runtime-1',
    module_id: 'crabot-agent',
    root_pid: 100,
    process_start_identity: 'root-start',
    module_port: 19003,
    created_at: '2026-08-17T00:00:00.000Z',
  },
  record_path: 'C:\\crabot\\records\\runtime-1.json',
  listener: {
    pid: 200,
    process_name: 'node.exe',
    command_line: 'node dist/main.js',
    process_start_identity: 'listener-start',
  },
}

describe('createOrphanTerminationConfirmer', () => {
  it('is unavailable for non-interactive startup', () => {
    expect(createOrphanTerminationConfirmer({ interactive: false })).toBeUndefined()
  })

  it.each(['y', 'Y', 'yes', ' YES '])('accepts explicit approval %j', async answer => {
    const write = vi.fn()
    const confirm = createOrphanTerminationConfirmer({
      interactive: true,
      ask: async () => answer,
      write,
    })

    await expect(confirm!(orphanCandidate)).resolves.toBe(true)
    expect(write).toHaveBeenCalledWith(expect.stringContaining('listener_pid: 200'))
  })

  it.each(['', 'n', 'no', 'anything else'])('declines answer %j', async answer => {
    const confirm = createOrphanTerminationConfirmer({
      interactive: true,
      ask: async () => answer,
      write: () => undefined,
    })

    await expect(confirm!(orphanCandidate)).resolves.toBe(false)
  })
})

describe('createStaleManagedRecordConfirmer', () => {
  const candidate = {
    record: {
      schema_version: 2 as const,
      instance_id: 'instance-1',
      runtime_id: 'runtime-1',
      module_id: 'crabot-agent',
      root_pid: 72912,
      process_start_identity: 'win32:2026-12-10T03:37:33.4562290Z',
      module_port: 19003,
      rpc_transport: 'ipc' as const,
      created_at: '2026-12-10T03:37:33.555Z',
    },
    record_path: 'D:\\Crabot\\data\\module-runtime-registry\\records\\runtime-1.json',
  }

  it('disables prompting in non-interactive mode or when CRABOT_ORPHAN_RECOVERY_INTERACTIVE=0', async () => {
    expect(createStaleManagedRecordConfirmer({ interactive: false })).toBeUndefined()
    const previous = process.env.CRABOT_ORPHAN_RECOVERY_INTERACTIVE
    process.env.CRABOT_ORPHAN_RECOVERY_INTERACTIVE = '0'
    try {
      expect(createStaleManagedRecordConfirmer()).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env.CRABOT_ORPHAN_RECOVERY_INTERACTIVE
      else process.env.CRABOT_ORPHAN_RECOVERY_INTERACTIVE = previous
    }
  })

  it('prints candidate metadata and accepts only explicit y/yes confirmation', async () => {
    const output: string[] = []
    const approve = createStaleManagedRecordConfirmer({
      interactive: true,
      write: msg => output.push(msg),
      ask: async () => 'YES',
    })!
    expect(await approve(candidate)).toBe(true)
    const rendered = output.join('')
    expect(rendered).toContain('crabot-agent')
    expect(rendered).toContain('runtime-1')
    expect(rendered).toContain('72912')
    expect(rendered).toContain('ipc')
    expect(rendered).toContain(candidate.record_path)

    const deny = createStaleManagedRecordConfirmer({
      interactive: true,
      write: () => {},
      ask: async () => 'n',
    })!
    expect(await deny(candidate)).toBe(false)

    const empty = createStaleManagedRecordConfirmer({
      interactive: true,
      write: () => {},
      ask: async () => '',
    })!
    expect(await empty(candidate)).toBe(false)
  })
})
