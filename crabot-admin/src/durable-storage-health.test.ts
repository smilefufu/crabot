import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import AdminModule from './index.js'

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'web' || entry.name === 'dist' || entry.name === 'node_modules') continue
      files.push(...(await collectTsFiles(full)))
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      files.push(full)
    }
  }
  return files
}

describe('crabot-admin durable storage, fail-closed load, and health warnings', () => {
  const tempRoots: string[] = []

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    }
  })

  function createAdmin(dataRoot: string): AdminModule {
    process.env.TEST_JWT_SECRET_DURABLE = 'test_jwt_secret_at_least_32_chars_long'
    return new AdminModule(
      {
        moduleId: 'crabot-admin',
        moduleType: 'admin',
        version: '0.1.0',
        protocolVersion: '0.1.0',
        port: 0,
        subscriptions: [],
      },
      {
        web_port: 0,
        data_dir: path.join(dataRoot, 'admin'),
        password_env: 'TEST_ADMIN_WEB_PASSWORD_DURABLE',
        jwt_secret_env: 'TEST_JWT_SECRET_DURABLE',
        token_ttl: 3600,
      },
    )
  }

  it('fails closed on zero-filled friends.json while preserving the corrupt file and recording sanitized storage_warnings', async () => {
    const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-admin-durable-'))
    tempRoots.push(dataRoot)
    const adminDir = path.join(dataRoot, 'admin')
    await fs.mkdir(adminDir, { recursive: true })
    const zeroPayload = Buffer.alloc(64, 0)
    const friendsPath = path.join(adminDir, 'friends.json')
    await fs.writeFile(friendsPath, zeroPayload)

    const admin = createAdmin(dataRoot)
    await expect((admin as any).loadData()).rejects.toMatchObject({
      code: 'DURABLE_STORAGE_CORRUPT',
      kind: 'corrupt_zero_filled',
    })

    // A-class file must remain intact on disk
    const persisted = await fs.readFile(friendsPath)
    expect(persisted.equals(zeroPayload)).toBe(true)

    const details = await (admin as any).getHealthDetails()
    expect(details.storage_warnings).toHaveLength(1)
    expect(details.storage_warnings[0]).toMatchObject({
      module_id: 'crabot-admin',
      path: 'admin/friends.json',
      kind: 'corrupt_zero_filled',
      action: 'failed_closed',
    })
  })

  it('completes concurrent atomicWriteFile calls cleanly with no leftover .tmp files', async () => {
    const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-admin-atomic-'))
    tempRoots.push(dataRoot)
    const adminDir = path.join(dataRoot, 'admin')
    await fs.mkdir(adminDir, { recursive: true })

    const admin = createAdmin(dataRoot)
    const target = path.join(adminDir, 'concurrent-test.json')
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        (admin as any).atomicWriteFile(target, JSON.stringify({ idx })),
      ),
    )

    const finalContent = JSON.parse(await fs.readFile(target, 'utf8'))
    expect(typeof finalContent.idx).toBe('number')
    const entries = await fs.readdir(adminDir)
    expect(entries.filter((name) => name.includes('.tmp'))).toEqual([])
  })

  it('aggregates storage_warnings in GET /api/modules & get_system_health, omits when empty, and fails open within 1s timeout', async () => {
    const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-admin-warnings-'))
    tempRoots.push(dataRoot)
    const admin = createAdmin(dataRoot)

    // Case 1: Clean system omits storage_warnings and warnings
    ;(admin as any).rpcClient = {
      moduleManagerTargetPort: 29091,
      callModuleManager: async () => ({
        modules: [
          { module_id: 'crabot-agent', module_type: 'agent', status: 'running', pid: 222, port: 29092 },
        ],
      }),
      call: async () => ({ status: 'healthy', details: {} }),
    }

    let capturedStatus = 0
    let capturedBody = ''
    const mockRes = {
      writeHead(code: number) {
        capturedStatus = code
      },
      end(body: string) {
        capturedBody = body
      },
    } as unknown as ServerResponse

    await (admin as any).handleListModulesApi({} as IncomingMessage, mockRes)
    expect(capturedStatus).toBe(200)
    const cleanPayload = JSON.parse(capturedBody)
    expect(Object.prototype.hasOwnProperty.call(cleanPayload, 'storage_warnings')).toBe(false)

    const cleanHealth = await (admin as any).handleGetSystemHealth()
    expect(Object.prototype.hasOwnProperty.call(cleanHealth, 'warnings')).toBe(false)

    // Case 2: MM returns quarantined warning, Agent hangs beyond 1s timeout -> fail-open bounded wait
    ;(admin as any).rpcClient = {
      moduleManagerTargetPort: 29091,
      callModuleManager: async () => ({
        modules: [
          { module_id: 'crabot-agent', module_type: 'agent', status: 'running', pid: 222, port: 29092 },
        ],
      }),
      call: async (port: number, method: string) => {
        if (port === 29091 && method === 'health') {
          return {
            status: 'healthy',
            details: {
              storage_warnings: [
                {
                  module_id: 'module-manager',
                  path: 'port-allocations.json',
                  kind: 'corrupt_zero_filled',
                  action: 'quarantined',
                  quarantine_path: 'port-allocations.json.corrupt.20270101T000000Z',
                  recorded_at: '2027-01-01T00:00:00.000Z',
                },
              ],
            },
          }
        }
        // Hang intentionally to verify 1s fail-open ceiling
        return new Promise(() => {})
      },
    }

    const started = Date.now()
    await (admin as any).handleListModulesApi({} as IncomingMessage, mockRes)
    const elapsedMs = Date.now() - started
    expect(capturedStatus).toBe(200)
    expect(elapsedMs).toBeLessThan(2500)
    const warnedPayload = JSON.parse(capturedBody)
    expect(warnedPayload.storage_warnings).toHaveLength(1)
    expect(warnedPayload.storage_warnings[0]).toMatchObject({
      module_id: 'module-manager',
      path: 'port-allocations.json',
      action: 'quarantined',
    })

    const sysHealth = await (admin as any).handleGetSystemHealth()
    expect(sysHealth.warnings).toEqual([
      expect.stringContaining('存储异常 [module-manager]'),
    ])
  })

  it('guards against bare writeFile + rename without durable sync in crabot-admin/src', async () => {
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
          && !snippet.includes('durableRename')
          && !snippet.includes('renameWithRetry'),
      )
      if (hasViolation) violations.push(path.relative(path.resolve(__dirname), file))
    }
    expect(violations).toEqual([])
  })
})
