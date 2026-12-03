import { createInterface } from 'node:readline'
import path from 'node:path'
import { BUILTIN_FILE_INPUT_BYTES } from 'crabot-shared'
import { canonicalPath, isWithin } from '../../permissions/tool-authorization'
import { cleanUpInFlightTemporaryFiles, executeLocalHostOperation } from './local-host-operations'
import { LOCAL_HOST_PROTOCOL_VERSION, isLocalHostOperation, type LocalHostRequest, type LocalHostResponse } from './local-host-protocol'

function writeResponse(response: LocalHostResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`)
}

function exitAfterCleaningTemporaryFiles(exitCode: number): void {
  cleanUpInFlightTemporaryFiles()
  process.exit(exitCode)
}

process.once('SIGTERM', () => exitAfterCleaningTemporaryFiles(143))
process.once('SIGINT', () => exitAfterCleaningTemporaryFiles(130))

function displayTaskPath(displayCwd: string, file: string): string {
  return isWithin('/workspace', file) ? path.join(displayCwd, path.relative('/workspace', file)) : file
}

async function main(): Promise<void> {
  const managed = process.argv.length === 3 && process.argv[2] === '--task-workspace'
  const lines: string[] = []
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of reader) {
    lines.push(line)
    if (lines.length > 1) throw new Error('expected exactly one request line')
  }
  if (lines.length !== 1) throw new Error('expected one request line')
  if (managed && Buffer.byteLength(lines[0]) >= BUILTIN_FILE_INPUT_BYTES) throw new Error('managed file request is too large')
  const request = JSON.parse(lines[0]) as Partial<LocalHostRequest>
  if (request.protocol_version !== LOCAL_HOST_PROTOCOL_VERSION || typeof request.call_id !== 'string' || !isLocalHostOperation(request.operation)
    || request.input === null || typeof request.input !== 'object' || request.context === null || typeof request.context !== 'object'
    || typeof request.context.cwd !== 'string' || typeof request.context.timezone !== 'string') {
    throw new Error('invalid helper request')
  }
  const input = request.input as Record<string, unknown>
  let displayPath: ((file: string) => string) | undefined
  if (managed) {
    const displayCwd = request.context.display_cwd
    if (process.cwd() !== '/workspace' || request.context.cwd !== '/workspace' || request.operation === 'skill'
      || typeof displayCwd !== 'string' || !path.isAbsolute(displayCwd) || /[\0\r\n]/.test(displayCwd)) {
      throw new Error('invalid managed file context')
    }
    const key = request.operation === 'glob' || request.operation === 'grep' ? 'path' : 'file_path'
    const target = input[key]
    if (typeof target !== 'string' || !path.isAbsolute(target) || !isWithin('/workspace', target)
      || !isWithin('/workspace', await canonicalPath(target))) throw new Error('managed file target is outside the task workspace')
    displayPath = file => displayTaskPath(displayCwd, file)
  }
  const outcome = await executeLocalHostOperation(request.operation, input, displayPath)
  writeResponse({
    protocol_version: LOCAL_HOST_PROTOCOL_VERSION,
    call_id: request.call_id,
    ok: true,
    result: outcome.result,
    ...(outcome.effect ? { effect: outcome.effect } : {}),
  })
}

void main().catch((error: unknown) => {
  process.stderr.write(`[local-host-helper] ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
