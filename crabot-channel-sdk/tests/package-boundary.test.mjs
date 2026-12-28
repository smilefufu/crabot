import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  ModuleBase,
  RpcClient,
  RpcError,
  RpcCallError,
  RuntimeRpcPeer,
  RuntimeRpcError,
  ProxyManager,
  proxyManager,
  MediaHandleStore,
  MediaFetchManager,
  MediaCleaner,
  formatHandlerError,
  rpcErrorHttpStatus,
  isRpcErrorLike,
  isSensitiveRpcCall,
  mountChannel,
  validateInstanceId,
  parseMarkdownFormat,
  markdownToTelegramHtml,
  VOICE_MODEL_VERSIONS,
  voiceSessionId,
  pcm16Wave,
  canonicalizeJson,
  sha256CanonicalJson,
} from '../dist/index.js'

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('public SDK exports core primitives and voice-only sensitive RPC closure', () => {
  for (const sym of [
    ModuleBase, RpcClient, RpcError, RpcCallError, RuntimeRpcPeer, RuntimeRpcError,
    ProxyManager, proxyManager, MediaHandleStore, MediaFetchManager, MediaCleaner,
    formatHandlerError, rpcErrorHttpStatus, isRpcErrorLike, isSensitiveRpcCall,
    mountChannel, validateInstanceId, parseMarkdownFormat, markdownToTelegramHtml,
    VOICE_MODEL_VERSIONS, voiceSessionId, pcm16Wave, canonicalizeJson, sha256CanonicalJson,
  ]) {
    assert.ok(sym !== undefined)
  }
  assert.equal(isSensitiveRpcCall('get_voice_config', {}), true)
  assert.equal(isSensitiveRpcCall('register_voice_runtime', {}), true)
  assert.equal(isSensitiveRpcCall('agent_builtin_shell', {}), false)
  assert.equal(isSensitiveRpcCall('get_agent_config', {}), false)
  assert.equal(isSensitiveRpcCall('write_short_term', { access_context: { actor_kind: 'conversation', memory_enabled: true } }), false)
})

test('formatHandlerError and rpcErrorHttpStatus preserve code/status across package copies', () => {
  const foreignRpcError = Object.assign(new Error('forbidden across boundary'), {
    name: 'RpcError',
    code: 'FORBIDDEN',
    details: { reason: 'acl' },
  })
  assert.equal(isRpcErrorLike(foreignRpcError), true)
  assert.equal(rpcErrorHttpStatus(foreignRpcError), 403)
  const formatted = formatHandlerError(foreignRpcError, 'req-foreign-1')
  assert.equal(formatted.success, false)
  assert.equal(formatted.error?.code, 'FORBIDDEN')
  assert.equal(formatted.error?.message, 'forbidden across boundary')
  assert.deepEqual(formatted.error?.details, { reason: 'acl' })

  const foreignCallError = Object.assign(new Error('unauthorized call'), {
    name: 'RpcCallError',
    code: 'UNAUTHORIZED',
  })
  assert.equal(isRpcErrorLike(foreignCallError), true)
  assert.equal(rpcErrorHttpStatus(foreignCallError), 401)
  assert.equal(formatHandlerError(foreignCallError, 'req-foreign-2').error?.code, 'UNAUTHORIZED')
})

test('npm pack produces clean public tarball with zero host-internal leaks or source escape', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-channel-sdk-pack-'))
  try {
    const raw = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', outDir], {
      cwd: pkgDir,
      encoding: 'utf8',
    })
    const [{ files }] = JSON.parse(raw)
    const paths = files.map(f => f.path)
    assert.ok(paths.includes('dist/index.js'))
    assert.ok(paths.includes('dist/index.d.ts'))
    assert.ok(paths.includes('assets/voice-service-test.wav'))
    assert.ok(paths.includes('README.md'))
    assert.ok(paths.includes('LICENSE'))

    const forbidden = /(?:memory-access|workspace-|agent-|execution-|managed-desktop|self-management|slash-commands|cli-domains|permission-entries|computer-use|gemini-api|\.test\.|\.map$)/
    for (const filePath of paths) {
      assert.equal(forbidden.test(filePath), false, `Forbidden internal file in tarball: ${filePath}`)
    }

    async function walkDist(dir) {
      const entries = await fs.readdir(dir, { withFileTypes: true })
      const out = []
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) out.push(...await walkDist(full))
        else if (entry.name.endsWith('.js') || entry.name.endsWith('.d.ts')) out.push(full)
      }
      return out
    }
    for (const compiledFile of await walkDist(path.join(pkgDir, 'dist'))) {
      const text = await fs.readFile(compiledFile, 'utf8')
      assert.equal(text.includes('crabot-shared'), false, `Compiled file references crabot-shared: ${compiledFile}`)
    }
  } finally {
    await fs.rm(outDir, { recursive: true, force: true })
  }
})

test('shares proxyManager singleton, preserves subclass-safe RpcError/RpcCallError instanceof, and keeps internal matcher out of public barrel', async () => {
  const sharedNs = await import('../../crabot-shared/dist/index.js')
  const sdkNs = await import('../dist/index.js')

  const sdkErr = new sdkNs.RpcError('FORBIDDEN', 'x')
  const sharedErr = new sharedNs.RpcError('FORBIDDEN', 'y')
  const sdkCallErr = new sdkNs.RpcCallError('NOT_FOUND', 'x')
  const sharedCallErr = new sharedNs.RpcCallError('NOT_FOUND', 'y')

  assert.equal(sdkErr instanceof sharedNs.RpcError, true)
  assert.equal(sharedErr instanceof sdkNs.RpcError, true)
  assert.equal(sdkCallErr instanceof sharedNs.RpcCallError, true)
  assert.equal(sharedCallErr instanceof sdkNs.RpcCallError, true)
  assert.equal(sdkErr instanceof sharedNs.RpcCallError, false)

  class CustomSub extends sharedNs.RpcError {}
  const subErr = new CustomSub('X', 'z')
  assert.equal(sharedErr instanceof CustomSub, false)
  assert.equal(sdkErr instanceof CustomSub, false)
  assert.equal(subErr instanceof CustomSub, true)
  assert.equal(subErr instanceof sdkNs.RpcError, true)

  assert.equal(sharedNs.proxyManager === sdkNs.proxyManager, true)
  try {
    sharedNs.proxyManager.updateConfig({ mode: 'custom', custom_url: 'http://127.0.0.1:9999' })
    assert.equal(sdkNs.proxyManager.getProxyUrl(), 'http://127.0.0.1:9999')
    assert.equal(sdkNs.proxyManager.getConfig().mode, 'custom')
  } finally {
    sharedNs.proxyManager.updateConfig({ mode: 'system' })
  }

  assert.equal('registerSensitiveRpcMatcher' in sdkNs, false)
})

test('supports CommonJS createRequire resolve and require() from host and channel plugins', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-channel-sdk-cjs-'))
  try {
    const scopeDir = path.join(tmpDir, 'node_modules', '@crabot')
    await fs.mkdir(scopeDir, { recursive: true })
    await fs.symlink(pkgDir, path.join(scopeDir, 'channel-sdk'))
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'cjs-plugin-fixture', version: '0.0.0' }),
    )
    const req = createRequire(path.join(tmpDir, 'package.json'))
    const resolved = req.resolve('@crabot/channel-sdk')
    assert.ok(resolved.endsWith(path.join('dist', 'index.js')), `unexpected resolved path: ${resolved}`)
    const loaded = req('@crabot/channel-sdk')
    assert.equal(typeof loaded.ModuleBase, 'function')
    assert.equal(typeof loaded.MediaFetchManager, 'function')
    assert.equal(typeof loaded.mountChannel, 'function')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
