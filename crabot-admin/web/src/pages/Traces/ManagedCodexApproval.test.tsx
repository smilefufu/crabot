import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { ClientError } from 'crabot-client'
import { ManagedCodexApproval } from './ManagedCodexApproval'
import { managedCodexApprovalService as service } from '../../services/managed-codex-approval'
import { setServerScope } from '../../services/server-state'

vi.mock('../../services/managed-codex-approval', async original => {
  const actual = await original<typeof import('../../services/managed-codex-approval')>()
  return { ...actual, managedCodexApprovalService: { protection: vi.fn(), observe: vi.fn(), answer: vi.fn() } }
})
const worker = 'w-22222222-2222-4222-8222-222222222222'
const incarnation = '11111111-1111-4111-8111-111111111111'
const decision = '33333333-3333-4333-8333-333333333333'
const props = { workerId: worker, incarnationId: incarnation, taskTitle: '整理报告', updatedAt: 'first' }
const ready = { deployment_mode: 'system', state: 'ready', reason_codes: [], core_version: 'qa', observed_at: new Date().toISOString() }
const original = () => ({ worker_id: worker, incarnation_id: incarnation, decision_id: decision,
  command: '<img src=x onerror="unexpected()">', expires_at: Date.now() + 60_000 })
const element = (options = props) => <MemoryRouter><ManagedCodexApproval {...options} /></MemoryRouter>
beforeEach(() => {
  setServerScope('approval-tests')
  vi.mocked(service.protection).mockResolvedValue(ready as never)
  vi.mocked(service.observe).mockResolvedValue(original())
  vi.mocked(service.answer).mockResolvedValue(undefined)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); setServerScope('browser') })

it('shows the original task and plain command without exposing the decision or automatically accepting it', async () => {
  const view = render(element())
  expect(await screen.findByText('需要你确认')).toBeInTheDocument()
  expect(screen.getByText('任务：整理报告')).toBeInTheDocument()
  expect(screen.getByLabelText('将要执行的命令')).toHaveTextContent('<img src=x onerror="unexpected()">')
  expect(view.container.querySelector('img')).toBeNull()
  expect(view.container.innerHTML).not.toContain(decision)
  expect(service.answer).not.toHaveBeenCalled()
  expect(service.observe).toHaveBeenCalledWith(worker, incarnation, expect.any(AbortSignal))
})

it('sends a human choice once despite two clicks in the same render and records actual acceptance', async () => {
  let finish!: () => void
  vi.mocked(service.answer).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  render(element())
  const button = await screen.findByRole('button', { name: '仅批准此次' })
  act(() => { fireEvent.click(button); fireEvent.click(button) })
  expect(service.answer).toHaveBeenCalledTimes(1)
  expect(service.answer).toHaveBeenCalledWith(decision, 'accept', expect.any(AbortSignal))
  expect(screen.queryByRole('button', { name: '仅批准此次' })).not.toBeInTheDocument()
  await act(async () => finish())
  expect(screen.getByText('本次批准已被接纳。请继续查看任务执行结果。')).toBeInTheDocument()
})

it('offers the same one-time path for declining', async () => {
  render(element())
  fireEvent.click(await screen.findByRole('button', { name: '拒绝' }))
  expect(await screen.findByText('本次拒绝已被接纳。')).toBeInTheDocument()
  expect(service.answer).toHaveBeenCalledWith(decision, 'decline', expect.any(AbortSignal))
})

it('expires the displayed approval and requires a fresh read before another choice', async () => {
  vi.useFakeTimers()
  await act(async () => { render(element()) })
  expect(screen.getByRole('button', { name: '仅批准此次' })).toBeInTheDocument()
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(screen.queryByRole('button', { name: '仅批准此次' })).not.toBeInTheDocument()
  expect(screen.getByText('这次确认已过期，请重新检查当前操作。')).toBeInTheDocument()
  expect(service.answer).not.toHaveBeenCalled()
  expect(service.observe).toHaveBeenCalledTimes(1)
})

it('keeps a lost mutation receipt unknown, with no automated retry even when task metadata changes', async () => {
  vi.mocked(service.answer).mockRejectedValueOnce(new ClientError('timeout', 'private network detail'))
  const view = render(element())
  fireEvent.click(await screen.findByRole('button', { name: '仅批准此次' }))
  expect(await screen.findByText(/结果待核实/)).toBeInTheDocument()
  view.rerender(element({ ...props, updatedAt: 'later' }))
  expect(service.answer).toHaveBeenCalledTimes(1)
  expect(service.observe).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button', { name: '仅批准此次' })).not.toBeInTheDocument()
  expect(screen.queryByText('private network detail')).not.toBeInTheDocument()
})

it('does not treat an inconsistent error response as proof that a choice was refused', async () => {
  vi.mocked(service.answer).mockRejectedValueOnce(new ClientError('http', 'private failure', 500, { code: 'NOT_READY' }))
  render(element())
  fireEvent.click(await screen.findByRole('button', { name: '仅批准此次' }))
  expect(await screen.findByText(/结果待核实/)).toBeInTheDocument()
  expect(service.answer).toHaveBeenCalledTimes(1)
})

it('checks a task update arriving during an empty read without adding an idle polling timer', async () => {
  let finish!: (value: null) => void
  vi.mocked(service.observe).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = render(element())
  await act(async () => {})
  view.rerender(element({ ...props, updatedAt: 'new-approval' }))
  await act(async () => finish(null))
  expect(await screen.findByRole('button', { name: '仅批准此次' })).toBeInTheDocument()
  expect(service.observe).toHaveBeenCalledTimes(2)
  expect(service.answer).not.toHaveBeenCalled()
})

it('reads a queued task update after an acknowledged choice without repeating that choice', async () => {
  let finish!: () => void
  vi.mocked(service.answer).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const view = render(element())
  fireEvent.click(await screen.findByRole('button', { name: '仅批准此次' }))
  vi.mocked(service.observe).mockResolvedValueOnce(null)
  view.rerender(element({ ...props, updatedAt: 'next-step' }))
  await act(async () => finish())
  expect(service.observe).toHaveBeenCalledTimes(2)
  expect(service.answer).toHaveBeenCalledTimes(1)
  expect(screen.getByText('本次批准已被接纳。请继续查看任务执行结果。')).toBeInTheDocument()
})

it('allows a read-only recheck of a displayed command without submitting a choice', async () => {
  render(element())
  await screen.findByRole('button', { name: '仅批准此次' })
  vi.mocked(service.observe).mockResolvedValueOnce(null)
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }))
  expect(await screen.findByText('当前没有需要你确认的操作。')).toBeInTheDocument()
  expect(service.observe).toHaveBeenCalledTimes(2)
  expect(service.answer).not.toHaveBeenCalled()
})

it('discards old results on a task/incarnation switch even when the transport ignores cancellation', async () => {
  let finish!: (value: ReturnType<typeof original>) => void
  vi.mocked(service.observe).mockImplementationOnce(() => new Promise(resolve => { finish = resolve as typeof finish }))
  const view = render(element())
  await act(async () => {})
  const oldSignal = vi.mocked(service.observe).mock.calls[0][2]
  vi.mocked(service.observe).mockResolvedValueOnce(null)
  view.rerender(element({ ...props, workerId: 'w-44444444-4444-4444-8444-444444444444', incarnationId: decision, taskTitle: '新的任务' }))
  await act(async () => {})
  await act(async () => finish(original()))
  expect(oldSignal.aborted).toBe(true)
  expect(screen.getByText('任务：新的任务')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '仅批准此次' })).not.toBeInTheDocument()
})

it('does not replace an approval being reviewed or add an idle network polling timer', async () => {
  vi.useFakeTimers()
  const view = render(element())
  await act(async () => {})
  view.rerender(element({ ...props, updatedAt: 'later' }))
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(service.observe).toHaveBeenCalledTimes(1)
  expect(service.answer).not.toHaveBeenCalled()
})

it.each(['user', 'unverified'])('hides system-only confirmation for %s but reports a system protection failure', async mode => {
  vi.mocked(service.protection).mockResolvedValueOnce({ ...ready, deployment_mode: mode } as never)
  const view = render(element())
  await act(async () => {})
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('region', { name: 'Codex 操作确认' })).not.toBeInTheDocument()
  expect(service.observe).not.toHaveBeenCalled()
  vi.mocked(service.protection).mockResolvedValueOnce({ ...ready, state: 'not_ready' } as never)
  await act(async () => setServerScope('replacement-server'))
  expect(await screen.findByRole('alert')).toHaveTextContent('沙盒保护暂未就绪')
  expect(view.container.querySelector('a')?.getAttribute('href')).toBe('/settings#execution-protection')
  expect(service.answer).not.toHaveBeenCalled()
})
