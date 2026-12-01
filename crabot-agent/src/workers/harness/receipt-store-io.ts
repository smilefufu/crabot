import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import { dirname, join } from 'path'

interface ReceiptFile<T> {
  version: 1
  receipts: T[]
}

export function normalizeReceiptPreview(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 200)
}

export function receiptFilePath(workersDir: string, workerId: string, filename: string): string {
  if (!workerId || workerId.includes('/') || workerId.includes('\\')) {
    throw new Error(`invalid worker_id for receipt path: ${workerId}`)
  }
  return join(workersDir, workerId, filename)
}

export async function readFileVersion(path: string): Promise<string | null> {
  try {
    const stat = await fs.stat(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Version-validated per-worker cache; callers must invoke under their per-worker mutex. */
export class WorkerFileCache<T> {
  private readonly entries = new Map<string, { version: string | null; value: T }>()

  constructor(private readonly maxBytes = Infinity) {}

  invalidate(workerId: string): void {
    this.entries.delete(workerId)
  }

  async read(
    workerId: string,
    filePath: string,
    emptyValue: () => T,
    loadFromDisk: () => Promise<{ value: T; bytes?: number }>,
  ): Promise<T> {
    const version = await readFileVersion(filePath)
    const cached = this.entries.get(workerId)
    if (cached && cached.version === version) return structuredClone(cached.value)
    this.entries.delete(workerId)
    if (version === null) {
      const empty = emptyValue()
      this.entries.set(workerId, { version: null, value: structuredClone(empty) })
      return empty
    }
    const { value, bytes = 0 } = await loadFromDisk()
    const after = await readFileVersion(filePath)
    if (after === version && bytes <= this.maxBytes) {
      this.entries.set(workerId, { version, value: structuredClone(value) })
    }
    return value
  }
}

export async function readReceiptFile<T>(path: string): Promise<T[]> {
  let raw: string
  try {
    raw = await fs.readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }

  try {
    const parsed = JSON.parse(raw) as Partial<ReceiptFile<T>>
    if (parsed.version !== 1 || !Array.isArray(parsed.receipts)) throw new Error('invalid receipt file shape')
    return parsed.receipts
  } catch (error) {
    throw new Error(`invalid receipt file ${path}: ${(error as Error).message}`)
  }
}

export async function writeReceiptFile<T>(path: string, receipts: T[]): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  const tmpPath = join(dirname(path), `.${randomUUID()}.tmp.json`)
  try {
    await fs.writeFile(tmpPath, JSON.stringify({ version: 1, receipts }, null, 2), 'utf8')
    await fs.rename(tmpPath, path)
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined)
    throw error
  }
}
