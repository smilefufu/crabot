import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ModuleManager } from './index.js'
import { ModuleRuntimeRegistry } from './module-runtime-registry.js'
import { PortAllocator } from './port-allocator.js'
import type { DurableReadCorruptionEvent } from 'crabot-shared'

async function collectTsFiles(dir: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...await collectTsFiles(full))
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      files.push(full)
    }
  }
  return files
}

describe('crabot-core durable storage recovery and guard', () => {
  let dataDir: string

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-core-durable-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(dataDir, { recursive: true, force: true })
  })

  it('quarantines zero-filled port-allocations.json, emits warning, and recovers subsequent writes', async () => {
    const portFile = path.join(dataDir, 'port-allocations.json')
    await fs.writeFile(portFile, Buffer.alloc(128, 0))
    const warnings: DurableReadCorruptionEvent[] = []

    const allocator = new PortAllocator({ range_start: 19901, range_end: 19910 }, dataDir, {
      onStorageWarning: (event) => warnings.push(event),
    })
    await allocator.initialize()

    expect(existsSync(portFile)).toBe(false)
    const files = await fs.readdir(dataDir)
    expect(files.some(name => name.startsWith('port-allocations.json.corrupt.'))).toBe(true)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].kind).toBe('corrupt_zero_filled')
    expect(warnings[0].action).toBe('quarantined')

    const port = allocator.allocate('admin-web')
    expect(port).toBe(19901)
    await allocator.flush()
    const persisted = JSON.parse(await fs.readFile(portFile, 'utf8')) as Array<{ module_id: string; port: number }>
    expect(persisted).toHaveLength(1)
    expect(persisted[0].module_id).toBe('admin-web')
  })

  it('fails closed on zero-filled module runtime record without deleting it', async () => {
    const warnings: DurableReadCorruptionEvent[] = []
    const registry = new ModuleRuntimeRegistry(dataDir, {
      probeProcessStartIdentity: async () => 'start-1',
      onStorageWarning: (event) => warnings.push(event),
    })
    await registry.recordSpawn({
      runtimeId: 'rt-1',
      moduleId: 'crabot-agent',
      rootPid: 12345,
      modulePort: 19003,
      rpcTransport: 'ipc',
    })
    const recordPath = path.join(dataDir, 'module-runtime-registry/records/rt-1.json')
    await fs.writeFile(recordPath, Buffer.alloc(64, 0))

    await expect(registry.listRecords()).rejects.toThrow(/Cannot read module runtime record/)
    expect(existsSync(recordPath)).toBe(true)
    expect((await fs.readFile(recordPath)).every(b => b === 0)).toBe(true)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].kind).toBe('corrupt_zero_filled')
    expect(warnings[0].action).toBe('failed_closed')
  })

  it('exposes sanitized storage_warnings in ModuleManager handleHealth only when non-empty', async () => {
    const mm = new ModuleManager({ modules: [] }, dataDir) as any
    const emptyHealth = await mm.handleHealth()
    expect(emptyHealth.details.storage_warnings).toBeUndefined()

    await fs.writeFile(path.join(dataDir, 'port-allocations.json'), Buffer.alloc(32, 0))
    await mm.portAllocator.initialize()

    const warnedHealth = await mm.handleHealth()
    expect(warnedHealth.details.storage_warnings).toHaveLength(1)
    expect(warnedHealth.details.storage_warnings[0]).toMatchObject({
      module_id: 'module-manager',
      path: 'port-allocations.json',
      kind: 'corrupt_zero_filled',
      action: 'quarantined',
    })
    expect(warnedHealth.details.storage_warnings[0].quarantine_path).toMatch(/^port-allocations\.json\.corrupt\./)
  })

  it('guards against bare writeFile + rename without durable sync in crabot-core/src', async () => {
    const srcFiles = await collectTsFiles(path.resolve(__dirname))
    const violations: string[] = []
    const bareWriteRenamePattern = /(?:fs|fsp)\.writeFile(?:Sync)?\([^)]*\)[\s\S]{0,260}(?:fs|fsp)\.rename(?:Sync)?\(/g
    for (const file of srcFiles) {
      const content = await fs.readFile(file, 'utf8')
      const matches = content.match(bareWriteRenamePattern) ?? []
      const hasViolation = matches.some(
        (snippet) => !snippet.includes('fsyncSync')
          && !snippet.includes('.sync(')
          && !snippet.includes('writeFileDurable')
          && !snippet.includes('writeJsonDurable')
          && !snippet.includes('durableRename'),
      )
      if (hasViolation) violations.push(path.relative(path.resolve(__dirname), file))
    }
    expect(violations).toEqual([])
  })
})
