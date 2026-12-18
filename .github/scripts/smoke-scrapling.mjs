#!/usr/bin/env node
// 使用真实 Node MCP SDK 和最终入口验证发行载荷，不依赖 BrowserManager。
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
const root = await realpath(resolve(process.argv[2] ?? '.'))
function isUnselectedStagedRelease(coreRoot) {
  if (!existsSync(join(coreRoot, 'core-release.json')) && !existsSync(join(coreRoot, 'core-files.json'))) return false
  if (process.platform === 'linux' && (existsSync('/etc/crabot/system/instances.json') || existsSync('/etc/crabot/cluster.version'))) return false
  const req = createRequire(join(coreRoot, 'package.json'))
  if (req('./scripts/lib/cli-location.cjs').locateCliInstallation(coreRoot)) return false
  if (process.platform === 'darwin' && req('./scripts/lib/mac-app-binding.cjs').macAppPathForCore(coreRoot)) return false
  if (process.platform === 'linux' && req('./scripts/lib/ubuntu-app-binding.cjs').ubuntuAppForCore(coreRoot)) return false
  return true
}
if (isUnselectedStagedRelease(root)) {
  const exec = promisify(execFile)
  const stagedNode = join(root, process.platform === 'win32' ? '.product-runtime/node/node.exe' : '.product-runtime/node/bin/node')
  const nodeBin = existsSync(stagedNode) ? stagedNode : process.execPath
  const tempBase = await realpath(process.env.RUNNER_TEMP || tmpdir())
  const tempParent = await realpath(await mkdtemp(join(tempBase, 'c-')))
  const installRoot = join(tempParent, 'c'), installData = join(tempParent, 'd')
  const childEnv = { ...process.env, DATA_DIR: installData }
  for (const key of ['CRABOT_HOME', 'CRABOT_DEV', 'CRABOT_PORT_OFFSET', 'CRABOT_PRODUCT_REQUIRED']) delete childEnv[key]
  try {
    const installScript = `import{pathToFileURL}from'node:url';import{join}from'node:path';
      const[sourceRoot,installRoot,dataDir]=process.argv.slice(1);
      const{installStandaloneCli}=await import(pathToFileURL(join(sourceRoot,'scripts/lib/standalone-cli-install.mjs')).href);
      process.stdout.write((await installStandaloneCli({sourceRoot,installRoot,dataDir})).coreRoot);`
    const { stdout: installedCore } = await exec(nodeBin, ['--input-type=module', '-e', installScript, root, installRoot, installData],
      { env: childEnv, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 })
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), installedCore.trim(), ...process.argv.slice(3)],
      { env: childEnv, stdio: 'inherit' })
    const [code, signal] = await once(child, 'exit')
    if (code !== 0) throw new Error(`Staged scrapling smoke failed (code=${code}, signal=${signal})`)
    const verifyScript = `import{pathToFileURL}from'node:url';import{join}from'node:path';
      const{verifyCoreRelease}=await import(pathToFileURL(join(process.argv[1],'scripts/lib/core-release.mjs')).href);
      await verifyCoreRelease(process.argv[1]);`
    await exec(nodeBin, ['--input-type=module', '-e', verifyScript, root],
      { env: childEnv, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 })
  } finally {
    await rm(tempParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
  process.exit(0)
}
const require = createRequire(join(root, 'crabot-agent/package.json'))
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const { resolveScraplingConfig, loadRuntime } = require(join(root, 'scripts/lib/scrapling-runtime.cjs'))
const { directory, manifest } = loadRuntime(root, { full: true })
const cryptoCheck = spawnSync(join(directory, manifest.command), ['-I', '-B', fileURLToPath(new URL('./smoke-scrapling-crypto.py', import.meta.url)), directory], { env: process.env, stdio: 'inherit', timeout: 30000 })
if (cryptoCheck.error || cryptoCheck.status !== 0) throw cryptoCheck.error ?? new Error(`cryptography check exited ${cryptoCheck.status}`)
const privateDir = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), 'cb-scr-'))
const site = createServer((req, res) => {
  if (req.url === '/cookie/set') res.setHeader('Set-Cookie', 'scrapling=retained; Path=/')
  res.setHeader('Content-Type', 'text/html')
  res.end(`<html><body style="background:#dbeafe;font-size:32px"><main>Crabot runtime verified</main><p id="cookie">${req.headers.cookie ?? ''}</p><p id="js">waiting</p><script>document.getElementById('js').textContent='JavaScript verified'</script></body></html>`)
})
site.listen(0, '127.0.0.1')
await once(site, 'listening')
const url = `http://127.0.0.1:${site.address().port}`
const entry = { is_builtin: true, name: 'scrapling', transport: 'stdio', command: 'scrapling', args: ['mcp'] }
const config = resolveScraplingConfig(root, privateDir, entry, { name: 'scrapling' })
const transport = new StdioClientTransport({ command: config.command, args: config.args, env: { ...process.env, ...config.env, CRABOT_SCRAPLING_SYSTEM: '1' }, stderr: 'inherit' })
const client = new Client({ name: 'crabot-release-check', version: '1' }, { capabilities: {} })
function check(value, message) { if (!value) throw new Error(message) }
async function call(name, args, text) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 })
  check(!result.isError, `${name} failed: ${JSON.stringify(result.content)}`)
  if (text) check(JSON.stringify(result).includes(text), `${name} did not return ${text}`)
  return result
}
try {
  await client.connect(transport)
  const tools = await client.listTools()
  check(tools.tools.length === 13, 'expected thirteen upstream tools')
  const rejected = await client.callTool({ name: 'open_session', arguments: { session_type: 'dynamic', headless: false } })
  check(rejected.isError && JSON.stringify(rejected).includes('headless=true'), 'system mode must reject local headful')
  await call('make_request', { url, extraction_type: 'text' }, 'Crabot runtime verified')
  for (const name of ['fetch', 'stealthy_fetch']) await call(name, { url, extraction_type: 'text', google_search: false }, 'JavaScript verified')
  for (const session_type of ['dynamic', 'stealthy', 'static']) {
    const opened = await call(session_type === 'static' ? 'open_request_session' : 'open_session', session_type === 'static' ? {} : { session_type })
    const session_id = opened.structuredContent?.session_id
    check(session_id, 'expected structured session_id')
    const fetch = session_type === 'static' ? 'session_make_request' : 'session_fetch'
    await call(fetch, { url: url + '/cookie/set', session_id })
    await call(fetch, { url: url + '/cookie/read', session_id, extraction_type: 'text' }, 'scrapling=retained')
    if (session_type !== 'static') {
      if (process.argv.includes('--kernel-check')) {
        check(process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true', 'kernel check requires disposable Ubuntu CI')
        const observed = spawnSync('/usr/bin/sudo', ['-n', '/usr/bin/python3', fileURLToPath(new URL('./ubuntu-renderer-sandbox.py', import.meta.url)),
          String(transport.pid), String(process.getuid())], { encoding: 'utf8', timeout: 10000 })
        check(!observed.error && observed.status === 0, 'kernel sandbox observation failed: ' + observed.stderr)
        console.log('CRABOT_BROWSER_KERNEL ' + JSON.stringify({ session_type, ...JSON.parse(observed.stdout) }))
      }
      const shot = await call('screenshot', { url, session_id })
      const png = Buffer.from(shot.content.find(c => c.type === 'image')?.data ?? '', 'base64')
      check(png.length > 4000 && png.subarray(1, 4).toString() === 'PNG', 'expected nonempty screenshot')
      await writeFile(join(privateDir, `${session_type}.png`), png)
    }
    await call('close_session', { session_id })
  }
  if (!process.argv.includes('--offline')) {
    for (const name of ['make_request', 'fetch', 'stealthy_fetch']) await call(name, { url: 'https://example.com', extraction_type: 'text' }, 'documentation examples')
  }
  // 再走 Crabot 的生产 connector，验证 schema 校验和工具输出转换。
  const { McpConnector } = require(join(root, 'crabot-agent/dist/agent/mcp-connector.js'))
  const { createPersonalMcpTransport } = require(join(root, 'crabot-agent/dist/agent/personal-mcp-transport.js'))
  const systemMode = require(join(root, 'scripts/lib/system-host-execution.cjs')).requiresManagedWork(root)
  const connector = new McpConnector(systemMode
    ? async cfg => new StdioClientTransport({ command: cfg.command, args: cfg.args, env: { ...process.env, ...cfg.env }, stderr: 'inherit' })
    : createPersonalMcpTransport())
  try {
    await connector.connectAll([config])
    const tools = connector.getAllTools()
    check(tools.length === 13, 'Crabot connector must expose thirteen tools')
    const result = await tools.find(tool => tool.name === 'mcp__scrapling__fetch').call({ url, extraction_type: 'text' })
    check(!result.isError && result.output.includes('JavaScript verified'), 'Crabot connector browser call failed')
  } finally {
    await connector.disconnectAll()
  }
  // 故意留一个浏览器 session：stdio EOF 的清理也必须覆盖。
  await call('open_session', { session_type: 'dynamic' })
  console.log(JSON.stringify({ result: 'passed', tools: tools.tools.map(t => t.name), screenshots: privateDir, https: !process.argv.includes('--offline') }))
} finally {
  await client.close()
  site.close()
  if (!process.env.CRABOT_KEEP_SMOKE_ARTIFACTS) await rm(privateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
