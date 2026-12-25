export const MAX_PROVIDER_CONCURRENCY = 64
export const DEFAULT_PROVIDER_CONCURRENCY = 3
export const PROVIDER_CONCURRENCY_PRESETS: ReadonlyArray<number> = [1, 2, 3, 5, 10]

export function parseMaxConcurrencyInput(
  raw: string,
): { valid: true; value?: number } | { valid: false } {
  const trimmed = raw.trim()
  if (!trimmed) return { valid: true, value: undefined }
  if (!/^\d+$/.test(trimmed)) return { valid: false }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_PROVIDER_CONCURRENCY) {
    return { valid: false }
  }
  return { valid: true, value: parsed }
}
