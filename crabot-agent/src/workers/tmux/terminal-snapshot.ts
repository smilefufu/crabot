import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileDurable } from 'crabot-shared'

export interface FinalTerminalSnapshot {
  text: string
  captured_at: string
}

export function terminalSnapshotPath(dir: string, seq: number): string {
  return join(dir, `terminal-final-${seq}.json`)
}

export function normalizeTerminalText(text: string): string {
  return text.trimEnd()
}

/**
 * The snapshot is one overwrite-only slot. Empty captures intentionally leave
 * the prior nonempty screen intact.
 */
export async function writeFinalTerminalSnapshot(
  dir: string,
  seq: number,
  text: string,
  capturedAt = new Date().toISOString(),
): Promise<FinalTerminalSnapshot | undefined> {
  const normalized = normalizeTerminalText(text)
  if (!normalized) return undefined
  const target = terminalSnapshotPath(dir, seq)
  await writeFileDurable(target, JSON.stringify({ text: normalized, captured_at: capturedAt }) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  })
  return { text: normalized, captured_at: capturedAt }
}

export async function readFinalTerminalSnapshot(dir: string, seq: number): Promise<FinalTerminalSnapshot | undefined> {
  try {
    const value = JSON.parse(await fs.readFile(terminalSnapshotPath(dir, seq), 'utf-8')) as Partial<FinalTerminalSnapshot>
    if (typeof value.text !== 'string' || !normalizeTerminalText(value.text) || typeof value.captured_at !== 'string') return undefined
    return { text: normalizeTerminalText(value.text), captured_at: value.captured_at }
  } catch {
    return undefined
  }
}
