/** Canonical fields: protocol-execution-control §6.1; transported only inside an owned work domain. */
export type ExecutionWorkloadRequest = {
  argv: string[]
  cwd: string
  env: Record<string, string>
} & (
  | { version: 1 }
  | { version: 2; stdin_bytes: number }
)

export const EXECUTION_WORKLOAD_MAX_BODY_BYTES = 32764
const maxFiniteStdinBytes = 65536
const failure = (): Error => new Error('WORKLOAD_START_FAILED')

export function parseExecutionWorkloadRequest(value: unknown): ExecutionWorkloadRequest {
  try {
    if (!record(value)) throw failure()
    const keys = Object.keys(value).sort().join(',')
    let stdinBytes: number | undefined
    if (value.version === 2) {
      if (keys !== 'argv,cwd,env,stdin_bytes,version' || typeof value.stdin_bytes !== 'number'
        || !Number.isSafeInteger(value.stdin_bytes) || value.stdin_bytes < 0 || value.stdin_bytes > maxFiniteStdinBytes) throw failure()
      stdinBytes = value.stdin_bytes
    } else if (value.version !== 1 || keys !== 'argv,cwd,env,version') throw failure()
    if (!Array.isArray(value.argv) || value.argv.length < 1 || value.argv.length > 256
      || !Array.from(value.argv).every(text) || value.argv[0] === '' || !text(value.cwd) || !value.cwd.startsWith('/')
      || Buffer.byteLength(value.cwd) > 4096 || !record(value.env)) throw failure()
    const entries = Object.entries(value.env)
    if (entries.length > 256) throw failure()
    const env: Record<string, string> = Object.create(null)
    for (const [key, value] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || !text(value)) throw failure()
      env[key] = value
    }
    const program = { argv: [...value.argv], cwd: value.cwd, env }
    const parsed: ExecutionWorkloadRequest = stdinBytes === undefined
      ? { version: 1, ...program }
      : { version: 2, ...program, stdin_bytes: stdinBytes }
    if (Buffer.byteLength(JSON.stringify(parsed)) > EXECUTION_WORKLOAD_MAX_BODY_BYTES) throw failure()
    return parsed
  } catch { throw failure() }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}
function text(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= EXECUTION_WORKLOAD_MAX_BODY_BYTES
    && Buffer.from(value).toString('utf8') === value
}
