import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const KEY_IDS = ['key-2026-primary', 'key-2026-backup'] as const

async function resolveNpmCli(): Promise<string> {
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../libexec/lib/node_modules/npm/bin/npm-cli.js'),
  ]
  for (const candidate of candidates) {
    try { await fs.access(candidate); return candidate } catch {}
  }
  throw new Error('Current Node runtime is missing npm')
}

export async function generateRegistryKeys({ outDir }: { outDir: string }) {
  const resolvedDir = path.resolve(outDir)
  await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 })
  const keys: Record<string, { publicKeyPath: string; privateKeyPath: string; publicKeyPem: string }> = {}
  for (const keyId of KEY_IDS) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const privateKeyPath = path.join(resolvedDir, `${keyId}.private.pem`)
    const publicKeyPath = path.join(resolvedDir, `${keyId}.public.pem`)
    await fs.writeFile(privateKeyPath, privateKey, { encoding: 'utf8', mode: 0o600 })
    await fs.writeFile(publicKeyPath, publicKey, { encoding: 'utf8', mode: 0o644 })
    keys[keyId] = { publicKeyPath, privateKeyPath, publicKeyPem: publicKey }
  }
  return { outDir: resolvedDir, keys }
}

export function signRegistryPayload({
  payload,
  keyId,
  privateKeyPem,
}: {
  payload: Record<string, unknown>
  keyId: string
  privateKeyPem: string
}) {
  const payloadBytes = Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8')
  const signature = crypto.sign(null, payloadBytes, privateKeyPem).toString('base64')
  return {
    schema_version: 1,
    key_id: keyId,
    payload_base64: payloadBytes.toString('base64'),
    signature,
  }
}

export async function packRegistry({
  inputPath,
  keyId,
  privateKeyPath,
  version,
  outDir,
}: {
  inputPath: string
  keyId: string
  privateKeyPath: string
  version: string
  outDir: string
}) {
  const payload = JSON.parse(await fs.readFile(path.resolve(inputPath), 'utf8')) as Record<string, unknown>
  const privateKeyPem = await fs.readFile(path.resolve(privateKeyPath), 'utf8')
  const envelope = signRegistryPayload({ payload, keyId, privateKeyPem })
  const destination = path.resolve(outDir)
  await fs.mkdir(destination, { recursive: true })
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-channel-registry-test-'))
  try {
    await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify({
      name: '@crabot/channel-registry',
      version,
      description: 'Signed official Crabot channel registry catalog',
      license: 'Apache-2.0',
      publishConfig: { access: 'public' },
      crabot: { registry_schema: 1 },
      files: ['manifest.signed.json', 'README.md'],
    }, null, 2) + '\n', 'utf8')
    await fs.writeFile(path.join(stage, 'manifest.signed.json'), JSON.stringify(envelope, null, 2) + '\n', 'utf8')
    await fs.writeFile(path.join(stage, 'README.md'), '# @crabot/channel-registry\n', 'utf8')
    const npm = await resolveNpmCli()
    const result = await run(
      process.execPath,
      [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', destination],
      { cwd: stage, maxBuffer: 4 * 1024 * 1024 },
    )
    const [{ filename, integrity, shasum }] = JSON.parse(result.stdout) as [{ filename: string; integrity: string; shasum: string }]
    return { filename, path: path.join(destination, filename), integrity, shasum, version, serial: payload.serial, key_id: keyId }
  } finally {
    await fs.rm(stage, { recursive: true, force: true })
  }
}
