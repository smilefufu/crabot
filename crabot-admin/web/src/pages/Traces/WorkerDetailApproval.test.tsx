import { beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { WorkerDetail } from './WorkerDetail'
import { agentObservabilityService as tasks, type LedgerWorker } from '../../services/agent-observability'
import { managedCodexApprovalService as approvals } from '../../services/managed-codex-approval'

vi.mock('../../services/agent-observability')
vi.mock('../../components/Layout/MainLayout', () => ({ MainLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('../../services/managed-codex-approval', async original => {
  const actual = await original<typeof import('../../services/managed-codex-approval')>()
  return { ...actual, managedCodexApprovalService: { protection: vi.fn(), observe: vi.fn(), answer: vi.fn() } }
})
const workerId = 'w-22222222-2222-4222-8222-222222222222'
const incarnationId = '11111111-1111-4111-8111-111111111111'
const decisionId = '33333333-3333-4333-8333-333333333333'
const worker: LedgerWorker = {
  worker_id: workerId, manager_key: 'admin::original',
  task: { id: workerId, title: '核对原报告', status: 'running', created_at: '2026-12-10T00:00:00Z' },
  origin: { trigger_type: 'message', spawned_by_episode: 'original-episode' },
  report_to: { channel_id: 'admin', session_id: 'original' },
  incarnations: [
    { seq: 1, impl: 'builtin', state: 'exited', workspace: '/original', started_at: '2026-12-10T00:00:00Z' },
    { seq: 2, impl: 'codex', state: 'running', incarnation_id: incarnationId, workspace: '/original', started_at: '2026-12-10T00:01:00Z' },
    { seq: 3, impl: 'codex', state: 'exited', forked_from: 2, workspace: '/original', started_at: '2026-12-10T00:02:00Z' },
  ],
  updated_at: '2026-12-10T00:03:00Z',
}
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(tasks.getWorkerDetail).mockResolvedValue({ worker })
  vi.mocked(tasks.listManagers).mockResolvedValue({ items: [], pagination: { page: 1, page_size: 100, total_items: 0, total_pages: 0 } })
  vi.mocked(tasks.getWorkerTrace).mockResolvedValue({ events: [] })
  vi.mocked(tasks.getWorkerTerminal).mockResolvedValue({ kind: 'headless_text', text: '原任务画面' })
  vi.mocked(tasks.listWorkerSubagents).mockResolvedValue({ subagents: [] })
  vi.mocked(approvals.protection).mockResolvedValue({ deployment_mode: 'system', state: 'ready', reason_codes: [], core_version: 'qa', observed_at: '2026-12-10T00:00:00Z' } as never)
  vi.mocked(approvals.observe).mockResolvedValue({ worker_id: workerId, incarnation_id: incarnationId,
    decision_id: decisionId, command: 'printf 报告', expires_at: Date.now() + 60_000 })
  vi.mocked(approvals.answer).mockResolvedValue(undefined)
})
const detail = () => render(<MemoryRouter initialEntries={['/traces/workers/' + workerId]}>
  <Routes><Route path="/traces/workers/:workerId" element={<WorkerDetail />} /></Routes>
</MemoryRouter>)

it('keeps the human choice bound to the current mainline while viewing historical and side records', async () => {
  detail()
  await screen.findByRole('button', { name: '仅批准此次' })
  fireEvent.click(screen.getByRole('button', { name: /#1.*已结束/ }))
  fireEvent.click(screen.getByRole('button', { name: /#3.*临时侧问/ }))
  fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
  expect(await screen.findByText('本次拒绝已被接纳。')).toBeInTheDocument()
  expect(approvals.observe).toHaveBeenCalledWith(workerId, incarnationId, expect.any(AbortSignal))
  expect(approvals.observe).toHaveBeenCalledTimes(1)
  expect(approvals.answer).toHaveBeenCalledWith(decisionId, 'decline', expect.any(AbortSignal))
})

it('removes the choice when the task detail can no longer be verified', async () => {
  detail()
  await screen.findByRole('button', { name: '仅批准此次' })
  vi.mocked(tasks.getWorkerDetail).mockRejectedValueOnce(new Error('Task no longer available'))
  fireEvent(document, new Event('visibilitychange'))
  await waitFor(() => expect(screen.queryByRole('button', { name: '仅批准此次' })).not.toBeInTheDocument())
  expect(screen.getByText(/任务状态数据已过期/)).toBeInTheDocument()
  expect(approvals.answer).not.toHaveBeenCalled()
})
