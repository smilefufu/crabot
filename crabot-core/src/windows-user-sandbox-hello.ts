import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { isUserSandboxChallengeId } from 'crabot-shared/dist/user-sandbox-setting.js'

type Action = 'availability' | 'verify'
export interface WindowsSettingOwnerHost {
  spawn(action: Action): ChildProcessByStdio<Writable, Readable, null>
  bind(pid: number, logon: string): void
}
const refused = () => new Error('本机 Windows 本人确认未完成。')

/** The slot and the original child belong to this Core, including while cancellation is still closing its pipes. */
export class WindowsSettingOwnerProcess {
  private cancel?: () => void
  private closed = false
  constructor(private readonly host: WindowsSettingOwnerHost) {}

  async run(action: Action, challenge: string, logon: string, signal: AbortSignal, expires: number): Promise<void> {
    const remaining = expires - Date.now()
    if (this.closed || this.cancel || signal.aborted || !(remaining > 0 && remaining <= 60_000)
      || !isUserSandboxChallengeId(challenge) || !logon || action !== 'availability' && action !== 'verify') throw refused()
    const child = this.host.spawn(action)
    const expected = Buffer.from(challenge + (action === 'verify' ? ' verified\n' : ' available\n'), 'ascii')
    let count = 0, bound = false, failed = false, killed = false, exitedSuccessfully = false
    let rejectAvailability: ((error: Error) => void) | undefined
    const cancel = () => {
      failed = true
      child.stdin.destroy()
      if (child.pid && child.exitCode === null && child.signalCode === null && !killed) {
        killed = true
        try { child.kill() } catch { /* The original process keeps its lease until exit. */ }
      }
      // A failed startup probe cannot verify anyone. Management can show this while the original slot drains.
      rejectAvailability?.(refused())
    }
    this.cancel = cancel
    const timer = setTimeout(cancel, remaining)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await new Promise<void>((resolve, reject) => {
        if (action === 'availability') rejectAvailability = reject
        child.once('spawn', () => {
          if (failed || signal.aborted || Date.now() >= expires || !child.pid) return cancel()
          try {
            this.host.bind(child.pid, logon)
            bound = true
            // EOF cancels the native request. Keep the original pipe open until the child exits.
            child.stdin.write(challenge + '\n', 'ascii')
          } catch { cancel() }
        })
        child.stdin.on('error', cancel)
        child.once('error', cancel)
        child.stdout.on('error', cancel)
        child.stdout.on('data', (bytes: Buffer) => {
          if (!bound || count + bytes.length > expected.length || !expected.subarray(count, count + bytes.length).equals(bytes)) return cancel()
          count += bytes.length
        })
        child.once('exit', (code, reason) => { exitedSuccessfully = code === 0 && reason === null })
        child.once('close', (code, reason) => {
          this.cancel = undefined
          if (!failed && bound && !signal.aborted && Date.now() < expires && code === 0 && reason === null
            && exitedSuccessfully && count === expected.length) resolve()
          else reject(refused())
        })
      })
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
    }
  }

  close(): void { this.closed = true; this.cancel?.() }
}
