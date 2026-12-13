import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHANNEL_REGISTRY_PACKAGE_NAME,
  ChannelRegistryStore,
  extractFileFromTarGz,
  verifySignedRegistryEnvelope,
  verifyTarballIntegrity,
} from './channel-registry.js'
import { CHANNEL_NPM_REGISTRY } from './channel-package.js'
// @ts-expect-error ESM release helper script
import { generateRegistryKeys, packRegistry, signRegistryPayload } from '../../scripts/pack-channel-registry.mjs'

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function basePayload(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    serial: 1,
    published_at: '2026-12-13T00:00:00.000Z',
    revoked_key_ids: [] as string[],
    revoked_versions: {} as Record<string, string[]>,
    channels: [
      {
        implementation_id: 'channel-feishu',
        platform: 'feishu',
        name: '飞书 / Lark',
        package_name: 'crabot-channel-feishu',
        baseline_version: '0.1.1',
        compatible_range: '>=0.1.1 <0.2.0',
        host_api: 1,
        description: '飞书定制描述',
        experimental: false,
      },
      {
        implementation_id: 'channel-matrix',
        platform: 'matrix',
        name: 'Matrix',
        package_name: 'crabot-channel-matrix',
        baseline_version: '0.1.0',
        compatible_range: '>=0.1.0 <0.2.0',
        host_api: 1,
        description: 'Matrix 私有化协作渠道',
        experimental: false,
      },
    ],
    ...overrides,
  }
}

function createTarGz(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0)
    const nameBytes = Buffer.from(entry.name, 'utf8')
    nameBytes.copy(header, 0, 0, Math.min(nameBytes.length, 100))
    Buffer.from('0000644\0', 'ascii').copy(header, 100)
    Buffer.from('0000000\0', 'ascii').copy(header, 108)
    Buffer.from('0000000\0', 'ascii').copy(header, 116)
    Buffer.from(`${entry.content.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124)
    Buffer.from('00000000000\0', 'ascii').copy(header, 136)
    Buffer.from('        ', 'ascii').copy(header, 148)
    header[156] = '0'.charCodeAt(0)
    Buffer.from('ustar\0', 'ascii').copy(header, 257)
    Buffer.from('00', 'ascii').copy(header, 263)
    let sum = 0
    for (const byte of header) sum += byte
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148)
    blocks.push(header)

    const padLen = (512 - (entry.content.length % 512)) % 512
    blocks.push(entry.content, Buffer.alloc(padLen, 0))
  }
  blocks.push(Buffer.alloc(1024, 0))
  return zlib.gzipSync(Buffer.concat(blocks))
}

describe('ChannelRegistryStore & signed manifest verification', () => {
  it('supports dual-key verification, key rotation with revoked_key_ids, and ignores expires_at', async () => {
    const keyDir = await makeTempDir('registry-keys-')
    const generated = await generateRegistryKeys({ outDir: keyDir })
    const publicKeys = {
      'key-2026-primary': generated.keys['key-2026-primary'].publicKeyPem,
      'key-2026-backup': generated.keys['key-2026-backup'].publicKeyPem,
    }
    const primaryPriv = await fs.readFile(generated.keys['key-2026-primary'].privateKeyPath, 'utf8')
    const backupPriv = await fs.readFile(generated.keys['key-2026-backup'].privateKeyPath, 'utf8')

    const env1 = signRegistryPayload({
      payload: basePayload({ serial: 1, expires_at: '2020-01-01T00:00:00.000Z' }),
      keyId: 'key-2026-primary',
      privateKeyPem: primaryPriv,
    })
    const verified1 = verifySignedRegistryEnvelope(env1, { publicKeys })
    expect(verified1.payload.serial).toBe(1)

    const env2 = signRegistryPayload({
      payload: basePayload({ serial: 2, revoked_key_ids: ['key-2026-primary'] }),
      keyId: 'key-2026-backup',
      privateKeyPem: backupPriv,
    })
    const verified2 = verifySignedRegistryEnvelope(env2, { publicKeys, minSerial: 1 })
    expect(verified2.payload.serial).toBe(2)

    const envOldKey = signRegistryPayload({
      payload: basePayload({ serial: 3 }),
      keyId: 'key-2026-primary',
      privateKeyPem: primaryPriv,
    })
    expect(() =>
      verifySignedRegistryEnvelope(envOldKey, {
        publicKeys,
        minSerial: 2,
        revokedKeyIds: verified2.payload.revoked_key_ids,
      }),
    ).toThrow(/revoked/i)
  })

  it('rejects tampered payloads, bad signatures, rollback serials, and falls back offline on missing or corrupt cache', async () => {
    const keyDir = await makeTempDir('registry-keys-')
    const storeDir = await makeTempDir('registry-store-')
    const generated = await generateRegistryKeys({ outDir: keyDir })
    const publicKeys = {
      'key-2026-primary': generated.keys['key-2026-primary'].publicKeyPem,
      'key-2026-backup': generated.keys['key-2026-backup'].publicKeyPem,
    }
    const primaryPriv = await fs.readFile(generated.keys['key-2026-primary'].privateKeyPath, 'utf8')

    const store = new ChannelRegistryStore(storeDir, { publicKeys })
    const initial = store.getEffectiveCatalogSync()
    expect(initial.serial).toBeUndefined()
    expect(initial.items).toHaveLength(6)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await fs.writeFile(path.join(storeDir, 'registry-manifest.json'), '{broken-json', 'utf8')
    expect(store.getEffectiveCatalogSync().items).toHaveLength(6)
    expect(warn).toHaveBeenCalled()
    await fs.rm(path.join(storeDir, 'registry-manifest.json'), { force: true })

    const envelope = signRegistryPayload({
      payload: basePayload({ serial: 5 }),
      keyId: 'key-2026-primary',
      privateKeyPem: primaryPriv,
    })

    const tamperedPayload = Buffer.from(JSON.stringify(basePayload({ serial: 99 })), 'utf8').toString('base64')
    expect(() =>
      verifySignedRegistryEnvelope({ ...envelope, payload_base64: tamperedPayload }, { publicKeys }),
    ).toThrow(/signature/i)

    const badSig = Buffer.alloc(64, 1).toString('base64')
    expect(() =>
      verifySignedRegistryEnvelope({ ...envelope, signature: badSig }, { publicKeys }),
    ).toThrow(/signature/i)

    expect(() =>
      verifySignedRegistryEnvelope(envelope, { publicKeys, minSerial: 6 }),
    ).toThrow(/rollback/i)
  })

  it('packs a real @crabot/channel-registry tarball, verifies integrity & PAX/USTAR extraction, and enforces anti-rollback & origin checks', async () => {
    const keyDir = await makeTempDir('registry-keys-')
    const workDir = await makeTempDir('registry-pack-')
    const storeDir = await makeTempDir('registry-store-')

    const generated = await generateRegistryKeys({ outDir: keyDir })
    const publicKeys = {
      'key-2026-primary': generated.keys['key-2026-primary'].publicKeyPem,
      'key-2026-backup': generated.keys['key-2026-backup'].publicKeyPem,
    }

    const input1 = path.join(workDir, 'manifest-1.json')
    await fs.writeFile(
      input1,
      JSON.stringify(
        basePayload({
          serial: 2,
          revoked_versions: { 'crabot-channel-slack': ['0.1.3'] },
          channels: [
            ...basePayload().channels,
            {
              implementation_id: 'channel-future-v2',
              platform: 'future',
              name: 'Future V2',
              package_name: '@crabot/channel-future',
              baseline_version: '0.1.0',
              compatible_range: '>=0.1.0 <0.2.0',
              host_api: 2,
            },
          ],
        }),
        null,
        2,
      ),
      'utf8',
    )
    const packed1 = await packRegistry({
      inputPath: input1,
      keyId: 'key-2026-primary',
      privateKeyPath: generated.keys['key-2026-primary'].privateKeyPath,
      version: '0.1.0',
      outDir: path.join(workDir, 'out'),
    })
    const tgz1 = await fs.readFile(packed1.path)
    expect(verifyTarballIntegrity(tgz1, packed1.integrity)).toBe(true)
    expect(verifyTarballIntegrity(tgz1, 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==')).toBe(false)

    const extracted = extractFileFromTarGz(tgz1, ['package/manifest.signed.json', 'manifest.signed.json'])
    expect(JSON.parse(extracted.toString('utf8')).key_id).toBe('key-2026-primary')

    const store = new ChannelRegistryStore(storeDir, { publicKeys })
    const tarballUrl1 = `https://cdn.npmmirror.com/${CHANNEL_REGISTRY_PACKAGE_NAME}/-/channel-registry-0.1.0.tgz`
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `${CHANNEL_NPM_REGISTRY}/${encodeURIComponent(CHANNEL_REGISTRY_PACKAGE_NAME)}`) {
        return {
          ok: true,
          status: 200,
          url,
          json: async () => ({
            versions: {
              '0.1.0': {
                crabot: { registry_schema: 1 },
                dist: { tarball: tarballUrl1, integrity: packed1.integrity },
              },
              '0.2.0-rc.1': {
                crabot: { registry_schema: 1 },
                dist: { tarball: tarballUrl1, integrity: packed1.integrity },
              },
              '0.2.0': {
                crabot: { registry_schema: 2 },
                dist: { tarball: tarballUrl1, integrity: packed1.integrity },
              },
            },
          }),
        }
      }
      if (url === tarballUrl1) {
        return {
          ok: true,
          status: 200,
          url,
          headers: new Headers({ 'content-length': String(tgz1.length) }),
          arrayBuffer: async () => tgz1.buffer.slice(tgz1.byteOffset, tgz1.byteOffset + tgz1.byteLength),
        }
      }
      return { ok: false, status: 404, url }
    })

    const effective = await store.refresh({ fetch: fetchMock as any })
    expect(effective.serial).toBe(2)
    expect(effective.revokedVersions).toEqual({ 'crabot-channel-slack': ['0.1.3'] })
    expect(effective.items.some(i => i.implementation_id === 'channel-matrix')).toBe(true)
    expect(effective.items.some(i => i.implementation_id === 'channel-future-v2')).toBe(false)

    // Restarted store loads offline cache cleanly
    const reloaded = new ChannelRegistryStore(storeDir, { publicKeys })
    expect(reloaded.getEffectiveCatalogSync().items.find(i => i.implementation_id === 'channel-matrix')?.description).toBe(
      'Matrix 私有化协作渠道',
    )

    // Reject rollback serial (serial 1 < cached serial 2) while preserving serial 2 cache
    const inputRollback = path.join(workDir, 'manifest-rollback.json')
    await fs.writeFile(inputRollback, JSON.stringify(basePayload({ serial: 1 })), 'utf8')
    const packedRollback = await packRegistry({
      inputPath: inputRollback,
      keyId: 'key-2026-primary',
      privateKeyPath: generated.keys['key-2026-primary'].privateKeyPath,
      version: '0.1.1',
      outDir: path.join(workDir, 'out'),
    })
    const tgzRollback = await fs.readFile(packedRollback.path)
    const tarballUrlRollback = `https://cdn.npmmirror.com/${CHANNEL_REGISTRY_PACKAGE_NAME}/-/channel-registry-0.1.1.tgz`
    await expect(
      store.refresh({
        fetch: (async (url: string) => {
          if (url.endsWith('channel-registry')) {
            return {
              ok: true,
              status: 200,
              url,
              json: async () => ({
                versions: {
                  '0.1.1': {
                    crabot: { registry_schema: 1 },
                    dist: { tarball: tarballUrlRollback, integrity: packedRollback.integrity },
                  },
                },
              }),
            }
          }
          return {
            ok: true,
            status: 200,
            url,
            arrayBuffer: async () => tgzRollback.buffer.slice(tgzRollback.byteOffset, tgzRollback.byteOffset + tgzRollback.byteLength),
          }
        }) as any,
      }),
    ).rejects.toThrow(/rollback/i)
    expect(store.getEffectiveCatalogSync().serial).toBe(2)

    // Reject untrusted tarball origin and bad integrity
    const badTgz = createTarGz([{ name: 'package/manifest.signed.json', content: Buffer.from('{}') }])
    const badDigest = `sha512-${crypto.createHash('sha512').update(badTgz).digest('base64')}`
    await expect(
      store.refresh({
        fetch: (async () => ({
          ok: true,
          status: 200,
          url: `${CHANNEL_NPM_REGISTRY}/${encodeURIComponent(CHANNEL_REGISTRY_PACKAGE_NAME)}`,
          json: async () => ({
            versions: {
              '0.1.2': {
                crabot: { registry_schema: 1 },
                dist: { tarball: 'https://registry.npmjs.org/evil.tgz', integrity: badDigest },
              },
            },
          }),
        })) as any,
      }),
    ).rejects.toThrow(/escaped its registry/i)
  })
})
