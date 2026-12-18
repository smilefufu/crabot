import { readExecutionFrames } from 'crabot-shared/dist/execution-frames.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionDomainChannel } from './execution-domain-channel.js'

type Domain = Pick<ExecutionDomainChannel, 'stdin' | 'stdout' | 'stderr' | 'setOutputReadEnabled'>
const timeoutMs = 20_000
const unknown = () => new ExecutionControlError('OUTCOME_UNKNOWN')

/** One bounded request at a time, after the caller has verified its own scope. */
export class ExecutionDomainFrameExchange {
  private readonly frames: AsyncGenerator<Buffer>

  constructor(private readonly domain: Domain) {
    this.frames = readExecutionFrames(domain.stdout)
    domain.setOutputReadEnabled(false)
    domain.stderr.resume()
  }

  async exchange(frame: Buffer): Promise<Buffer> {
    let timer: NodeJS.Timeout | undefined
    this.domain.setOutputReadEnabled(true)
    try {
      const reply = this.frames.next()
      const write = new Promise<void>((resolve, reject) =>
        this.domain.stdin.write(frame, error => error ? reject(error) : resolve()))
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(unknown()), timeoutMs) })
      const [response] = await Promise.race([Promise.all([reply, write]), deadline])
      if (response.done) throw unknown()
      return response.value
    } finally {
      clearTimeout(timer)
      this.domain.setOutputReadEnabled(false)
    }
  }
}
