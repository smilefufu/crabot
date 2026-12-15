import type { WorkerProcessIdentity } from 'crabot-shared'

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

export interface MacUserVmOriginalFile {
  device: string
  inode: string
  persistent: { volume_uuid: string; link_id: string; birth_seconds: string; birth_nanoseconds: number } | null
}
export interface MacUserVmOwnerBinding {
  installation_id: string
  instance_id: string
  owner_uid: number
  machine_binding_sha256: string
  install_scope: 'user' | 'desktop'
  install_root: string
  data_dir: string
  install_identity: MacUserVmOriginalFile
  data_identity: MacUserVmOriginalFile
  facility_identity: MacUserVmOriginalFile
  writer_identity: MacUserVmOriginalFile
}
export interface MacUserVmInitialization {
  version: 1
  binding: MacUserVmOwnerBinding
  host_boot_id: string
  release_id: string
  registration_source: MacUserVmOriginalFile | null
  first_disk?: (MacUserVmOriginalFile & { bytes: number }) | null
}
export interface MacUserVmOriginalIntent {
  vm_id: string
  host_boot_id: string
  core_generation: string
  core: WorkerProcessIdentity
  selected_core_id: string
  native_executable: string
  native_sha256: string
  kernel_sha256: string
  initrd_sha256: string
  cpu_count: number
  memory_bytes: number
  disk: MacUserVmOriginalFile & { bytes: number }
  terminal: MacUserVmOriginalFile
  native: WorkerProcessIdentity | null
}
export interface MacUserVmOwnerRecord {
  version: 1
  binding: MacUserVmOwnerBinding
  original: MacUserVmOriginalIntent | null
  physical_outcome: 'held' | 'stopped' | 'not_started' | 'host_rebooted' | null
  previous_terminal?: { host_boot_id: string; terminal: MacUserVmOriginalFile; sha256: string }
}
