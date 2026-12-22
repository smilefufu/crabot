import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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
})
