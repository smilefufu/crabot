import { createHash, createHmac } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import AdminModule from './index.js'
import { newCredentialsFromPassword, readCredentials, writeCredentials } from './credentials.js'

const secret = 'user-sandbox-human-fixture'
let root: string, app: any

function token(sub = 'admin', extra: object = {}) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const text = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ sub, e: 0, iat: now, exp: now + 60, ...extra })
  return text + '.' + createHmac('sha256', secret).update(text).digest('base64url')
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'user-sandbox-human-'))
  await writeCredentials(root, await newCredentialsFromPassword('fixture-only', { is_temp: false, changed_via: 'start' }))
  app = Object.assign(Object.create(AdminModule.prototype), { jwtSecret: secret, adminConfig: { data_dir: root },
    userSandboxSettings: { save: vi.fn() }, rpcClient: { callModuleManagerSensitive: vi.fn() } })
})
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); vi.restoreAllMocks() })

it('returns only the current human login binding without confirming or saving a setting', async () => {
  const bearer = token(), before = await readCredentials(root)
  await expect(app.handleVerifyUserSandboxHuman({}, { authorizationBearer: bearer })).resolves.toEqual({
    verified: true, human_session: createHash('sha256').update(bearer).digest('hex'),
  })
  expect(await readCredentials(root)).toEqual(before)
  expect(app.userSandboxSettings.save).not.toHaveBeenCalled()
  expect(app.rpcClient.callModuleManagerSensitive).not.toHaveBeenCalled()
})

it('rejects non-human, expired, forged and missing credentials', async () => {
  const [header, payload, signature] = token().split('.')
  const forged = header + '.' + payload + '.' + (signature.startsWith('a') ? 'b' : 'a') + signature.slice(1)
  for (const bearer of [undefined, '', token('internal'), token('agent-cli'), token('admin', { agent_cli: { forged: true } }),
    token('admin', { exp: 1 }), forged]) {
    await expect(app.handleVerifyUserSandboxHuman({}, { authorizationBearer: bearer })).rejects.toHaveProperty('code', 'FORBIDDEN')
  }
})

it('does not accept request-supplied identity, bearer or confirmation fields', async () => {
  for (const input of [undefined, null, [], '', { bearer: token() }, { verified: true }, { owner: '502' },
    { human_session: 'forged' }, { desired_policy: 'disabled' }, { receipt: 'old' }]) {
    await expect(app.handleVerifyUserSandboxHuman(input, { authorizationBearer: token() }))
      .rejects.toHaveProperty('code', 'INVALID_PARAMS')
  }
})

it('rechecks token epoch on every observation instead of retaining an earlier login proof', async () => {
  const bearer = token(), context = { authorizationBearer: bearer }
  await expect(app.handleVerifyUserSandboxHuman({}, context)).resolves.toMatchObject({ verified: true })
  const original = (await readCredentials(root))!
  await writeCredentials(root, { ...original, token_epoch: 1 })
  await expect(app.handleVerifyUserSandboxHuman({}, context)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(app.handleVerifyUserSandboxHuman({}, { authorizationBearer: token('admin', { e: 1 }) }))
    .resolves.toMatchObject({ verified: true })
})

it('keeps desktop session validation and credential epoch as independent requirements', async () => {
  const claims = { session_id: 'original-session', instance_id: 'original-instance', generation: 'original-generation' }
  const bearer = token('admin', { desktop: claims }), context = { authorizationBearer: bearer }
  await expect(app.handleVerifyUserSandboxHuman({}, context)).rejects.toHaveProperty('code', 'FORBIDDEN')
  const validate = vi.fn(() => true)
  app.desktopSessions = { validate }
  await expect(app.handleVerifyUserSandboxHuman({}, context)).resolves.toMatchObject({ verified: true })
  expect(validate).toHaveBeenCalledWith(claims, expect.any(Number))
  validate.mockReturnValueOnce(false)
  await expect(app.handleVerifyUserSandboxHuman({}, context)).rejects.toHaveProperty('code', 'FORBIDDEN')
  const original = (await readCredentials(root))!
  await writeCredentials(root, { ...original, token_epoch: 1 })
  await expect(app.handleVerifyUserSandboxHuman({}, context)).rejects.toHaveProperty('code', 'FORBIDDEN')
})
