#!/usr/bin/env node
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createStream } from 'rotating-file-stream'
import { runManagedCore } from './lib/managed-core.mjs'
import { claimSupervisorStart } from './lib/supervisor-bootstrap.mjs'
import resilientLog from './lib/resilient-log-stream.cjs'

const dataDir = process.env.CRABOT_SUPERVISOR_DATA_DIR
const entry = process.env.CRABOT_SUPERVISOR_MM_ENTRY
if (!dataDir || !entry) throw new Error('supervisor: missing instance launch context')
const root = resolve(dirname(entry), '../..')
const mmPort = 19000 + Number(process.env.CRABOT_PORT_OFFSET || 0)
const claimed = await claimSupervisorStart({ root, dataDir, mmPort })
const logs = resolve(dataDir, 'logs')
mkdirSync(logs, { recursive: true })
const options = { path: logs, size: '10M', maxFiles: 5 }
const onDegrade = name => err => {
  try { process.stderr.write(`[supervisor] ${name} log degraded (${err?.code || 'ERR'}): ${err?.message || err}\n`) } catch {}
}
const stdout = resilientLog.createResilientLogWriter(() => createStream('mm.stdout.log', options), { onDegrade: onDegrade('mm.stdout.log') })
const stderr = resilientLog.createResilientLogWriter(() => createStream('mm.stderr.log', options), { onDegrade: onDegrade('mm.stderr.log') })
const { mm } = await runManagedCore({
  root, dataDir, mmPort, adoptGeneration: claimed.generation,
  env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
  log: message => stdout.write(message),
  cleanup: code => { stdout.end(); stderr.end(); process.exit(code) },
})
mm.stdout?.on('data', chunk => stdout.write(chunk))
mm.stderr?.on('data', chunk => stderr.write(chunk))
mm.stdout?.on('error', () => {})
mm.stderr?.on('error', () => {})
