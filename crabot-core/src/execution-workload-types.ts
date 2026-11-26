/** Canonical fields: protocol-execution-control §6.1; transported only inside an owned work domain. */
export interface ExecutionWorkloadRequest {
  version: 1
  argv: string[]
  cwd: string
  env: Record<string, string>
}
