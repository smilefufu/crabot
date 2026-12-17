import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceCatalog } from 'crabot-shared/dist/workspace-catalog.js'
import * as protection from '../../src/engine/execution-protection.js'
import { bindExecutionTaskWorkspace } from '../../src/engine/execution-task-workspace.js'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

async function installation() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-mac-task-layout-')))
  roots.push(root)
  const data = path.join(root, 'data'), id = 'w-' + randomUUID()
  await fs.mkdir(data, { mode: 0o700 })
  vi.stubEnv('CRABOT_AGENT_DATA_DIR', path.join(data, 'agent'))
  vi.stubEnv('WORKER_WORKSPACES_DIR', '')
  vi.spyOn(protection, 'installedPersonalExecutionPlatform').mockReturnValue('darwin')
  const catalog = new WorkspaceCatalog({ dataRoot: data, files: require('../../../scripts/lib/process-identity.cjs') })
  const task = await catalog.resolveDefaultTask(id)
  return { root, data, id, task, catalog }
}

describe.skipIf(process.platform !== 'darwin')('installed Mac task directory identity', () => {
  it('uses the current registered root for both directory layouts after relocation', async () => {
    const f = await installation(), before = await f.catalog.snapshot()
    const target = path.join(f.root, '移到这里')
    const legacyId = 'w-' + randomUUID()
    await fs.mkdir(path.join(before.storage_root, legacyId), { mode: 0o700 })
    const original = await fs.stat(f.task.root, { bigint: true })
    await fs.rename(before.storage_root, target)
    const committed = await f.catalog.commitRelocation(before, target, async () => {
      const actual = await fs.stat(path.join(target, 'default', 'tasks', f.id), { bigint: true })
      expect([actual.dev, actual.ino]).toEqual([original.dev, original.ino])
    })
    expect(committed.dispatch).toBe('dispatch')
    const cwd = path.join(target, 'default', 'tasks', f.id)
    await expect(bindExecutionTaskWorkspace(cwd, f.id)).resolves.toEqual({
      layout: 'default_task', worker_id: f.id, device: String(original.dev), inode: String(original.ino),
    })
    const legacy = path.join(target, legacyId), old = await fs.stat(legacy, { bigint: true })
    await expect(bindExecutionTaskWorkspace(legacy, legacyId)).resolves.toEqual({
      layout: 'legacy_task', worker_id: legacyId, device: String(old.dev), inode: String(old.ino),
    })
    const reqId = 'w-request-' + 'b'.repeat(64)
    const reqTask = await f.catalog.resolveDefaultTask(reqId)
    const reqStat = await fs.stat(reqTask.root, { bigint: true })
    await expect(bindExecutionTaskWorkspace(reqTask.root, reqId)).resolves.toEqual({
      layout: 'default_task', worker_id: reqId, device: String(reqStat.dev), inode: String(reqStat.ino),
    })
    await fs.mkdir(path.join(target, reqId), { mode: 0o700 })
    await expect(bindExecutionTaskWorkspace(path.join(target, reqId), reqId)).rejects.toThrow()
    await fs.mkdir(f.task.root, { recursive: true })
    await expect(bindExecutionTaskWorkspace(f.task.root, f.id)).rejects.toThrow()
    await expect(bindExecutionTaskWorkspace(cwd, legacyId)).rejects.toThrow()
  })

  it('refuses linked ancestors, unregistered locations, and a conflicting environment selection', async () => {
    const f = await installation(), other = path.join(f.root, 'private')
    await fs.mkdir(path.join(other, f.id), { recursive: true })
    await expect(bindExecutionTaskWorkspace(path.join(other, f.id), f.id)).rejects.toThrow()
    const parent = path.dirname(f.task.root)
    await fs.rename(parent, parent + '.original')
    await fs.symlink(other, parent)
    await expect(bindExecutionTaskWorkspace(f.task.root, f.id)).rejects.toThrow()
    await fs.unlink(parent)
    await fs.rename(parent + '.original', parent)
    vi.stubEnv('WORKER_WORKSPACES_DIR', other)
    await expect(bindExecutionTaskWorkspace(f.task.root, f.id)).rejects.toThrow()
  })

  it('never creates a replacement registration or directory when the original is missing', async () => {
    const f = await installation()
    const file = path.join(f.data, 'workspace-control', 'catalog.json')
    await fs.rename(file, file + '.kept')
    await expect(bindExecutionTaskWorkspace(f.task.root, f.id)).rejects.toThrow()
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
