/**
 * Model Provider Manager 单元测试
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs/promises'
import path from 'path'
import { ModelProviderManager } from './model-provider-manager.js'
import { CoreAgentConfigMutationCoordinator } from './core-agent-config-revision-store.js'
import type { CreateModelProviderParams, ModelProvider } from './types.js'

describe('ModelProviderManager', () => {
  const testDataDir = path.join(process.cwd(), 'test-data', 'model-provider-test')
  let manager: ModelProviderManager

  beforeEach(async () => {
    // 清理测试目录
    await fs.rm(testDataDir, { recursive: true, force: true })
    await fs.mkdir(testDataDir, { recursive: true })

    manager = new ModelProviderManager(testDataDir)
    await manager.initialize()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    // 清理测试目录
    await fs.rm(testDataDir, { recursive: true, force: true })
  })

  describe('Provider CRUD', () => {
    it('keeps saved capability overrides and output budgets when refreshing a standard API provider', async () => {
      const created = await manager.createProvider({
        name: 'Configured', type: 'preset', preset_vendor: 'openai', format: 'openai',
        endpoint: 'https://api.openai.com/v1', api_key: 'fixture-key',
        models: [{ model_id: 'gpt-5.2', display_name: 'GPT', type: 'llm', supports_vision: false, context_window: 32000, max_tokens: 4000 }],
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'gpt-5.2', capabilities: { vision: true }, context_window: 400000 }] })))
      const result = await manager.refreshModels(created.id)
      expect(result.models[0]).toMatchObject({ supports_vision: false, context_window: 32000, max_tokens: 4000 })
      expect(await manager.buildConnectionInfo(created.id, 'gpt-5.2')).toMatchObject({ context_window: 32000, max_tokens: 4000 })
    })

    it('does not erase the existing model catalog when a vendor request fails', async () => {
      const created = await manager.createProvider({ name: 'Configured', type: 'preset', preset_vendor: 'openai', format: 'openai',
        endpoint: 'https://api.openai.com/v1', api_key: 'fixture-key', models: [{ model_id: 'gpt-5.2', display_name: 'GPT', type: 'llm' }] })
      const before = await fs.readFile(path.join(testDataDir, 'model_providers.json'), 'utf8')
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 503 }))
      await expect(manager.refreshModels(created.id)).rejects.toThrow('已有配置已保留')
      expect(await fs.readFile(path.join(testDataDir, 'model_providers.json'), 'utf8')).toBe(before)
      expect(manager.getProvider(created.id)?.models[0]).toMatchObject({ model_id: 'gpt-5.2', context_window: 400000, supports_vision: true })
    })
    it('should create a provider', async () => {
      const params: CreateModelProviderParams = {
        name: 'Test Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'test-key',
        models: [
          {
            model_id: 'test-model',
            display_name: 'Test Model',
            type: 'llm',
          },
        ],
      }

      const provider = await manager.createProvider(params)

      expect(provider.id).toBeDefined()
      expect(provider.name).toBe('Test Provider')
      expect(provider.format).toBe('openai')
      expect(provider.models).toHaveLength(1)
      expect(provider.status).toBe('active')
    })

    it('should list providers', async () => {
      const params: CreateModelProviderParams = {
        name: 'Provider 1',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'key1',
        models: [],
      }

      await manager.createProvider(params)
      await manager.createProvider({ ...params, name: 'Provider 2', api_key: 'key2' })

      const providers = manager.listProviders()
      expect(providers).toHaveLength(2)
    })

    it('should get a provider by id', async () => {
      const params: CreateModelProviderParams = {
        name: 'Test Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'test-key',
        models: [],
      }

      const created = await manager.createProvider(params)
      const retrieved = manager.getProvider(created.id)

      expect(retrieved).toBeDefined()
      expect(retrieved?.id).toBe(created.id)
      expect(retrieved?.name).toBe('Test Provider')
    })

    it('should update a provider', async () => {
      const params: CreateModelProviderParams = {
        name: 'Original Name',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'test-key',
        models: [],
      }

      const created = await manager.createProvider(params)
      const updated = await manager.updateProvider(created.id, {
        name: 'Updated Name',
        status: 'inactive',
      })

      expect(updated.name).toBe('Updated Name')
      expect(updated.status).toBe('inactive')
    })

    it('repeated connectivity tests succeed even when status does not change (runtime noop)', async () => {
      const created = await manager.createProvider({
        name: 'Probe', type: 'manual', format: 'openai', endpoint: 'https://probe.example', api_key: 'k', models: [],
      })
      const asAny = manager as unknown as { probeEndpointConnectivity: () => Promise<{ success: boolean; latency_ms: number }> }
      asAny.probeEndpointConnectivity = async () => ({ success: true, latency_ms: 5 })
      await expect(manager.testProviderModel(created.id)).resolves.toMatchObject({ success: true })
      // 第二次测试：status 仍为 active，语义快照不变——必须允许 runtime noop，
      // 而不是抛 'Config mutation did not change semantic snapshot'。
      await expect(manager.testProviderModel(created.id)).resolves.toMatchObject({ success: true })
      expect(manager.getProvider(created.id)?.last_validated_at).toBeTruthy()
    })

    it('refreshModels with an unchanged vendor model list succeeds as runtime noop', async () => {
      const models = [{ model_id: 'm1', display_name: 'M1', type: 'llm' as const }]
      const created = await manager.createProvider({
        name: 'Preset', type: 'preset', preset_vendor: 'ollama', format: 'openai',
        endpoint: 'http://localhost:11434/v1', api_key: 'k', models: [...models],
      })
      const asAny = manager as unknown as Record<string, unknown>
      asAny.ensureFreshAuthToken = async () => 'token'
      asAny.fetchVendorModels = async () => models.map((m) => ({ ...m }))
      // 厂商返回与本地一致是最常见的 refresh 结果：必须允许 noop 并继续后续流程。
      await expect(manager.refreshModels(created.id)).resolves.toMatchObject({ added: [], removed: [] })
    })

    it.each([
      {
        vendor: 'openai', format: 'openai' as const,
        response: { data: [
          { id: 'unknown-context', object: 'model', created: 1, owned_by: 'openai' },
          { id: 'known-context', context_window: 128000 },
        ] },
      },
      {
        vendor: 'chatgpt-subscription', format: 'openai-responses' as const,
        response: { models: [
          { slug: 'unknown-context', visibility: 'list' },
          { slug: 'known-context', visibility: 'list', context_window: 128000 },
        ] },
      },
    ])('refreshes $format models without context lengths through config fingerprinting', async ({ vendor, format, response }) => {
      const created = await manager.createProvider({
        name: 'Preset', type: 'preset', preset_vendor: vendor, format,
        endpoint: 'https://provider.example/v1', api_key: 'test-key', models: [],
      })
      const snapshot = () => ({ providers: manager.listProviders().map(({ id, models }) => ({ id, models })) })
      const publishInvalidation = vi.fn()
      const coordinator = new CoreAgentConfigMutationCoordinator(testDataDir, {
        readSemanticSnapshot: snapshot, publishInvalidation,
      })
      manager.setSemanticSnapshotProvider(snapshot)
      manager.setMutationRunner(async (domains, preview, apply, allowRuntimeNoop) => {
        await coordinator.mutateComputed(domains, preview, apply, allowRuntimeNoop)
      })
      await coordinator.initialize()

      const clientVersion = await import('./oauth/codex-client-version.js')
      vi.spyOn(clientVersion, 'resolveCodexClientVersion').mockResolvedValue('0.124.0')
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(response)))

      const refreshed = await manager.refreshModels(created.id)
      expect(refreshed).toMatchObject({ added: ['unknown-context', 'known-context'], removed: [] })
      expect(refreshed.models[0]).not.toHaveProperty('context_window')
      expect(refreshed.models[1].context_window).toBe(128000)
      const persisted = JSON.parse(await fs.readFile(path.join(testDataDir, 'model_providers.json'), 'utf8'))
      expect(persisted[0].models).toStrictEqual(refreshed.models)
      expect((await coordinator.current()).revision).toBe(2)

      await expect(manager.refreshModels(created.id)).resolves.toMatchObject({ added: [], removed: [] })
      expect((await coordinator.current()).revision).toBe(2)
      expect(publishInvalidation).toHaveBeenCalledTimes(1)
    })

    it('clears OAuth credential idempotently (logout of a logged-out provider is a noop)', async () => {
      const created = await manager.createProvider({
        name: 'OAuth', type: 'manual', format: 'openai', endpoint: 'https://oauth.example', api_key: 'k', models: [],
      })
      // 从未登录的 provider 登出：语义投影不变，必须允许 noop 且幂等。
      await expect(manager.clearOAuthCredential(created.id)).resolves.toBeUndefined()
      await expect(manager.clearOAuthCredential(created.id)).resolves.toBeUndefined()
    })

    it('ignores non-whitelisted provider PATCH fields (mass assignment guard)', async () => {
      const created = await manager.createProvider({
        name: 'Original', type: 'manual', format: 'openai', endpoint: 'https://old.example', api_key: 'key', models: [],
      })
      const updated = await manager.updateProvider(created.id, {
        name: 'Renamed',
        format: 'anthropic', id: 'other', type: 'vendor', oauth_credential: { access_token: 'x' },
      } as unknown as Parameters<typeof manager.updateProvider>[1])
      expect(updated).toMatchObject({
        id: created.id, name: 'Renamed', type: 'manual', format: 'openai',
      })
      expect((updated as Record<string, unknown>).oauth_credential).toBeUndefined()
    })

    it('serializes concurrent disjoint patches to one provider', async () => {
      const created = await manager.createProvider({
        name: 'Original', type: 'manual', format: 'openai', endpoint: 'https://old.example', api_key: 'key', models: [],
      })
      await Promise.all([
        manager.updateProvider(created.id, { name: 'Renamed' }),
        manager.updateProvider(created.id, { endpoint: 'https://new.example' }),
      ])
      expect(manager.getProvider(created.id)).toMatchObject({
        name: 'Renamed', endpoint: 'https://new.example',
      })
    })

    it('should delete a provider', async () => {
      const params: CreateModelProviderParams = {
        name: 'Test Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'test-key',
        models: [],
      }

      const created = await manager.createProvider(params)
      await manager.deleteProvider(created.id)

      const retrieved = manager.getProvider(created.id)
      expect(retrieved).toBeUndefined()
    })
  })

  describe('Gemini connectivity', () => {
    const draft: CreateModelProviderParams = {
      name: 'Gemini', type: 'manual', format: 'gemini', endpoint: 'https://gateway.example/antigravity',
      api_key: 'test-key-with+reserved&characters',
      models: [{ model_id: 'gemini-test', display_name: 'Gemini Test', type: 'llm' }],
    }
    const catalog = () => new Response(JSON.stringify({ models: [{ name: 'models/gemini-test', supportedGenerationMethods: ['generateContent'] }] }))
    it('validates the draft through native model listing and native chat with Header authentication', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(catalog()).mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })}\n\n`))
      expect(await manager.validateDraftProvider(draft)).toMatchObject({ success: true })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls[0][0]).toBe(`${draft.endpoint}/v1beta/models`)
      expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ Authorization: `Bearer ${draft.api_key}` })
      expect(fetchMock.mock.calls[1][0]).toBe(`${draft.endpoint}/v1beta/models/gemini-test:streamGenerateContent?alt=sse`)
      expect(fetchMock.mock.calls[0][1]?.signal).toBe(fetchMock.mock.calls[1][1]?.signal)
      expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ systemInstruction: { parts: [{ text: expect.any(String) }] }, tools: [{ functionDeclarations: [expect.objectContaining({ name: 'noop' })] }] })
      expect(manager.listProviders()).toEqual([])
    })
    it('tests a saved provider via its native catalog without a query credential', async () => {
      const provider = await manager.createProvider(draft)
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(catalog())
      expect(await manager.testProviderModel(provider.id)).toMatchObject({ success: true })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0]).toBe(`${draft.endpoint}/v1beta/models`)
      expect(manager.getProvider(provider.id)?.status).toBe('active')
    })
    it('stops a failed draft at endpoint authentication without attempting chat or saving', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Unauthorized', { status: 401 }))
      expect(await manager.validateDraftProvider(draft)).toMatchObject({ success: false, failed_stage: 'endpoint', error: 'HTTP 401: Unauthorized' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(manager.listProviders()).toEqual([])
    })
  })

  describe('Global Config', () => {
    it('should get default global config', () => {
      const config = manager.getGlobalConfig()
      expect(config).toBeDefined()
    })

    it('coordinates public base URL as behavior and ignores identical updates', async () => {
      const calls: string[][] = []
      manager.setSemanticSnapshotProvider(() => ({ global: manager.getGlobalConfig() }))
      manager.setMutationRunner(async (domains, _preview, apply) => {
        calls.push([...domains])
        await apply({} as any)
      })

      await manager.updateGlobalConfig({ public_base_url: 'https://public.example.test/' })
      await manager.updateGlobalConfig({ public_base_url: 'https://public.example.test/' })

      expect(calls).toEqual([['behavior']])
      expect(manager.getGlobalConfig().public_base_url).toBe('https://public.example.test/')
    })
    it('coordinates model/image changes and treats identical PATCH submissions as no-ops', async () => {
      const calls: string[][] = []
      manager.setSemanticSnapshotProvider(() => ({ global: manager.getGlobalConfig() }))
      manager.setMutationRunner(async (domains, _preview, apply) => {
        calls.push([...domains])
        await apply({} as any)
      })

      const patch = {
        default_llm_provider_id: 'provider',
        default_llm_model_id: 'llm',
        default_image_provider_id: 'provider',
        default_image_model_id: 'image',
        image_slot_user_set: true,
      }
      await manager.updateGlobalConfig(patch)
      await manager.updateGlobalConfig(patch)

      expect(calls).toEqual([['models', 'image']])
    })

    it('serializes concurrent disjoint global config patches', async () => {
      await Promise.all([
        manager.updateGlobalConfig({ default_llm_provider_id: 'provider-a' }),
        manager.updateGlobalConfig({ public_base_url: 'https://public.example.test' }),
      ])
      expect(manager.getGlobalConfig()).toMatchObject({
        default_llm_provider_id: 'provider-a',
        public_base_url: 'https://public.example.test',
      })
    })

    it('serializes concurrent proxy and model patches', async () => {
      await Promise.all([
        manager.updateGlobalConfig({ default_llm_provider_id: 'provider-a' }),
        manager.updateProxyConfig({ mode: 'custom', custom_url: 'http://proxy.example' }),
      ])
      expect(manager.getGlobalConfig()).toMatchObject({
        default_llm_provider_id: 'provider-a',
        proxy: { mode: 'custom', custom_url: 'http://proxy.example' },
      })
    })

    it('treats an identical provider PATCH as a serialized no-op', async () => {
      const provider = await manager.createProvider({
        name: 'Provider', type: 'manual', format: 'openai', endpoint: 'https://provider.example', api_key: 'secret', models: [],
      })
      const calls: Array<{ domains: string[]; allowRuntimeNoop?: boolean }> = []
      manager.setSemanticSnapshotProvider(() => ({ providers: manager.listProviders().map(({ updated_at: _, ...item }) => item) }))
      manager.setMutationRunner(async (domains, _preview, apply, allowRuntimeNoop) => {
        calls.push({ domains: [...domains], allowRuntimeNoop })
        await apply({} as any)
      })
      await manager.updateProvider(provider.id, {})
      expect(calls).toEqual([{ domains: ['models'], allowRuntimeNoop: true }])
    })

    it('should update global config', async () => {
      const params: CreateModelProviderParams = {
        name: 'Test Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'test-key',
        models: [
          {
            model_id: 'test-llm',
            display_name: 'Test LLM',
            type: 'llm',
          },
        ],
      }

      const provider = await manager.createProvider(params)

      const updated = await manager.updateGlobalConfig({
        default_llm_provider_id: provider.id,
        default_llm_model_id: 'test-llm',
      })

      expect(updated.default_llm_provider_id).toBe(provider.id)
      expect(updated.default_llm_model_id).toBe('test-llm')
    })
  })

  describe('Module Config', () => {
    it('should update module config', async () => {
      const params: CreateModelProviderParams = {
        name: 'Test Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'test-key',
        models: [
          {
            model_id: 'test-embedding',
            display_name: 'Test Embedding',
            type: 'embedding',
            dimension: 1536,
          },
        ],
      }

      const provider = await manager.createProvider(params)

      const config = await manager.updateModuleConfig('memory-default', {
        embedding_provider_id: provider.id,
        embedding_model_id: 'test-embedding',
      })

      expect(config.module_id).toBe('memory-default')
      expect(config.embedding_provider_id).toBe(provider.id)
      expect(config.embedding_model_id).toBe('test-embedding')
    })

    it('should list module configs', async () => {
      await manager.updateModuleConfig('module-1', {
        llm_provider_id: 'provider-1',
      })
      await manager.updateModuleConfig('module-2', {
        llm_provider_id: 'provider-2',
      })

      const configs = manager.listModuleConfigs()
      expect(configs).toHaveLength(2)
    })

    it('should delete module config', async () => {
      await manager.updateModuleConfig('test-module', {
        llm_provider_id: 'provider-1',
      })

      await manager.deleteModuleConfig('test-module')

      const config = manager.getModuleConfig('test-module')
      expect(config).toBeUndefined()
    })
  })

  describe('Config Resolution', () => {
    it('should resolve model config from global config', async () => {
      const params: CreateModelProviderParams = {
        name: 'Test Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'test-key',
        models: [
          {
            model_id: 'test-llm',
            display_name: 'Test LLM',
            type: 'llm',
          },
        ],
      }

      const provider = await manager.createProvider(params)

      await manager.updateGlobalConfig({
        default_llm_provider_id: provider.id,
        default_llm_model_id: 'test-llm',
      })

      const connectionInfo = await manager.resolveModelConfig({
        module_id: 'test-module',
        role: 'llm',
      })

      expect(connectionInfo.endpoint).toBe('http://localhost:11434/v1')
      expect(connectionInfo.apikey).toBe('test-key')
      expect(connectionInfo.model_id).toBe('test-llm')
      // 直连 Provider，返回 provider 的原始格式
      expect(connectionInfo.format).toBe('openai')
    })

    it('module config overrides global default for the same role', async () => {
      // 创建两个 provider（global 默认用 A，模块覆盖用 B），验证 module 配置优先
      const globalProvider = await manager.createProvider({
        name: 'Global Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://global.example/v1',
        api_key: 'global-key',
        models: [{ model_id: 'global-llm', display_name: 'Global LLM', type: 'llm' }],
      })
      const moduleProvider = await manager.createProvider({
        name: 'Module Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://module.example/v1',
        api_key: 'module-key',
        models: [{ model_id: 'module-llm', display_name: 'Module LLM', type: 'llm' }],
      })

      await manager.updateGlobalConfig({
        default_llm_provider_id: globalProvider.id,
        default_llm_model_id: 'global-llm',
      })
      await manager.updateModuleConfig('test-module', {
        llm_provider_id: moduleProvider.id,
        llm_model_id: 'module-llm',
      })

      const connectionInfo = await manager.resolveModelConfig({
        module_id: 'test-module',
        role: 'llm',
      })

      // 应解析到 module 级配置而非 global 默认
      expect(connectionInfo.endpoint).toBe('http://module.example/v1')
      expect(connectionInfo.apikey).toBe('module-key')
      expect(connectionInfo.model_id).toBe('module-llm')
    })

    it('should throw error when no config found', async () => {
      await expect(
        manager.resolveModelConfig({
          module_id: 'unknown-module',
          role: 'llm',
        })
      ).rejects.toThrow()
    })
  })

  describe('Persistence', () => {
    it('should persist providers across restarts', async () => {
      const params: CreateModelProviderParams = {
        name: 'Persistent Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'test-key',
        models: [],
      }

      const created = await manager.createProvider(params)

      // 创建新的 manager 实例（模拟重启）
      const newManager = new ModelProviderManager(testDataDir)
      await newManager.initialize()

      const retrieved = newManager.getProvider(created.id)
      expect(retrieved).toBeDefined()
      expect(retrieved?.name).toBe('Persistent Provider')
    })

    it('should persist global config across restarts', async () => {
      await manager.updateGlobalConfig({
        default_llm_provider_id: 'provider-1',
        default_llm_model_id: 'model-1',
      })

      // 创建新的 manager 实例（模拟重启）
      const newManager = new ModelProviderManager(testDataDir)
      await newManager.initialize()

      const config = newManager.getGlobalConfig()
      expect(config.default_llm_provider_id).toBe('provider-1')
      expect(config.default_llm_model_id).toBe('model-1')
    })

    it('preserves manual image selection across restart', async () => {
      await manager.updateGlobalConfig({
        default_image_provider_id: 'image-provider',
        default_image_model_id: 'image-model',
        image_slot_user_set: true,
      })
      const newManager = new ModelProviderManager(testDataDir)
      await newManager.initialize()
      expect(newManager.getGlobalConfig()).toMatchObject({
        default_image_provider_id: 'image-provider',
        default_image_model_id: 'image-model',
        image_slot_user_set: true,
      })
    })

    it('preserves auto-selected image fields across restart', async () => {
      await manager.updateGlobalConfig({
        default_image_provider_id: 'auto-image-provider',
        default_image_model_id: 'auto-image-model',
        image_slot_user_set: false,
      })
      const newManager = new ModelProviderManager(testDataDir)
      await newManager.initialize()
      expect(newManager.getGlobalConfig()).toMatchObject({
        default_image_provider_id: 'auto-image-provider',
        default_image_model_id: 'auto-image-model',
        image_slot_user_set: false,
      })
    })
  })

  describe('upsertById', () => {
    const makeProvider = (id: string, name: string): ModelProvider => ({
      id,
      name,
      type: 'manual',
      format: 'openai',
      endpoint: 'http://localhost:11434/v1',
      api_key: 'key',
      models: [],
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    })

    it('新 id → 返回 imported，可查到', async () => {
      const p = makeProvider('provider-import-1', 'Test Import')
      const result = await manager.upsertById(p, 'skip')
      expect(result).toBe('imported')
      expect(manager.getProvider('provider-import-1')?.name).toBe('Test Import')
    })

    it('同 id + skip → 返回 skipped，值不变', async () => {
      const p = makeProvider('provider-import-2', 'Original')
      await manager.upsertById(p, 'skip')
      const result = await manager.upsertById(makeProvider('provider-import-2', 'Updated'), 'skip')
      expect(result).toBe('skipped')
      expect(manager.getProvider('provider-import-2')?.name).toBe('Original')
    })

    it('同 id + overwrite → 返回 overwritten，值更新', async () => {
      const p = makeProvider('provider-import-3', 'Original')
      await manager.upsertById(p, 'skip')
      const result = await manager.upsertById(makeProvider('provider-import-3', 'Updated'), 'overwrite')
      expect(result).toBe('overwritten')
      expect(manager.getProvider('provider-import-3')?.name).toBe('Updated')
    })
  })

  describe('buildConnectionInfo', () => {
    it('透传模型级可选字段 max_tokens / supports_vision / context_window', async () => {
      const provider = await manager.createProvider({
        name: 'Conn Info Provider',
        type: 'manual',
        format: 'openai',
        endpoint: 'http://localhost:11434/v1',
        api_key: 'test-key',
        models: [
          {
            model_id: 'full-model',
            display_name: 'Full Model',
            type: 'llm',
            max_tokens: 8192,
            supports_vision: true,
            context_window: 131072,
          },
          {
            model_id: 'bare-model',
            display_name: 'Bare Model',
            type: 'llm',
          },
        ],
      })

      const full = await manager.buildConnectionInfo(provider.id, 'full-model')
      expect(full.max_tokens).toBe(8192)
      expect(full.supports_vision).toBe(true)
      expect(full.context_window).toBe(131072)

      // 未配置 context_window 的模型不应带出该字段（agent 侧走 200000 回退）
      const bare = await manager.buildConnectionInfo(provider.id, 'bare-model')
      expect(bare.context_window).toBeUndefined()
      expect('context_window' in bare).toBe(false)
    })
  })

  describe('wowpy preset vendor', () => {
    it('applies 500K default context and case-insensitive vision hints while respecting explicit values and non-LLM isolation', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        data: [
          { id: 'deepseek-flash' },
          { id: 'GPT-4o-mini' },
          { id: 'claude-sonnet-4-6', context_window: 200000 },
          { id: 'deepseek-text', capabilities: { vision: false } },
          { id: 'custom-text-model' },
          { id: 'gpt-image-1' },
        ],
      })))

      const { provider, models } = await manager.importFromVendor({
        vendor_id: 'wowpy',
        api_key: 'fixture-key',
      })

      expect(fetchMock).toHaveBeenCalledWith(
        'https://token.wowpy.cn/v1/models',
        expect.objectContaining({
          method: 'GET',
          headers: { Authorization: 'Bearer fixture-key' },
        }),
      )

      const byId = new Map(models.map(m => [m.model_id, m]))
      expect(byId.get('deepseek-flash')).toMatchObject({ type: 'llm', supports_vision: true, context_window: 500_000 })
      expect(byId.get('GPT-4o-mini')).toMatchObject({ type: 'llm', supports_vision: true, context_window: 500_000 })
      expect(byId.get('claude-sonnet-4-6')).toMatchObject({ type: 'llm', supports_vision: true, context_window: 200_000 })
      expect(byId.get('deepseek-text')).toMatchObject({ type: 'llm', supports_vision: false, context_window: 500_000 })
      expect(byId.get('custom-text-model')).toMatchObject({ type: 'llm', context_window: 500_000 })
      expect('supports_vision' in byId.get('custom-text-model')!).toBe(false)
      expect(byId.get('gpt-image-1')).toMatchObject({ type: 'image', supports_vision: false })
      expect('context_window' in byId.get('gpt-image-1')!).toBe(false)

      expect(await manager.buildConnectionInfo(provider.id, 'deepseek-flash')).toMatchObject({
        endpoint: 'https://token.wowpy.cn/v1',
        format: 'openai',
        supports_vision: true,
        context_window: 500_000,
      })
    })

    it('preserves user-modified vision and context settings across refreshModels', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }))
      )

      const { provider } = await manager.importFromVendor({
        vendor_id: 'wowpy',
        api_key: 'fixture-key',
      })
      await manager.updateProvider(provider.id, {
        models: [{ model_id: 'deepseek-flash', display_name: 'deepseek-flash', type: 'llm', supports_vision: false, context_window: 128_000 }],
      })

      const refreshed = await manager.refreshModels(provider.id)
      expect(refreshed.models[0]).toMatchObject({
        model_id: 'deepseek-flash',
        supports_vision: false,
        context_window: 128_000,
      })
    })

    it('rejects HTTP 401 without falling back on importFromVendor', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Unauthorized', { status: 401 }))
      await expect(manager.importFromVendor({
        vendor_id: 'wowpy',
        api_key: 'fixture-bad-key',
      })).rejects.toThrow('供应商凭据无效或没有访问权限')
    })
  })
})
