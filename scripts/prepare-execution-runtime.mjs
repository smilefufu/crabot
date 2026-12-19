// Build-time only; no platform initialization or service installation.
import { fileURLToPath } from 'node:url'
import { prepareExecutionRuntime, readExecutionRuntime } from './lib/execution-runtime.mjs'

const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const controller = new AbortController()
process.once('SIGINT', () => controller.abort())
process.once('SIGTERM', () => controller.abort())
try {
  if (process.argv.slice(2).length > 1 || process.argv.length === 3 && process.argv[2] !== '--check') throw new Error('只接受 --check。')
  if (process.argv[2] === '--check') await readExecutionRuntime(root, { required: true })
  else await prepareExecutionRuntime(root, { signal: controller.signal })
} catch (error) {
  console.error('[crabot] 固定执行后端载荷准备失败：' + error.message)
  process.exitCode = 1
}
