#!/usr/bin/env node
import './_preflight.mjs'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import { resolveCliDataDir } from './lib/instance.mjs'
import { acquireCliLock, releaseCliLock, hasInheritedCliLock } from './lib/cli-lock.mjs'
import { stopInstance } from './lib/instance-controller.mjs'

const dataDir = resolveCliDataDir({ homeDir: resolve(homedir(), '.crabot') })
const root = resolve(fileURLToPath(new URL('../', import.meta.url)))
let lock, operation
try {
  const personal = process.platform === 'linux' && existsSync(resolve(root, 'core-release.json'))
    ? await (await import('./lib/linux-user-lifecycle.mjs')).installedLinuxUserLifecycle(root, dataDir) : null
  operation = await personal?.lock('stop')
  if (!hasInheritedCliLock(dataDir)) lock = await acquireCliLock(dataDir, 'stop')
  if (personal) await personal.stop()
  else await stopInstance(dataDir, { log: message => console.log(`[crabot] ${message}`) })
} catch (error) {
  console.error(`[crabot] ${error.message}`)
  process.exitCode = 1
} finally { releaseCliLock(lock); releaseCliLock(operation) }
