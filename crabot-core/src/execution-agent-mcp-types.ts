/** Canonical fields: protocol-execution-control §6.3. Trusted Core callbacks, never Agent exit proofs. */
export interface ExecutionAgentMcpDomain {
  revokeInput(): void
  assertCurrent(): Promise<void>
  stop(): Promise<void>
  observeStopped(): Promise<boolean>
}
export interface ExecutionAgentMcpHandle {
  handle_id: string
  assertCurrent(): Promise<void>
  close(): Promise<void>
}
