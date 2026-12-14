/** Canonical internal carrier fields: protocol-macos-user-vm. Not execution readiness. */
export interface MacUserSandboxVmSubject {
  pid: number
  parent_pid: number
  parent_started: string
  owner_uid: number
}
export interface MacUserSandboxVmDisk {
  device: string
  inode: string
  bytes: number
}
export interface MacUserSandboxVmTerminalFile {
  device: string
  inode: string
}
export interface MacUserSandboxVmConfiguration {
  version: 1
  command: 'configure'
  vm_id: string
  parent_started: string
  cpu_count: number
  memory_bytes: number
  kernel_sha256: string
  initrd_sha256: string
  disk: MacUserSandboxVmDisk
  terminal: MacUserSandboxVmTerminalFile
}
export interface MacUserSandboxVmCommand {
  version: 1
  command: 'connect' | 'stop'
  vm_id: string
}
export type MacUserSandboxVmInput = MacUserSandboxVmConfiguration | MacUserSandboxVmCommand
export type MacUserSandboxVmFailure = 'INVALID_CONFIGURATION' | 'VIRTUALIZATION_UNAVAILABLE' | 'VM_START_FAILED' | 'VM_STOP_UNKNOWN' | 'VSOCK_UNAVAILABLE' | 'CONTROL_LOST'
export type MacUserSandboxVmEvent =
  | { version: 1; event: 'ready'; available: boolean; subject: MacUserSandboxVmSubject }
  | { version: 1; event: 'running'; vm_id: string; cpu_count: number; memory_bytes: number }
  | { version: 1; event: 'connected'; vm_id: string }
  | { version: 1; event: 'stopped'; vm_id: string }
  | { version: 1; event: 'failed'; vm_id: string | null; code: MacUserSandboxVmFailure }
export interface MacUserSandboxVmTerminalRecord {
  version: 1
  event: 'stopped' | 'not_started'
  vm_id: string | null
  subject: MacUserSandboxVmSubject
  started: string
  host_boot_id: string
}
export interface MacUserSandboxVmTerminalBinding {
  vm_id: string
  subject: MacUserSandboxVmSubject
  started: string
  host_boot_id: string
  terminal: MacUserSandboxVmTerminalFile
}
