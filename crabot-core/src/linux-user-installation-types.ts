/** Execution Control §1.11: private Root preparation records, never ordinary registration frames. */
export interface LinuxUserInstallationAccount {
  uid: number
  gid: number
  user: string
  home: string
}

export interface LinuxUserInstallationSelection {
  data_dir: string
  core_id: string
  source_scope: 'user' | 'desktop'
}

export interface LinuxUserInstallationRecord {
  version: 1
  installation_id: string
  machine_id: string
  account: LinuxUserInstallationAccount
  data_dir: string
  core_id: string
  source_scope: 'user' | 'desktop'
}
