// The fixed guest preparer supplies only a protected, size-bounded snapshot.
// Reuse the Linux schema without acquiring or mutating the owner's journal.
import { readFileSync } from 'node:fs'
import { parseExecutionPlatformInstallRecord } from '../../crabot-core/dist/execution-platform-install.js'

try {
  const text = readFileSync(0, 'utf8')
  const record = parseExecutionPlatformInstallRecord(JSON.parse(text))
  if (record.phase !== 'prepared' || JSON.stringify(record) + '\n' !== text) throw new Error()
  process.stdout.write(record.binding.core_id + ' ' + record.binding.profile_sha256 + '\n')
} catch {
  process.exitCode = 1
}
