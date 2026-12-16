// Fixed protected GUI code, shared by staging and ASAR checks. Dependencies used
// by these maintenance entries must load without the selected Core package.
export const desktopMaintenanceBootstrap = Object.freeze([
  'scripts/lib/cli-lock.mjs',
  'scripts/lib/cli-path-notification.mjs',
  'scripts/lib/core-release.mjs',
  'scripts/lib/desktop-asar.mjs',
  'scripts/lib/desktop-entry.cjs',
  'scripts/lib/desktop-cli-text.mjs',
  'scripts/lib/desktop-reinstall.mjs',
  'scripts/lib/desktop-reinstall-data.mjs',
  'scripts/lib/data-compatibility.mjs',
  'scripts/lib/module-data-versions.mjs',
  'scripts/lib/admin-data-compat.mjs',
  'scripts/lib/workspace-data-compat.mjs',
  'scripts/lib/desktop-removal-context.mjs',
  'scripts/lib/desktop-removal-delete.mjs',
  'scripts/lib/desktop-removal-system-processes.mjs',
  'scripts/lib/desktop-removal-frame.mjs',
  'scripts/lib/desktop-removal-installer.mjs',
  'scripts/lib/desktop-removal-job.mjs',
  'scripts/lib/desktop-removal-source.mjs',
  'scripts/lib/desktop-installation.cjs',
  'scripts/lib/desktop-legacy-cleanup.mjs',
  'scripts/lib/desktop-maintenance-bootstrap.mjs',
  'scripts/lib/desktop-management.cjs',
  'scripts/lib/mac-app-binding.cjs',
  'scripts/lib/ubuntu-app-binding.cjs',
  'scripts/lib/source-installation.mjs',
  'scripts/lib/development-environment.mjs',
  'scripts/lib/desktop-payload.mjs',
  'scripts/lib/desktop-preparation-files.mjs',
  'scripts/lib/desktop-program-proof.mjs',
  'scripts/lib/desktop-removal-host.mjs',
  'scripts/lib/desktop-removal-host-cleanup.mjs',
  'scripts/lib/desktop-removal-copy-cleanup.mjs',
  'scripts/lib/desktop-removal-pending.mjs',
  'scripts/lib/desktop-removal-proof.mjs',
  'scripts/lib/desktop-removal-programs.mjs',
  'scripts/lib/desktop-removal-record.cjs',
  'scripts/lib/instance-controller.mjs',
  'scripts/lib/runtime-control.cjs',
  'scripts/lib/instance-runtime-record.cjs',
  'scripts/lib/instance-runtime.mjs',
  'scripts/lib/module-process-start.cjs',
  'scripts/lib/known-process-exit.cjs',
  'scripts/lib/owned-process-tree.cjs',
  'scripts/lib/physical-fs.cjs',
  'scripts/lib/pid.mjs',
  'scripts/lib/preflight-state.cjs',
  'scripts/lib/process-identity.cjs',
  'scripts/lib/native-build.cjs',
  'scripts/lib/product-runtime.cjs',
  'scripts/lib/supervisor-shutdown.mjs',
  'scripts/lib/workspace-maintenance.cjs',
])

// First launch prepares personal execution records while selecting the original data.
export function desktopGuiBootstrap(platform = process.platform) {
  if (platform === 'win32') return [...desktopMaintenanceBootstrap, 'scripts/lib/windows-work-registration.cjs',
    'scripts/lib/windows-work-originals.cjs', 'scripts/lib/windows-work-observer.cjs']
  if (platform !== 'darwin') return desktopMaintenanceBootstrap
  return [...desktopMaintenanceBootstrap, 'scripts/lib/macos-vm-installation.mjs', 'scripts/lib/macos-seatbelt-installation.mjs',
    'scripts/lib/cli-location.cjs', 'scripts/lib/macos-vm-release.cjs', 'scripts/lib/macos-managed-release.cjs']
}

// Fixed standalone-Node code resources, outside ASAR on Ubuntu only. The existing
// GUI inventory covers each byte; this is not a new runtime manifest or journal.
export const desktopMaintenanceNodeFiles = Object.freeze([
  ...desktopMaintenanceBootstrap.map(file => 'bootstrap/' + file),
  'bootstrap/crabot-native/build/Release/crabot-native.node',
  'progress.mjs',
  'rules.mjs',
  'entries.mjs',
  'operation.mjs',
  'request.mjs',
  'host.mjs',
  'main.mjs',
  'node_modules/@electron/asar/index.cjs',
  'node_modules/@electron/asar/package.json',
])
