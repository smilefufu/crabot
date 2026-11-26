import { runExecutionWorkload } from './execution-workload.js'

/** Fixed image entry. The outer execution facility remains responsible for isolation and resources. */
async function main(): Promise<void> {
  if (process.platform !== 'linux' || !process.getuid?.() || process.argv.length !== 2 || process.env.CRABOT_SANDBOX !== '1') {
    throw new Error('WORKLOAD_START_FAILED')
  }
  process.exitCode = await runExecutionWorkload(process.stdin)
}

if (require.main === module) void main().catch(() => {
  process.stdin.destroy()
  process.stderr.write('WORKLOAD_START_FAILED\n')
  process.exitCode = 125
})
