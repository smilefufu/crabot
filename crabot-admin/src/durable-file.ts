import {
  durableRemoveFile,
  durableRemovePath,
  durableRename,
  syncDirectory,
  writeFileDurable,
} from 'crabot-shared'

export { durableRemoveFile, durableRemovePath, durableRename, syncDirectory }

/** Durable atomic replace for coordinator-owned configuration sources. */
export async function durableAtomicWriteFile(filePath: string, content: string | Buffer, mode = 0o600): Promise<void> {
  await writeFileDurable(filePath, content, { mode })
}
