import { isExecutionProtectionStatus, RuntimeRpcError } from 'crabot-shared'

interface InitialModuleProtection {
  signal: AbortSignal
  verify(): void
  assertReady(): Promise<void>
  observe(): Promise<unknown>
}

const windowMs = 15_000
const requestSpacingMs = 1_000
const unavailable = () => new RuntimeRpcError('SERVICE_UNAVAILABLE', 'Initial module protection wait ended')

/** Only the first protection check may wait; callers still own every later startup check. */
export async function waitForInitialModuleProtection(input: InitialModuleProtection): Promise<void> {
  const deadline = performance.now() + windowMs
  let closed = false
  let nextRequestAt = 0
  let pause: NodeJS.Timeout | undefined
  let expiration: NodeJS.Timeout | undefined
  let rejectWait!: (error: Error) => void
  const cancelled = new Promise<never>((_, reject) => { rejectWait = reject })
  const stop = () => rejectWait(unavailable())
  const verify = () => {
    if (closed || input.signal.aborted || performance.now() >= deadline) throw unavailable()
    input.verify()
  }
  const query = async <T>(read: () => Promise<T>): Promise<T> => {
    verify()
    const delay = Math.ceil(nextRequestAt - performance.now())
    if (delay > 0) await new Promise<void>(resolve => { pause = setTimeout(resolve, delay) })
    pause = undefined
    verify()
    nextRequestAt = performance.now() + requestSpacingMs
    const result = await read()
    verify()
    return result
  }
  const run = async () => {
    for (;;) {
      try {
        await query(input.assertReady)
        return
      } catch (error) {
        verify()
        let status: unknown
        try { status = await query(input.observe) }
        catch { verify();throw error }
        if (!isExecutionProtectionStatus(status) || status.deployment_mode !== 'system'
          || !(status.state === 'ready' && status.reason_codes.length === 0
            || status.state === 'not_ready' && status.reason_codes.length === 1 && status.reason_codes[0] === 'BACKEND_UNAVAILABLE')) throw error
      }
    }
  }
  try {
    verify()
    input.signal.addEventListener('abort', stop, { once: true })
    expiration = setTimeout(stop, Math.max(0, deadline - performance.now()))
    await Promise.race([run(), cancelled])
  } finally {
    closed = true
    clearTimeout(pause)
    clearTimeout(expiration)
    input.signal.removeEventListener('abort', stop)
  }
}
