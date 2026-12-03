/** Canonical fields: protocol-execution-control §6.1; transported only inside an owned work domain. */
export type ExecutionWorkloadRequest = {
  argv: string[]
  cwd: string
  env: Record<string, string>
} & (
  | { version: 1 }
  | { version: 2; stdin_bytes: number }
)
