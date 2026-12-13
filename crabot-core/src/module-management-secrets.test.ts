import { it, expect, vi } from 'vitest'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import ModuleManager from './index.js'

// Windows cleanup includes several bounded OS process-tree queries.
it.each(['crabot-agent', 'admin-web', 'custom-module'])('the actual %s child receives only its own management credentials', async id => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crabot-module-env-'))
  const script = path.join(directory, 'child.cjs'), output = path.join(directory, 'result.json')
  await writeFile(script, 'require("node:fs").writeFileSync(process.argv[2],JSON.stringify({keys:Object.keys(process.env),bearer:!!process.env.CRABOT_CORE_AGENT_RUNTIME_BEARER,custom:process.env.TEST_CUSTOM,path:!!(process.env.PATH||process.env.Path)}));setInterval(()=>{},1000)')
  const mm = new ModuleManager({ modules: [], shutdown_timeout: 1 }, directory) as any
  mm.publishEvent = vi.fn(async () => {})
  mm.modules.set(id, { module_id: id, module_type: id === 'crabot-agent' ? 'agent' : 'admin', entry: `"${process.execPath}" "${script}" "${output}"`, cwd: directory,
    env: { CRABOT_JWT_SECRET: 'fixture-runtime-secret', CRABOT_ADMIN_PASSWORD: 'fixture-password',
      CRABOT_ADMIN_CUTOVER_BEARER: 'fixture-cutover', crabot_jwt_secret: 'fixture-mixed-case', TEST_CUSTOM: 'preserved' },
    auto_start: false, auto_restart: false, skip_health_check: true,
    start_priority: 1, status: 'stopped', port: 29991 })
  try {
    await mm.startModuleProcess(id)
    let result: any
    await vi.waitFor(async () => { result = JSON.parse(await readFile(output, 'utf8')); expect(result.bearer).toBe(id === 'crabot-agent') }, { timeout: 5000 })
    expect(result.custom).toBe('preserved'); expect(result.path).toBe(true)
    const keys = result.keys.map((key: string) => key.toUpperCase())
    for (const key of ['CRABOT_JWT_SECRET', 'CRABOT_ADMIN_PASSWORD', 'CRABOT_ADMIN_CUTOVER_BEARER']) {
      expect(keys.includes(key)).toBe(id === 'admin-web')
    }
  } finally {
    // The public RPC only acknowledges scheduling; cleanup must await actual exit.
    await mm.stopModuleProcess(id, 'shutdown')
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}, 30_000)

it('whitelists inherited host environment variables for channel child processes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'crabot-channel-env-whitelist-'))
  const script = path.join(directory, 'child.cjs'), output = path.join(directory, 'result.json')
  await writeFile(script, 'require("node:fs").writeFileSync(process.argv[2],JSON.stringify({openai:process.env.OPENAI_API_KEY,npm:process.env.NPM_TOKEN,aws:process.env.AWS_SECRET_ACCESS_KEY,proxy:process.env.HTTP_PROXY,productRoot:process.env.CRABOT_PRODUCT_ROOT,matrixToken:process.env.MATRIX_AS_TOKEN,hasPath:!!(process.env.PATH||process.env.Path)}));setInterval(()=>{},1000)')

  vi.stubEnv('OPENAI_API_KEY', 'sk-host-secret')
  vi.stubEnv('NPM_TOKEN', 'npm-host-secret')
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-host-secret')
  vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:7890')
  vi.stubEnv('CRABOT_PRODUCT_ROOT', '/tmp/crabot-product-root')

  const mm = new ModuleManager({ modules: [], shutdown_timeout: 1 }, directory) as any
  mm.publishEvent = vi.fn(async () => {})
  mm.modules.set('matrix-1', {
    module_id: 'matrix-1',
    module_type: 'channel',
    entry: `"${process.execPath}" "${script}" "${output}"`,
    cwd: directory,
    env: { MATRIX_AS_TOKEN: 'as-token-instance-secret' },
    auto_start: false,
    auto_restart: false,
    skip_health_check: true,
    start_priority: 30,
    status: 'stopped',
    port: 29992,
  })

  try {
    await mm.startModuleProcess('matrix-1')
    let result: any
    await vi.waitFor(async () => {
      result = JSON.parse(await readFile(output, 'utf8'))
    }, { timeout: 5000 })
    expect(result).toEqual({
      proxy: 'http://127.0.0.1:7890',
      productRoot: '/tmp/crabot-product-root',
      matrixToken: 'as-token-instance-secret',
      hasPath: true,
    })
  } finally {
    vi.unstubAllEnvs()
    await mm.stopModuleProcess('matrix-1', 'shutdown')
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}, 30_000)
