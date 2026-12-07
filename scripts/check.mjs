#!/usr/bin/env node

// Crabot Check — 检查各模块运行状态

import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { probeMmModules, probeHealthStatus } from './lib/mm-probe.mjs'
import { resolveCliDataDir } from './lib/instance.mjs'
import { hasRuntimeControl } from './lib/runtime-control.cjs'
import { inspectInstance } from './lib/instance-runtime.mjs'

const dataDir = resolveCliDataDir({ homeDir: resolve(homedir(), '.crabot') })
const OFFSET = parseInt(process.env.CRABOT_PORT_OFFSET || '0', 10)
const privateControl = hasRuntimeControl(dataDir)
let mmPort = 19000 + OFFSET
let webPort = 3000 + OFFSET
try {
  const instance = inspectInstance(dataDir)
  if (instance.state === 'running' && instance.record?.mm) {
    mmPort = instance.record.mm_port
    if (Number.isInteger(instance.record.web_port)) webPort = instance.record.web_port
  }
} catch { /* fallback to default offset port when runtime metadata is unavailable */ }
const modules = await probeMmModules(mmPort, undefined, { dataDir })
const adminPort = modules?.find((m) => m.module_id === 'admin-web')?.port
const rpcOptions = {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: '{}',
}

const services = [
  { name: 'Module Manager', port: mmPort, options: rpcOptions },
  { name: 'Admin (RPC)',    port: adminPort, options: rpcOptions },
  { name: 'Admin (Web)',    port: webPort },
]

const green = (s) => `\x1b[32m${s}\x1b[0m`
const red   = (s) => `\x1b[31m${s}\x1b[0m`
const bold  = (s) => `\x1b[1m${s}\x1b[0m`

console.log(bold('\n  Crabot Status\n'))

for (const svc of services) {
  if (!Number.isInteger(svc.port) || svc.port < 1 || svc.port > 65535) {
    console.log(`  ${red('●')} ${svc.name.padEnd(20)} (port unavailable)`)
    continue
  }
  try {
    if (svc.options) {
      const health = await probeHealthStatus(svc.port, undefined, { dataDir })
      console.log(`  ${health ? green('●') : red('●')} ${svc.name.padEnd(20)} ${privateControl ? 'local IPC' : ':' + svc.port}${health ? ` (${health})` : ' (unreachable)'}`)
      continue
    }
    const res = await fetch(`http://localhost:${svc.port}/health`, {
      ...svc.options,
      signal: AbortSignal.timeout(2000),
    })
    if (res.ok) {
      console.log(`  ${green('●')} ${svc.name.padEnd(20)} :${svc.port}`)
    } else {
      console.log(`  ${red('●')} ${svc.name.padEnd(20)} :${svc.port}  (HTTP ${res.status})`)
    }
  } catch {
    console.log(`  ${red('●')} ${svc.name.padEnd(20)} :${svc.port}  (unreachable)`)
  }
}

console.log()
