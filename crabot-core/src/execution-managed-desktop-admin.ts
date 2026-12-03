import { randomUUID } from 'node:crypto'
import { decodeManagedDesktopBytes, managedDesktopByteLimit, RuntimeRpcError,
  type ManagedDesktopRequest, type ManagedDesktopResult } from 'crabot-shared'
import type { ExecutionAgentMcpBroker } from './execution-agent-mcp-broker.js'
import type { ExecutionManagedDesktopViewer } from './execution-managed-desktop-channel.js'

interface AdminRuntime {
  readonly original: object
  assertCurrent(): void
}
interface AgentRuntime {
  readonly agent: object
  current(): void
}
interface DesktopApproval {
  readonly admin: object
  readonly session: string
  current(): void
}
interface ActiveViewer {
  readonly id: string
  readonly viewer: ExecutionManagedDesktopViewer
}
type Broker = Pick<ExecutionAgentMcpBroker, 'desktopState' | 'prepareDesktop' | 'stopDesktop' | 'connectDesktopViewer'>
const forbidden = () => new RuntimeRpcError('FORBIDDEN', 'Current Admin desktop session required')

/** Binds the original Admin login to one desktop. The RPC caller proves the native Admin first. */
export class ExecutionManagedDesktopAdmin {
  private approval?: DesktopApproval
  private activeViewer?: ActiveViewer

  constructor(private readonly broker: Broker, private readonly dataDirectory: string) {}

  async call(request: ManagedDesktopRequest, admin: AdminRuntime, agent?: AgentRuntime): Promise<ManagedDesktopResult> {
    admin.assertCurrent()
    if (request.operation === 'status') return { state: this.broker.desktopState }
    if (request.operation === 'prepare') {
      if (!agent) throw new RuntimeRpcError('NOT_READY', 'The original Agent runtime is unavailable')
      const current = () => { admin.assertCurrent(); agent.current() }
      this.broker.prepareDesktop(agent.agent, this.dataDirectory, current)
      this.approval = { admin: admin.original, session: request.session_id, current }
      return { state: this.broker.desktopState }
    }
    if (request.operation === 'stop') {
      this.withdrawApproval()
      await this.broker.stopDesktop()
      admin.assertCurrent()
      return { state: this.broker.desktopState }
    }
    const original = this.approval
    if (!original || original.admin !== admin.original || original.session !== request.session_id) throw forbidden()
    const verify = (): void => {
      if (this.approval !== original) throw forbidden()
      original.current()
    }
    if (request.operation === 'open_view') return this.openViewer(verify)
    if (!('viewer_id' in request)) throw forbidden()
    const active = this.activeViewer
    if (!active || active.id !== request.viewer_id) throw forbidden()
    if (request.operation === 'read_view') {
      verify()
      const output = active.viewer.output
      const data: Buffer | null = output.read(Math.min(managedDesktopByteLimit, output.readableLength))
      return { data_base64: data?.toString('base64') ?? '', eof: output.readableEnded || output.destroyed }
    }
    if (request.operation === 'write_view') {
      verify()
      await active.viewer.send(decodeManagedDesktopBytes(request.data_base64))
      verify()
    } else {
      this.activeViewer = undefined
      await active.viewer.close()
    }
    return { accepted: true }
  }

  retireAdmin(admin: object): void {
    if (this.approval?.admin !== admin) return
    this.withdrawApproval()
    void this.broker.stopDesktop().catch(() => {})
  }

  private async openViewer(verify: () => void): Promise<ManagedDesktopResult> {
    if (this.activeViewer) throw new RuntimeRpcError('CAPACITY_WAIT', 'A desktop viewer is already connected')
    const viewer = await this.broker.connectDesktopViewer(verify)
    try { verify() } catch (error) {
      await viewer.close().catch(() => {})
      throw error
    }
    const active = { id: randomUUID(), viewer }
    this.activeViewer = active
    viewer.output.once('close', () => { if (this.activeViewer === active) this.activeViewer = undefined })
    return { viewer_id: active.id, credential: viewer.credential }
  }

  private withdrawApproval(): void {
    const active = this.activeViewer
    this.approval = undefined
    this.activeViewer = undefined
    void active?.viewer.close().catch(() => {})
  }
}
