import { randomUUID } from 'node:crypto'
import { sha256CanonicalJson } from 'crabot-shared'
import type { PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import { describe, expect, it, vi } from 'vitest'
import { PersonalExternalWorkerSources } from '../../src/workers/personal-external-source.js'

const original: PersonalExternalWorkerRequest = { operation: 'open', worker_id: 'fixture', impl: 'codex',
  incarnation_id: randomUUID(), source: { kind: 'spawn' }, initial: { kind: 'delivery', delivery_id: randomUUID(), text: 'a'.repeat(201) + ' original' } }
const challenge = (action: 'check' | 'claim', request: unknown = original) =>
  ({ action, request_sha256: sha256CanonicalJson(request), challenge_id: randomUUID() })

describe('personal external Worker source in the original Agent', () => {
  it('requires the complete active operation, rechecks the current grant, and claims it once', async () => {
    const sources = new PersonalExternalWorkerSources()
    const verify = vi.fn(async (_challengeId: string) => {})
    await expect(sources.verify(challenge('check'))).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await sources.during(original, Date.now()+5000, verify, async () => {
      for (const other of [{ ...original, worker_id: 'other' }, { ...original, initial: { ...original.initial, text: 'a'.repeat(201)+' other' } },
        { ...original, initial: { ...original.initial, delivery_id: randomUUID() } }, { ...original, source: { kind: 'resume', parent_incarnation_id: randomUUID() } }]) {
        await expect(sources.verify(challenge('check',other))).rejects.toMatchObject({ code: 'FORBIDDEN' })
      }
      for (const action of ['check','check','claim'] as const) {
        const check = challenge(action)
        await expect(sources.verify(check)).resolves.toEqual({ verified:true,challenge_id:check.challenge_id })
        expect(verify.mock.lastCall?.[0]).toBe(check.challenge_id)
      }
      await expect(sources.verify(challenge('claim'))).rejects.toMatchObject({ code:'FORBIDDEN' })
      await expect(sources.verify(challenge('check'))).rejects.toMatchObject({ code:'FORBIDDEN' })
    })
    expect(verify).toHaveBeenCalledTimes(3)
    await expect(sources.verify(challenge('check'))).rejects.toMatchObject({ code:'FORBIDDEN' })
  })

  it('reserves the original claim before awaiting the independent permission check', async () => {
    const sources = new PersonalExternalWorkerSources()
    const permission = Promise.withResolvers<void>()
    let allowed = true
    const verify = vi.fn(async () => { await permission.promise; if (!allowed) throw new Error('revoked') })
    await expect(sources.during(original, Date.now()+5000,verify,async () => {
      const first = sources.verify(challenge('claim'))
      await expect(sources.verify(challenge('claim'))).rejects.toMatchObject({ code:'FORBIDDEN' })
      allowed=false
      permission.resolve()
      await expect(first).rejects.toMatchObject({ code:'FORBIDDEN' })
      await expect(sources.verify(challenge('claim'))).rejects.toMatchObject({ code:'FORBIDDEN' })
    })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(verify).toHaveBeenCalledOnce()
  })

  it('rejects late replies after expiration, operation completion or stopping the original Agent', async () => {
    for (const reason of ['expired','ended','stopped'] as const) {
      const sources = new PersonalExternalWorkerSources()
      const permission = Promise.withResolvers<void>(), done = Promise.withResolvers<void>()
      const now=Date.now(), deadline=now+5000
      const clock=vi.spyOn(Date,'now').mockReturnValue(now)
      try {
        const operation=expect(sources.during(original,deadline,async () => permission.promise,() => done.promise))
          .rejects.toMatchObject({ code:'OUTCOME_UNKNOWN' })
        const late=sources.verify(challenge('claim'))
        if (reason==='expired') clock.mockReturnValue(deadline)
        if (reason==='ended') { done.resolve(); await operation }
        if (reason==='stopped') sources.close()
        permission.resolve()
        await expect(late).rejects.toMatchObject({code:'FORBIDDEN'})
        done.resolve(); await operation
      } finally { clock.mockRestore() }
    }
  })
})
