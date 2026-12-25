import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import AdminModule from './index.js'
import { CoreAgentConfigMutationCoordinator } from './core-agent-config-revision-store.js'
import { MAX_PROVIDER_CONCURRENCY, ModelProviderManager } from './model-provider-manager.js'

function mockJsonRequest(body: unknown) {
  const req = new EventEmitter() as EventEmitter & { headers: Record<string, string>; destroy: () => void }
  req.headers = { 'content-type': 'application/json' }
  req.destroy = vi.fn()
  queueMicrotask(() => {
    req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
    req.emit('end')
  })
  return req
}

function mockResponse() {
  let statusCode = 200
  let body = ''
  const res = {
    writeHead: vi.fn((code: number) => { statusCode = code; return res }),
    end: vi.fn((chunk?: string | Buffer) => {
      if (chunk) body += chunk.toString()
      return res
    }),
  }
  return {
    res,
    read: () => ({ statusCode, json: body ? JSON.parse(body) : null }),
  }
}

describe('ModelProvider max_concurrency', () => {
  let testDataDir: string
  let manager: ModelProviderManager
  const adminsToStop: AdminModule[] = []

  beforeEach(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-provider-conc-'))
    manager = new ModelProviderManager(testDataDir)
    await manager.initialize()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    while (adminsToStop.length) {
      await adminsToStop.pop()!.stop().catch(() => {})
    }
    await fs.rm(testDataDir, { recursive: true, force: true })
  })

  it('persists max_concurrency, passes it to LLMConnectionInfo, and clears via null', async () => {
    const created = await manager.createProvider({
      name: 'DeepSeek',
      type: 'manual',
      format: 'openai',
      endpoint: 'https://api.example.com/v1',
      api_key: 'sk-test',
      max_concurrency: 5,
      models: [{ model_id: 'deepseek-chat', display_name: 'DeepSeek', type: 'llm' }],
    })
    expect(created.max_concurrency).toBe(5)
    expect(await manager.buildConnectionInfo(created.id, 'deepseek-chat')).toMatchObject({
      provider_id: created.id,
      max_concurrency: 5,
    })

    const updated = await manager.updateProvider(created.id, { max_concurrency: 12 })
    expect(updated.max_concurrency).toBe(12)
    expect((await manager.buildConnectionInfo(created.id, 'deepseek-chat')).max_concurrency).toBe(12)

    const cleared = await manager.updateProvider(created.id, { max_concurrency: null })
    expect(cleared).not.toHaveProperty('max_concurrency')
    const connAfterClear = await manager.buildConnectionInfo(created.id, 'deepseek-chat')
    expect(connAfterClear).not.toHaveProperty('max_concurrency')

    const persisted = JSON.parse(await fs.readFile(path.join(testDataDir, 'model_providers.json'), 'utf8'))
    expect(persisted[0]).not.toHaveProperty('max_concurrency')
  })

  it('imports from preset vendor with max_concurrency and rejects out-of-range values', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: 'gpt-4o' }],
    })))

    const imported = await manager.importFromVendor({
      vendor_id: 'openai',
      api_key: 'sk-vendor',
      max_concurrency: 8,
    })
    expect(imported.provider.max_concurrency).toBe(8)

    await expect(manager.importFromVendor({
      vendor_id: 'openai',
      api_key: 'sk-vendor',
      max_concurrency: MAX_PROVIDER_CONCURRENCY + 1,
    })).rejects.toMatchObject({ code: 'INVALID_MAX_CONCURRENCY' })
  })

  it.each([0, -1, 1.5, MAX_PROVIDER_CONCURRENCY + 1, '3', NaN])(
    'rejects invalid create/validate max_concurrency=%p with INVALID_MAX_CONCURRENCY',
    async (badValue) => {
      const payload = {
        name: 'Bad',
        type: 'manual' as const,
        format: 'openai' as const,
        endpoint: 'https://api.example.com/v1',
        api_key: 'sk-test',
        max_concurrency: badValue as unknown as number,
        models: [{ model_id: 'm1', display_name: 'm1', type: 'llm' as const }],
      }
      await expect(manager.createProvider(payload)).rejects.toMatchObject({ code: 'INVALID_MAX_CONCURRENCY' })
      await expect(manager.validateDraftProvider(payload)).rejects.toMatchObject({ code: 'INVALID_MAX_CONCURRENCY' })
    },
  )

  it('maps INVALID_MAX_CONCURRENCY to HTTP 400 across create, update, validate, and import endpoints', async () => {
    const admin = new AdminModule(
      { moduleId: 'admin-web', moduleType: 'admin', version: '0.1.0', protocolVersion: '0.1.0', port: 0, subscriptions: [] },
      { web_port: 0, data_dir: testDataDir, password_env: 'UNUSED_PASS', jwt_secret_env: 'UNUSED_JWT', token_ttl: 3600 },
    )
    adminsToStop.push(admin)
    const subject = admin as unknown as {
      handleCreateProviderApi: (req: unknown, res: unknown) => Promise<void>
      handleUpdateProviderApi: (req: unknown, res: unknown, id: string) => Promise<void>
      handleImportFromVendorApi: (req: unknown, res: unknown) => Promise<void>
      handleValidateDraftProviderApi: (req: unknown, res: unknown) => Promise<void>
    }

    const createOut = mockResponse()
    await subject.handleCreateProviderApi(mockJsonRequest({
      name: 'P', type: 'manual', format: 'openai', endpoint: 'https://e.com', api_key: 'k', max_concurrency: 0, models: [],
    }), createOut.res)
    expect(createOut.read()).toMatchObject({ statusCode: 400, json: { code: 'INVALID_MAX_CONCURRENCY' } })

    const validateOut = mockResponse()
    await subject.handleValidateDraftProviderApi(mockJsonRequest({
      name: 'P', type: 'manual', format: 'openai', endpoint: 'https://e.com', api_key: 'k', max_concurrency: 65, models: [],
    }), validateOut.res)
    expect(validateOut.read()).toMatchObject({ statusCode: 400, json: { code: 'INVALID_MAX_CONCURRENCY' } })

    const importOut = mockResponse()
    await subject.handleImportFromVendorApi(mockJsonRequest({
      vendor_id: 'openai', api_key: 'k', max_concurrency: 2.5,
    }), importOut.res)
    expect(importOut.read()).toMatchObject({ statusCode: 400, json: { code: 'INVALID_MAX_CONCURRENCY' } })

    const updateOut = mockResponse()
    await subject.handleUpdateProviderApi(mockJsonRequest({ max_concurrency: 999 }), updateOut.res, 'any-id')
    expect(updateOut.read()).toMatchObject({ statusCode: 400, json: { code: 'INVALID_MAX_CONCURRENCY' } })
  })

  it('advances core_agent_config_revision and publishes invalidation on max_concurrency change without altering CLI connection_revision', async () => {
    const admin = new AdminModule(
      { moduleId: 'admin-web', moduleType: 'admin', version: '0.1.0', protocolVersion: '0.1.0', port: 0, subscriptions: [] },
      { web_port: 0, data_dir: testDataDir, password_env: 'UNUSED_PASS', jwt_secret_env: 'UNUSED_JWT', token_ttl: 3600 },
    )
    adminsToStop.push(admin)
    const subject = admin as any
    await subject.modelProviderManager.initialize()
    await subject.agentManager.initialize()

    const publishInvalidation = vi.fn()
    const coordinator = new CoreAgentConfigMutationCoordinator(testDataDir, {
      readSemanticSnapshot: () => subject.readCoreAgentSemanticSnapshot(),
      publishInvalidation,
    })
    await coordinator.initialize()
    subject.configMutationCoordinator = coordinator
    subject.modelProviderManager.setSemanticSnapshotProvider(() => subject.readCoreAgentSemanticSnapshot())
    subject.modelProviderManager.setMutationRunner(async (domains: any, preview: any, apply: any, allowRuntimeNoop: any) => {
      await coordinator.mutateComputed(domains, preview, apply, allowRuntimeNoop)
    })

    const provider = await subject.modelProviderManager.createProvider({
      name: 'Codex',
      type: 'manual',
      format: 'openai',
      endpoint: 'https://api.example.com/v1',
      api_key: 'sk-codex',
      models: [{ model_id: 'gpt-5', display_name: 'gpt-5', type: 'llm' }],
    })
    const revAfterCreate = (await coordinator.current()).revision

    subject.rpcClient = { callModuleManagerSensitive: vi.fn().mockResolvedValue({ verified: true }) }
    vi.spyOn(subject.workerImplementationStore, 'load').mockResolvedValue({
      revision: 1,
      implementations: {
        codex: {
          enabled: true,
          connection: { mode: 'admin_provider', provider_id: provider.id, model_id: 'gpt-5' },
        },
        'claude-code': { enabled: false },
      },
    } as any)
    const beforeCli = await subject.handleResolveWorkerConnection(
      { impl: 'codex', expected_policy_revision: 1 },
      { authorizationBearer: 'tok' },
    )
    expect(beforeCli.policy_revision).toBe(1)

    await subject.modelProviderManager.updateProvider(provider.id, { max_concurrency: 6 })
    const revAfterSet = (await coordinator.current()).revision
    expect(revAfterSet).toBe(revAfterCreate + 1)

    await subject.modelProviderManager.updateProvider(provider.id, { max_concurrency: null })
    const revAfterClear = (await coordinator.current()).revision
    expect(revAfterClear).toBe(revAfterSet + 1)
    expect(publishInvalidation).toHaveBeenCalledTimes(3)

    const afterCli = await subject.handleResolveWorkerConnection(
      { impl: 'codex', expected_policy_revision: 1 },
      { authorizationBearer: 'tok' },
    )
    expect(afterCli.connection_revision).toBe(beforeCli.connection_revision)
  })
})
