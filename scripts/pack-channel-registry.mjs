import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const run = promisify(execFile)
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const KEY_IDS = ['key-2026-primary', 'key-2026-backup']
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const IMPLEMENTATION_ID_RE = /^[a-z0-9][a-z0-9-]*$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/
const STABLE_SEMVER_RE = /^\d+\.\d+\.\d+$/

function isValidPackageName(name) {
  return typeof name === 'string'
    && PACKAGE_NAME_RE.test(name)
    && !name.includes('..')
    && !name.split('/').some(seg => seg === '.' || seg === '..')
}

export function validateRegistryPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Registry payload must be a JSON object')
  }
  if (payload.schema_version !== 1) throw new Error('Unsupported registry payload schema_version')
  if (!Number.isInteger(payload.serial) || payload.serial < 1) {
    throw new Error('Registry payload serial must be a positive integer')
  }
  if (typeof payload.published_at !== 'string' || !payload.published_at.trim() || Number.isNaN(Date.parse(payload.published_at))) {
    throw new Error('Registry payload published_at must be a valid ISO timestamp')
  }
  if (payload.revoked_key_ids !== undefined) {
    if (!Array.isArray(payload.revoked_key_ids) || payload.revoked_key_ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('Registry payload revoked_key_ids must be an array of non-empty strings')
    }
  }
  if (!Array.isArray(payload.channels) || payload.channels.length === 0) {
    throw new Error('Registry payload channels must be a non-empty array')
  }
  const seenImpls = new Set()
  const seenPkgs = new Set()
  for (const ch of payload.channels) {
    if (!ch || typeof ch !== 'object' || Array.isArray(ch)) throw new Error('Invalid channel entry in registry payload')
    if (typeof ch.implementation_id !== 'string' || !IMPLEMENTATION_ID_RE.test(ch.implementation_id)) {
      throw new Error(`Invalid implementation_id: ${String(ch.implementation_id)}`)
    }
    if (seenImpls.has(ch.implementation_id)) throw new Error(`Duplicate implementation_id: ${ch.implementation_id}`)
    seenImpls.add(ch.implementation_id)
    if (!isValidPackageName(ch.package_name)) throw new Error(`Invalid package_name: ${String(ch.package_name)}`)
    if (seenPkgs.has(ch.package_name)) throw new Error(`Duplicate package_name: ${ch.package_name}`)
    seenPkgs.add(ch.package_name)
    if (typeof ch.platform !== 'string' || !ch.platform.trim()) throw new Error(`Invalid platform for ${ch.implementation_id}`)
    if (typeof ch.name !== 'string' || !ch.name.trim()) throw new Error(`Invalid name for ${ch.implementation_id}`)
    if (typeof ch.baseline_version !== 'string' || !STABLE_SEMVER_RE.test(ch.baseline_version)) {
      throw new Error(`Invalid baseline_version for ${ch.implementation_id}`)
    }
    if (typeof ch.compatible_range !== 'string' || !ch.compatible_range.trim()) {
      throw new Error(`Invalid compatible_range for ${ch.implementation_id}`)
    }
    if (!Number.isInteger(ch.host_api) || ch.host_api < 1) {
      throw new Error(`Invalid host_api for ${ch.implementation_id}`)
    }
    if (ch.description !== undefined && typeof ch.description !== 'string') {
      throw new Error(`Invalid description for ${ch.implementation_id}`)
    }
    if (ch.experimental !== undefined && typeof ch.experimental !== 'boolean') {
      throw new Error(`Invalid experimental flag for ${ch.implementation_id}`)
    }
  }
  if (payload.revoked_versions !== undefined) {
    if (!payload.revoked_versions || typeof payload.revoked_versions !== 'object' || Array.isArray(payload.revoked_versions)) {
      throw new Error('Registry payload revoked_versions must be an object')
    }
    for (const [pkg, versions] of Object.entries(payload.revoked_versions)) {
      if (!isValidPackageName(pkg)) throw new Error(`Invalid package in revoked_versions: ${pkg}`)
      if (!Array.isArray(versions) || versions.some(v => typeof v !== 'string' || !SEMVER_RE.test(v))) {
        throw new Error(`Invalid version list in revoked_versions for ${pkg}`)
      }
    }
  }
  return payload
}

async function resolveNpmCli() {
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '../libexec/lib/node_modules/npm/bin/npm-cli.js'),
  ]
  for (const candidate of candidates) {
    try {
      await fs.access(candidate)
      return candidate
    } catch {}
  }
  throw new Error('Current Node runtime is missing npm')
}

export async function generateRegistryKeys({ outDir = path.join(os.homedir(), '.crabot-keys'), force = false } = {}) {
  const resolvedDir = path.resolve(outDir)
  await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 })
  await fs.chmod(resolvedDir, 0o700)

  const targets = KEY_IDS.map(keyId => ({
    keyId,
    privateKeyPath: path.join(resolvedDir, `${keyId}.private.pem`),
    publicKeyPath: path.join(resolvedDir, `${keyId}.public.pem`),
  }))

  if (!force) {
    for (const target of targets) {
      for (const file of [target.privateKeyPath, target.publicKeyPath]) {
        const exists = await fs.access(file).then(() => true, () => false)
        if (exists) throw new Error(`Refusing to overwrite existing key file: ${file} (pass --force to overwrite)`)
      }
    }
  }

  const keys = {}
  for (const target of targets) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    await fs.writeFile(target.privateKeyPath, privateKey, { encoding: 'utf8', mode: 0o600 })
    await fs.chmod(target.privateKeyPath, 0o600)
    await fs.writeFile(target.publicKeyPath, publicKey, { encoding: 'utf8', mode: 0o644 })
    await fs.chmod(target.publicKeyPath, 0o644)
    keys[target.keyId] = {
      publicKeyPath: target.publicKeyPath,
      privateKeyPath: target.privateKeyPath,
      publicKeyPem: publicKey,
    }
  }
  return { outDir: resolvedDir, keys }
}

export function signRegistryPayload({ payload, keyId, privateKeyPem }) {
  validateRegistryPayload(payload)
  if (typeof keyId !== 'string' || !keyId.trim()) throw new Error('key_id is required')
  if (Array.isArray(payload.revoked_key_ids) && payload.revoked_key_ids.includes(keyId)) {
    throw new Error(`Signing key ${keyId} cannot be listed in payload.revoked_key_ids`)
  }
  const payloadBytes = Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8')
  const signature = crypto.sign(null, payloadBytes, privateKeyPem).toString('base64')
  return {
    schema_version: 1,
    key_id: keyId,
    payload_base64: payloadBytes.toString('base64'),
    signature,
  }
}

export function verifySignedRegistryEnvelope({ envelope, publicKeys }) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Envelope must be an object')
  }
  if (envelope.schema_version !== 1) throw new Error('Unsupported envelope schema_version')
  if (typeof envelope.key_id !== 'string' || !publicKeys?.[envelope.key_id]) {
    throw new Error(`Unknown or missing signing key_id: ${String(envelope.key_id)}`)
  }
  if (typeof envelope.payload_base64 !== 'string' || typeof envelope.signature !== 'string') {
    throw new Error('Envelope payload_base64 and signature are required')
  }
  const payloadBytes = Buffer.from(envelope.payload_base64, 'base64')
  const signatureBytes = Buffer.from(envelope.signature, 'base64')
  const valid = crypto.verify(null, payloadBytes, publicKeys[envelope.key_id], signatureBytes)
  if (!valid) throw new Error('Ed25519 signature verification failed')
  const payload = validateRegistryPayload(JSON.parse(payloadBytes.toString('utf8')))
  if (payload.revoked_key_ids?.includes(envelope.key_id)) {
    throw new Error(`Signing key ${envelope.key_id} is revoked inside payload`)
  }
  return { envelope, payload }
}

export async function packRegistry({
  inputPath = path.join(repo, 'registry/channel-registry.json'),
  keyId = 'key-2026-primary',
  privateKeyPath,
  version,
  outDir = path.join(repo, 'artifacts'),
}) {
  if (!privateKeyPath) throw new Error('--private-key is required')
  if (!version || !SEMVER_RE.test(version)) throw new Error(`Invalid package version: ${String(version)}`)

  const payload = JSON.parse(await fs.readFile(path.resolve(inputPath), 'utf8'))
  const privateKeyPem = await fs.readFile(path.resolve(privateKeyPath), 'utf8')
  const envelope = signRegistryPayload({ payload, keyId, privateKeyPem })

  const destination = path.resolve(outDir)
  await fs.mkdir(destination, { recursive: true })
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-channel-registry-pack-'))
  try {
    const manifest = {
      name: '@crabot/channel-registry',
      version,
      description: 'Signed official Crabot channel registry catalog',
      license: 'Apache-2.0',
      publishConfig: { access: 'public' },
      crabot: { registry_schema: 1 },
      files: ['manifest.signed.json', 'README.md'],
    }
    await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    await fs.writeFile(path.join(stage, 'manifest.signed.json'), JSON.stringify(envelope, null, 2) + '\n', 'utf8')
    await fs.writeFile(
      path.join(stage, 'README.md'),
      '# @crabot/channel-registry\n\nOfficial Ed25519-signed channel catalog for Crabot.\n',
      'utf8',
    )
    const npm = await resolveNpmCli()
    const result = await run(
      process.execPath,
      [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', destination],
      { cwd: stage, maxBuffer: 4 * 1024 * 1024 },
    )
    const [{ filename, integrity, shasum }] = JSON.parse(result.stdout)
    return {
      filename,
      path: path.join(destination, filename),
      integrity,
      shasum,
      version,
      serial: payload.serial,
      key_id: keyId,
    }
  } finally {
    await fs.rm(stage, { recursive: true, force: true })
  }
}

function parseFlags(args) {
  const flags = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = args[i + 1]
    if (!next || next.startsWith('--')) flags[key] = true
    else { flags[key] = next; i++ }
  }
  return flags
}

async function runCli(argv) {
  const [command, ...rest] = argv
  const flags = parseFlags(rest)
  if (command === 'keygen') {
    const generated = await generateRegistryKeys({
      ...(typeof flags['out-dir'] === 'string' ? { outDir: flags['out-dir'] } : {}),
      force: flags.force === true,
    })
    const safeReport = {
      outDir: generated.outDir,
      keys: Object.fromEntries(
        Object.entries(generated.keys).map(([id, k]) => [id, {
          publicKeyPath: k.publicKeyPath,
          privateKeyPath: k.privateKeyPath,
          publicKeyPem: k.publicKeyPem,
        }]),
      ),
    }
    console.log(JSON.stringify(safeReport, null, 2))
    return
  }
  if (command === 'sign') {
    const input = typeof flags.input === 'string' ? flags.input : path.join(repo, 'registry/channel-registry.json')
    const keyId = typeof flags['key-id'] === 'string' ? flags['key-id'] : 'key-2026-primary'
    const privateKeyPath = typeof flags['private-key'] === 'string' ? flags['private-key'] : undefined
    const output = typeof flags.output === 'string' ? flags.output : undefined
    if (!privateKeyPath || !output) throw new Error('Usage: sign --input <manifest.json> --key-id <id> --private-key <pemPath> --output <signed.json>')
    const payload = JSON.parse(await fs.readFile(path.resolve(input), 'utf8'))
    const privateKeyPem = await fs.readFile(path.resolve(privateKeyPath), 'utf8')
    const envelope = signRegistryPayload({ payload, keyId, privateKeyPem })
    await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true })
    await fs.writeFile(path.resolve(output), JSON.stringify(envelope, null, 2) + '\n', 'utf8')
    console.log(JSON.stringify({ output: path.resolve(output), key_id: envelope.key_id, serial: payload.serial }, null, 2))
    return
  }
  if (command === 'pack') {
    const summary = await packRegistry({
      ...(typeof flags.input === 'string' ? { inputPath: flags.input } : {}),
      ...(typeof flags['key-id'] === 'string' ? { keyId: flags['key-id'] } : {}),
      privateKeyPath: typeof flags['private-key'] === 'string' ? flags['private-key'] : undefined,
      version: typeof flags.version === 'string' ? flags.version : undefined,
      ...(typeof flags['out-dir'] === 'string' ? { outDir: flags['out-dir'] } : {}),
    })
    console.log(JSON.stringify(summary, null, 2))
    return
  }
  if (command === 'verify') {
    const signedPath = typeof flags.signed === 'string' ? flags.signed : undefined
    const keysPath = typeof flags['public-keys'] === 'string' ? flags['public-keys'] : undefined
    if (!signedPath || !keysPath) throw new Error('Usage: verify --signed <signed.json> --public-keys <jsonPath>')
    const envelope = JSON.parse(await fs.readFile(path.resolve(signedPath), 'utf8'))
    const publicKeys = JSON.parse(await fs.readFile(path.resolve(keysPath), 'utf8'))
    const { payload } = verifySignedRegistryEnvelope({ envelope, publicKeys })
    console.log(JSON.stringify({ ok: true, key_id: envelope.key_id, serial: payload.serial, channels: payload.channels.length }, null, 2))
    return
  }
  throw new Error('Usage: pack-channel-registry.mjs <keygen|sign|pack|verify> [options]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
