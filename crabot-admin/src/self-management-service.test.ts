import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  AdminUndoStore,
  ConfirmationTokenService,
  isRetiredNonAgentSkill,
  maskDomainSummary,
  maskMcpArgs,
  maskTextSecrets,
  sanitizeUrlValue,
  toMaskedMcpServerView,
  toMaskedSkillView,
} from './self-management-service.js'
import type { MCPServerRegistryEntry, SkillRegistryEntry } from './mcp-skill-manager.js'

describe('SelfManagementService (Admin 统一脱敏、HMAC Confirm 与 Undo 存储)', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-self-mgmt-admin-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('MCP 脱敏保留诊断性参数（如 --env-file），严格掩码凭据参数与 env/headers 值原文', () => {
    const entry: MCPServerRegistryEntry = {
      id: 'mcp-1',
      name: 'lineage-collab',
      description: 'Collab queue',
      transport: 'stdio',
      command: 'python3',
      args: [
        '-I',
        'D:/codes/mcp_server.py',
        '--env-file=C:/Users/FuFu/.config/lineage.env',
        '--api-key=sk-supersecret123456',
        '--token',
        'tok-xyz',
        '-p',
        '3.12',
        '--password',
        'my-password',
        'https://user:pass@example.com/mcp?secret=raw',
      ],
      env: { LINEAGE_AGENT: 'crabot', SLACK_BOT_TOKEN: 'xoxb-secret-999' },
      headers: { Authorization: 'Bearer secret-abc' },
      is_builtin: false,
      is_essential: false,
      can_disable: true,
      enabled: true,
      created_at: '2026-12-03T00:00:00Z',
      updated_at: '2026-12-03T00:00:00Z',
    }
    const masked = toMaskedMcpServerView(entry)
    expect(masked.command).toBe('python3')
    expect(masked.args).toEqual([
      '-I',
      'D:/codes/mcp_server.py',
      '--env-file=C:/Users/FuFu/.config/lineage.env',
      '--api-key=***',
      '--token',
      '***',
      '-p',
      '3.12',
      '--password',
      '***',
      'https://example.com/mcp',
    ])
    expect(maskMcpArgs(['-p', '3.12', '--env-file', '.env', '--token', 's3cr3t'])).toEqual([
      '-p',
      '3.12',
      '--env-file',
      '.env',
      '--token',
      '***',
    ])
    expect(masked.env_keys).toEqual(['LINEAGE_AGENT', 'SLACK_BOT_TOKEN'])
    expect(masked.header_keys).toEqual(['Authorization'])
    expect(JSON.stringify(masked)).not.toContain('sk-supersecret')
    expect(JSON.stringify(masked)).not.toContain('tok-xyz')
    expect(JSON.stringify(masked)).not.toContain('my-password')
    expect(JSON.stringify(masked)).not.toContain('xoxb-secret')
    expect(JSON.stringify(masked)).not.toContain('Bearer secret-abc')
    expect(sanitizeUrlValue('not-a-url')).toBe('***')
    expect(maskMcpArgs(['--bearer', 'secret'])).toEqual(['--bearer', '***'])
    expect(maskTextSecrets('failed with https://u:p@host/x?token=abc sk-secret12345678')).toBe('failed with https://host/x ***')
  })

  it('Skill 视图正确过滤已退役内部项并投影 has_previous_version', () => {
    expect(isRetiredNonAgentSkill('crabot-cli')).toBe(true)
    expect(isRetiredNonAgentSkill('memory-graph-linking')).toBe(true)
    expect(isRetiredNonAgentSkill('custom-skill')).toBe(false)

    const skill: SkillRegistryEntry = {
      id: 'sk-1',
      name: 'custom-skill',
      description: 'Desc',
      version: '1.0.1',
      skill_dir: '/tmp/skills/custom-skill',
      source_type: 'imported',
      is_builtin: false,
      is_essential: false,
      can_disable: true,
      enabled: true,
      created_at: '2026-12-03T00:00:00Z',
      updated_at: '2026-12-03T00:00:00Z',
      previous_snapshot: {
        snapshot_dir: '.snapshots/custom-skill-1',
        version: '1.0.0',
        updated_at: '2026-12-03T00:00:00Z',
        snapshotted_at: '2026-12-03T00:00:00Z',
      },
    }
    const view = toMaskedSkillView(skill, '# Custom')
    expect(view.has_previous_version).toBe(true)
    expect(view.content).toBe('# Custom')
    expect((view as unknown as Record<string, unknown>).previous_snapshot).toBeUndefined()
  })

  it('maskDomainSummary 对 provider / channel / auth 对象脱敏并保留安全 oauth_info 与非密钥配置字段', () => {
    const out = maskDomainSummary({
      id: 'prov-1',
      api_key: 'sk-live-secret',
      has_api_key: true,
      auth_type: 'api_key',
      manager_key: 'slack::1',
      env_keys: ['FOO'],
      models: [{ id: 'gpt-4o', max_tokens: 128000 }],
      bot_token: 'xoxb-channel-secret',
      app_token: 'xapp-channel-secret',
      signing_secret: 'slack-sign-secret',
      endpoint: 'https://user:pw@api.example.com/v1?api_key=abc',
      oauth_credential: {
        access_token: 'acc-live',
        refresh_token: 'ref-live',
        email: 'user@example.com',
        account_id: 'acc-id',
        expires_at: '2026-12-31T00:00:00Z',
      },
      environment: { API_SECRET: 'env-secret' },
      headers: { 'x-api-key': 'secret-header' },
    }) as Record<string, unknown>
    expect(out.api_key).toBe('***')
    expect(out.bot_token).toBe('***')
    expect(out.app_token).toBe('***')
    expect(out.signing_secret).toBe('***')
    expect(out.has_api_key).toBe(true)
    expect(out.auth_type).toBe('api_key')
    expect(out.manager_key).toBe('slack::1')
    expect(out.env_keys).toEqual(['FOO'])
    expect(out.environment_keys).toEqual(['API_SECRET'])
    expect(out.models).toEqual([{ id: 'gpt-4o', max_tokens: 128000 }])
    expect(out.endpoint).toBe('https://api.example.com/v1')
    expect(out.oauth_info).toEqual({
      email: 'user@example.com',
      account_id: 'acc-id',
      expires_at: '2026-12-31T00:00:00Z',
    })
    expect((out as Record<string, unknown>).environment).toBeUndefined()
    expect(out.headers_keys).toEqual(['x-api-key'])
    expect(JSON.stringify(out)).not.toContain('sk-live-secret')
    expect(JSON.stringify(out)).not.toContain('xoxb-channel-secret')
    expect(JSON.stringify(out)).not.toContain('xapp-channel-secret')
    expect(JSON.stringify(out)).not.toContain('slack-sign-secret')
    expect(JSON.stringify(out)).not.toContain('env-secret')
    expect(JSON.stringify(out)).not.toContain('acc-live')
    expect(JSON.stringify(out)).not.toContain('ref-live')
    expect(JSON.stringify(out)).not.toContain('secret-header')
  })

  it('ConfirmationTokenService 绑定参数、拒绝篡改与过期并强制单次消费', () => {
    let nowMs = 1_700_000_000_000
    const service = new ConfirmationTokenService(() => 'unit-test-hmac-secret', { now: () => nowMs })
    const challenge = service.issue('mcp:delete', { server_id: 'mcp-1' }, [], '难恢复')
    expect(challenge.status).toBe('confirmation_required')

    expect(service.verifyAndConsume(challenge.confirmation_token, 'mcp:delete', { server_id: 'mcp-2' })).toEqual({
      valid: false,
      reason: 'mismatch',
    })
    expect(service.verifyAndConsume('bad-token', 'mcp:delete', { server_id: 'mcp-1' })).toEqual({
      valid: false,
      reason: 'malformed',
    })
    expect(service.verifyAndConsume(challenge.confirmation_token, 'mcp:delete', { server_id: 'mcp-1' })).toEqual({
      valid: true,
    })
    expect(service.verifyAndConsume(challenge.confirmation_token, 'mcp:delete', { server_id: 'mcp-1' })).toEqual({
      valid: false,
      reason: 'reused',
    })

    const expChallenge = service.issue('skill:delete', { skill_id: 'sk-1' }, [], '难恢复')
    nowMs += 16 * 60 * 1000
    expect(service.verifyAndConsume(expChallenge.confirmation_token, 'skill:delete', { skill_id: 'sk-1' })).toEqual({
      valid: false,
      reason: 'expired',
    })
  })

  it('AdminUndoStore 支持 24h TTL 过滤、FIFO 上限截断、摘要脱敏，且 listViews 不泄露 snapshot', async () => {
    let nowMs = 1_700_000_000_000
    const store = new AdminUndoStore(tmpDir, { now: () => nowMs, maxEntries: 2 })
    const e1 = await store.append({
      actor: 'friend:master',
      operation: 'mcp:create',
      summary: '创建 --token sk-secret123456',
      preview_description: '删除 mcp-1',
      reverse: { kind: 'delete_mcp', server_id: 'mcp-1', server_name: 's1' },
    })
    nowMs += 1_000
    const e2 = await store.append({
      actor: 'friend:master',
      operation: 'mcp:create',
      summary: '创建 s2',
      preview_description: '删除 mcp-2',
      reverse: { kind: 'delete_mcp', server_id: 'mcp-2', server_name: 's2' },
    })
    nowMs += 1_000
    const e3 = await store.append({
      actor: 'friend:master',
      operation: 'mcp:update',
      summary: '更新 s3',
      preview_description: '恢复 s3',
      reverse: {
        kind: 'restore_mcp',
        server_id: 'mcp-3',
        snapshot: {
          id: 'mcp-3',
          name: 's3',
          transport: 'stdio',
          env: { TOP_SECRET: 'real-secret-value' },
          is_builtin: false,
          is_essential: false,
          can_disable: true,
          enabled: true,
          created_at: '2026-12-03T00:00:00Z',
          updated_at: '2026-12-03T00:00:00Z',
        },
      },
    })

    const views = await store.listViews()
    expect(views.map((v) => v.id)).toEqual([e3.id, e2.id]) // FIFO capped at 2
    expect(views[1]?.id).toBe(e2.id)
    expect(views.some((v) => v.id === e1.id)).toBe(false)
    expect(JSON.stringify(views)).not.toContain('real-secret-value')
    expect((await store.findById(e3.id))?.reverse.kind).toBe('restore_mcp')

    // 验证 24h 后自动过期
    nowMs += 25 * 60 * 60 * 1000
    expect(await store.listViews()).toEqual([])
  })
})
