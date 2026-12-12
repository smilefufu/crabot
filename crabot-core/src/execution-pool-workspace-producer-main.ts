import { controlUuid } from './execution-control-protocol.js'
import { executionPoolWorkspaceBootDirectory } from './execution-pool-workspace-boot.js'
import { runExecutionPoolWorkspaceProducer } from './execution-installed-pool-workspace-boot.js'

// Private child of the fixed Root/boot process. No user command or path transport.
if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.argv.length !== 4
  || !/^[1-9][0-9]{0,9}$/.test(process.argv[2]) || !controlUuid(process.argv[3])) {
  process.exitCode=1
} else {
  void (async()=>{
    const native=require('../../scripts/lib/process-identity.cjs') as Parameters<typeof runExecutionPoolWorkspaceProducer>[3]
    await runExecutionPoolWorkspaceProducer(executionPoolWorkspaceBootDirectory,Number(process.argv[2]),process.argv[3],native)
  })().catch(()=>{
    console.error('[crabot-execution] workspace_producer_unverified；保留原工作区恢复记录和额度。')
    process.exitCode=1
  })
}
