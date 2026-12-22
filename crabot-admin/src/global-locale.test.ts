import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import AdminModule from './index.js'
import { ModelProviderManager } from './model-provider-manager.js'
import { CoreAgentConfigMutationCoordinator } from './core-agent-config-revision-store.js'

describe('Global config locale persistence and validation', () => {
  it('persists valid locale preferences, rejects invalid values, publishes behavior revision, and clears to auto on null', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-admin-locale-'))
    try {
      const manager = new ModelProviderManager(dir)
      await manager.initialize()
      expect(manager.getGlobalConfig().locale).toBeUndefined()

      const domainsSeen: string[][] = []
      const snapshot = () => ({ locale: manager.getGlobalConfig().locale ?? null })
      const coordinator = new CoreAgentConfigMutationCoordinator(dir, {
        readSemanticSnapshot: snapshot,
        publishInvalidation: async () => {},
      })
      manager.setSemanticSnapshotProvider(snapshot)
      manager.setMutationRunner(async (domains, preview, apply, noOp) => {
        domainsSeen.push(domains)
        await coordinator.mutateComputed(domains, preview, apply, noOp)
      })
      await coordinator.initialize()

      await manager.updateGlobalConfig({ locale: 'en' })
      expect(manager.getGlobalConfig().locale).toBe('en')
      expect(domainsSeen.at(-1)).toContain('behavior')

      // Reload from disk verifies persistence
      const reloaded = new ModelProviderManager(dir)
      await reloaded.initialize()
      expect(reloaded.getGlobalConfig().locale).toBe('en')

      await expect(manager.updateGlobalConfig({ locale: 'fr' as never })).rejects.toThrow(/Invalid locale/)

      await manager.updateGlobalConfig({ locale: null as never })
      expect(manager.getGlobalConfig().locale).toBeUndefined()
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('includes global.locale in production readCoreAgentSemanticSnapshot and advances revision across transitions', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-admin-locale-prod-'))
    try {
      const admin = new AdminModule(
        { moduleId: 'admin-web', moduleType: 'admin', version: '1', protocolVersion: '1', port: 0, subscriptions: [] },
        { web_port: 0, data_dir: dir },
      )
      const manager = admin['modelProviderManager']
      await manager.initialize()
      await admin['mcpServerManager'].initializeLoadOnly()
      await admin['subAgentManager'].initializeLoadOnly()
      await admin['workerImplementationStore'].load()

      const readSnapshot = () => admin['readCoreAgentSemanticSnapshot']() as { global: { locale: string | null } }
      const coordinator = new CoreAgentConfigMutationCoordinator(dir, {
        readSemanticSnapshot: readSnapshot,
        publishInvalidation: async () => {},
      })
      manager.setSemanticSnapshotProvider(readSnapshot)
      manager.setMutationRunner(async (domains, preview, apply, noOp) => {
        await coordinator.mutateComputed(domains, preview, apply, noOp)
      })
      await coordinator.initialize()
      const initialRevision = (await coordinator.readCommittedEpoch())?.revision ?? 0

      expect(readSnapshot().global.locale).toBeNull()

      await manager.updateGlobalConfig({ locale: 'en' })
      expect(readSnapshot().global.locale).toBe('en')
      const revEn = (await coordinator.readCommittedEpoch())?.revision ?? 0
      expect(revEn).toBe(initialRevision + 1)

      // Repeating same value is a no-op and must not throw
      await manager.updateGlobalConfig({ locale: 'en' })
      expect((await coordinator.readCommittedEpoch())?.revision).toBe(revEn)

      await manager.updateGlobalConfig({ locale: 'auto' })
      expect(readSnapshot().global.locale).toBe('auto')
      const revAuto = (await coordinator.readCommittedEpoch())?.revision ?? 0
      expect(revAuto).toBe(revEn + 1)

      await manager.updateGlobalConfig({ locale: 'zh-CN' })
      expect(readSnapshot().global.locale).toBe('zh-CN')
      const revZh = (await coordinator.readCommittedEpoch())?.revision ?? 0
      expect(revZh).toBe(revAuto + 1)

      await manager.updateGlobalConfig({ locale: null as never })
      expect(readSnapshot().global.locale).toBeNull()
      const revNull = (await coordinator.readCommittedEpoch())?.revision ?? 0
      expect(revNull).toBe(revZh + 1)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
