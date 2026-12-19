import { parseWorkspaceGitInput, WORKSPACE_GIT_OUTPUT_BYTES } from 'crabot-shared'
import { WorkspaceGitInspector } from './workspace-git-inspector.js'

async function main(): Promise<void> {
  if (process.argv.length !== 2 || process.cwd() !== '/workspace') throw new Error()
  let input = ''
  for await (const bytes of process.stdin) {
    input += bytes.toString('utf8')
    if (input.length > 80) throw new Error()
  }
  const check = await new WorkspaceGitInspector().inspectTask('/workspace', parseWorkspaceGitInput(input))
  const output = JSON.stringify(check) + '\n'
  if (Buffer.byteLength(output) > WORKSPACE_GIT_OUTPUT_BYTES) throw new Error()
  process.stdout.write(output)
}

if (require.main === module) void main().catch(() => { process.exitCode = 1 })
