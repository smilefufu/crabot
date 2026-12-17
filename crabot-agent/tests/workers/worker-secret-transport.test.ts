import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { connectionCapabilitiesFor } from '../../src/workers/connections/registry.js'
import { admitWorkerConnection } from '../../src/workers/connections/admission.js'
import * as protection from '../../src/engine/execution-protection.js'
import { ActivationRegistry } from '../../src/workers/activation-registry.js'
import type { WorkerAdapter, WorkerImplementationRuntimeConfig } from '../../src/workers/types.js'
import { expectPrivateRuntimeFile } from './private-runtime-file.js'

let dir: string
beforeEach(async () => { dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-admission-'))) })
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }) })

function fakeAdapter(version: string): WorkerAdapter {
  return {
    implId: 'codex',
    detect: async () => ({ installed: true, activated: false, version }),
    capabilities: () => ({ fork: false, revive: true, goalMode: false, subagent: false, structuredTrace: false }),
    connectionCapabilities: () => [{
      mode: 'admin_provider',
      translator_id: 'codex-openai-responses-runtime-v1',
      translator_version: '1',
      provider_formats: ['openai-responses'],
      credential_transport: 'agent_runtime_file',
      model_selection: 'explicit_model',
      credential_scope: 'admin_runtime',
    }],
  } as unknown as WorkerAdapter
}

function desiredWithAdminProvider(revision: string): WorkerImplementationRuntimeConfig {
  return {
    config: {
      revision: 1,
      default_impl: 'builtin',
      implementations: {
        builtin: { enabled: true },
        'claude-code': { enabled: false },
        codex: { enabled: true, connection: { mode: 'admin_provider', provider_id: 'p1', model_id: 'm1' } },
      },
    },
    connection_revisions: { codex: revision },
  }
}

describe('admitWorkerConnection（P6-B §6.5 operation-time 解析）', () => {
  it('admin_provider：每次调用实时 resolve，CODEX_HOME runtime 目录生成，dispose 后清空', async () => {
    const registry = new ActivationRegistry(dir)
    registry.setAdapters(new Map([['codex', fakeAdapter('0.146.0')]]))
    registry.setModelSlotResolvable(() => true)
    await registry.applyRuntimeConfig(desiredWithAdminProvider('rev-A'))
    let resolveCalls = 0
    const deps = {
      resolveAdminProviderConnection: async () => {
        resolveCalls++
        return { connection: { endpoint: 'https://e', apikey: 'sk-live', model_id: 'm1', format: 'openai-responses' as const }, policy_revision: 1, connection_revision: 'rev-A' }
      },
      runtimeRoot: path.join(dir, 'runtime'),
    }
    const first = await admitWorkerConnection(registry, 'codex', deps)
    expect(first.connectionMode).toBe('admin_provider')
    expect(first.env.CRABOT_WORKER_ADMIN_PROVIDER_KEY).toBe('sk-live')
    expect(first.env.CODEX_HOME).toBeTruthy()
    const codexHome = first.env.CODEX_HOME!
    const configToml = await fs.readFile(path.join(codexHome, 'config.toml'), 'utf-8')
    expect(configToml).toContain('wire_api = "responses"')
    expect(configToml).not.toContain('sk-live')
    await first.dispose()
    await expect(fs.stat(codexHome)).rejects.toThrow(/ENOENT/)

    // 第二次操作重新 resolve（不缓存）
    await (await admitWorkerConnection(registry, 'codex', deps)).dispose()
    expect(resolveCalls).toBe(2)
  })

  it('revision 漂移（resolve 值 ≠ registry 快照）→ 拒绝且不产生 runtime 残留', async () => {
    const registry = new ActivationRegistry(dir)
    registry.setAdapters(new Map([['codex', fakeAdapter('0.146.0')]]))
    registry.setModelSlotResolvable(() => true)
    await registry.applyRuntimeConfig(desiredWithAdminProvider('rev-A'))
    const deps = {
      resolveAdminProviderConnection: async () => ({
        connection: { endpoint: 'https://e', apikey: 'sk-x', model_id: 'm1', format: 'openai-responses' as const },
        policy_revision: 1, connection_revision: 'rev-B', // Admin 侧已轮换，本进程还没 pull
      }),
      runtimeRoot: path.join(dir, 'runtime'),
    }
    await expect(admitWorkerConnection(registry, 'codex', deps)).rejects.toThrow(/revision changed/)
    // 无残留
    const runtimeRoot = path.join(dir, 'runtime')
    const exists = await fs.access(runtimeRoot).then(() => true).catch(() => false)
    if (exists) {
      expect((await fs.readdir(runtimeRoot)).filter((e) => e.startsWith('op-'))).toEqual([])
    }
  })

  it.each(['policy', 'changed', 'missing', 'replaced', 'permissions'] as const)('refuses a %s connection binding before publishing the CLI home', async scenario => {
    const registry = new ActivationRegistry(dir)
    registry.setAdapters(new Map([['codex', fakeAdapter('0.146.0')]]))
    await registry.applyRuntimeConfig(desiredWithAdminProvider(scenario === 'missing' ? '' : 'rev-A'))
    const runtimeRoot = path.join(dir, 'runtime'), home = path.join(runtimeRoot, 'original')
    const outside = path.join(dir, 'outside')
    await fs.mkdir(outside, { mode: 0o700 })
    if (scenario === 'replaced') {
      await fs.mkdir(runtimeRoot, { mode: 0o700 })
      await fs.symlink(outside, home, process.platform === 'win32' ? 'junction' : 'dir')
    } else if (scenario === 'permissions') {
      await fs.mkdir(runtimeRoot, { mode: 0o700 })
      await fs.mkdir(home, { mode: 0o500 })
    }
    const original = scenario === 'permissions' ? await fs.stat(home, { bigint: true }) : undefined
    await expect(admitWorkerConnection(registry, 'codex', {
      runtimeRoot, operationLabel: 'original',
      resolveAdminProviderConnection: async () => {
        if (scenario === 'changed') await registry.applyRuntimeConfig(desiredWithAdminProvider('rev-B'))
        return {
          connection: { endpoint: 'https://fixture.invalid', apikey: 'test-only', model_id: 'm1', format: 'openai-responses' },
          policy_revision: scenario === 'policy' ? 2 : 1, connection_revision: 'rev-A',
        }
      },
    })).rejects.toThrow(/revision changed|cannot verify/)
    expect(await fs.readdir(outside)).toEqual([])
    await expect(fs.stat(path.join(home, 'config.toml'))).rejects.toMatchObject({ code: 'ENOENT' })
    if (original) {
      expect(await fs.stat(home, { bigint: true })).toMatchObject({ ino: original.ino, mode: original.mode })
      if (process.platform === 'win32') expect(require('../../../scripts/lib/process-identity.cjs').isPrivateDirectory(home)).toBe(false)
    }
  })

  it('checks the original personal Codex endpoint before replacing its connection file', async () => {
    const selected = vi.spyOn(protection, 'installedPersonalExecutionPlatform').mockReturnValue(process.platform)
    const registry = new ActivationRegistry(dir)
    registry.setAdapters(new Map([['codex', fakeAdapter('0.146.0')]]))
    const open = async (host: string, revision: string) => {
      await registry.applyRuntimeConfig(desiredWithAdminProvider(revision))
      return admitWorkerConnection(registry, 'codex', {
        runtimeRoot: path.join(dir, 'runtime'), operationLabel: 'original',
        resolveAdminProviderConnection: async () => ({
          connection: { endpoint: `https://${host}.invalid`, apikey: 'synthetic-' + revision, model_id: 'm1', format: 'openai-responses' },
          policy_revision: 1, connection_revision: revision,
        }),
      })
    }
    try {
      const first = await open('first', 'rev-A')
      const file = path.join(first.env.CODEX_HOME, 'config.toml')
      const before = await fs.readFile(file, 'utf8')
      await expect(open('other', 'rev-B')).rejects.toThrow(/连接来源|服务地址/)
      expect(await fs.readFile(file, 'utf8')).toBe(before)
      const renewed = await open('first', 'rev-C')
      expect(renewed.env.CRABOT_WORKER_ADMIN_PROVIDER_KEY).toBe('synthetic-rev-C')
      expect(await fs.readFile(file, 'utf8')).not.toContain('synthetic')
    } finally { selected.mockRestore() }
  })

  it('binds two reversed replies independently and rechecks the original version at launch', async () => {
    const registry = new ActivationRegistry(dir)
    registry.setAdapters(new Map([['codex', fakeAdapter('0.146.0')]]))
    await registry.applyRuntimeConfig(desiredWithAdminProvider('rev-A'))
    let first!: () => void
    const hold = new Promise<void>(resolve => { first = resolve })
    const resolve = (label: string) => admitWorkerConnection(registry, 'codex', {
      runtimeRoot: path.join(dir, 'runtime'), operationLabel: label,
      resolveAdminProviderConnection: async () => {
        if (label === 'a') await hold
        return {
          connection: { endpoint: 'https://fixture.invalid', apikey: 'test-' + label, model_id: 'm1', format: 'openai-responses' },
          policy_revision: 1, connection_revision: 'rev-A',
        }
      },
    })
    const pending = resolve('a'), b = await resolve('b')
    first()
    const a = await pending
    for (const [label, value] of [['a', a], ['b', b]] as const) {
      expect(value.connectionMode).toBe('admin_provider')
      expect(value.env.CRABOT_WORKER_ADMIN_PROVIDER_KEY).toBe('test-' + label)
      expect(await fs.readFile(path.join(value.env.CODEX_HOME, 'config.toml'), 'utf8')).not.toContain('test-')
      value.assertCurrent!()
    }
    await expectPrivateRuntimeFile(path.join(b.env.CODEX_HOME, 'config.toml'), b.env.CODEX_HOME)
    expect((await resolve('b')).env.CODEX_HOME).toBe(b.env.CODEX_HOME)
    b.assertCurrent!()
    await fs.rename(a.env.CODEX_HOME, a.env.CODEX_HOME + '-moved')
    await fs.mkdir(a.env.CODEX_HOME, { mode: 0o700 })
    expect(() => a.assertCurrent!()).toThrow(/cannot verify/)
    b.assertCurrent!()
    await registry.applyRuntimeConfig(desiredWithAdminProvider('rev-B'))
    expect(() => a.assertCurrent!()).toThrow(/revision changed/)
    expect(() => b.assertCurrent!()).toThrow(/revision changed/)
  })

  it('keeps the verified self-login mode even without an environment or a backend resolver call', async () => {
    const registry = new ActivationRegistry(dir)
    const adapter = fakeAdapter('0.146.0')
    adapter.connectionCapabilities = () => connectionCapabilitiesFor('codex')
    adapter.detect = async () => ({ installed: true, activated: true, credential_generation: 'fixture-login' })
    registry.setAdapters(new Map([['codex', adapter]]))
    const desired = desiredWithAdminProvider('rev-A')
    desired.config.implementations.codex.connection = { mode: 'existing_host' }
    await registry.applyRuntimeConfig({ config: desired.config, connection_revisions: {} })
    const admission = await admitWorkerConnection(registry, 'codex', {
      resolveAdminProviderConnection: async () => { throw new Error('unexpected backend access') }, runtimeRoot: dir,
    })
    expect(admission.connectionMode).toBe('existing_host')
    expect(admission.env).toEqual({})
    await registry.applyRuntimeConfig(desiredWithAdminProvider('rev-B'))
    expect(() => admission.assertCurrent!()).toThrow(/revision changed/)
  })

  it('builtin / 无 connection 的 impl：零注入', async () => {
    const registry = new ActivationRegistry(dir)
    registry.setAdapters(new Map([['codex', fakeAdapter('0.146.0')]]))
    registry.setModelSlotResolvable(() => true)
    await registry.applyRuntimeConfig({
      config: { revision: 1, default_impl: 'builtin', implementations: { builtin: { enabled: true }, 'claude-code': { enabled: false }, codex: { enabled: false } } },
      connection_revisions: {},
    })
    const admission = await admitWorkerConnection(registry, 'builtin', { resolveAdminProviderConnection: async () => { throw new Error('must not be called') }, runtimeRoot: dir })
    expect(admission.env).toEqual({})
  })
})
