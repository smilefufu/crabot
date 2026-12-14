import type { PersonalExternalWorkerRequest, PersonalExternalWorkerResult } from 'crabot-shared/dist/personal-external-worker.js'

/** The implementation owns the fixed facility. The owner object identifies only the original Agent in this Core. */
export interface UserExternalWorkerControl {
  call(owner: object, request: PersonalExternalWorkerRequest, current: () => void, workAllowed: () => void,
    sessionId: string): Promise<PersonalExternalWorkerResult>
  revokeOwner(owner: object): void
  drain(): Promise<void>
}
