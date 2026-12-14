import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError } from 'crabot-shared'
import { isAdminUserSandboxSettingParams, isUserSandboxOwnerConfirmation, type UserSandboxChange, type UserSandboxOwnerConfirmation,
  type UserSandboxSettingAuthority, type VerifiedUserSandboxSetting } from 'crabot-shared/dist/user-sandbox-setting.js'
import { openExecutionSocket } from './execution-control-client.js'
import { controlUuid, matchesSavedSetting } from './execution-control-protocol.js'
import type { ExecutionControlConfirmedSave, ExecutionControlConfirmUserSettingRequest, ExecutionControlHumanCheck,
  ExecutionControlHumanReply, ExecutionControlResponse, ExecutionControlSaveUserSettingRequest } from './execution-control-types.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'
import type { CreateUserSandboxSettingAuthority } from './user-sandbox-setting-channel.js'

const unavailable = () => new RuntimeRpcError('NOT_READY', '无法核实原沙盒设置服务，请检查安装后重试。')
const denied = () => new RuntimeRpcError('FORBIDDEN', '本次沙盒设置请求已失效。')
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '请重新读取本机沙盒设置，核对实际保存结果。')

type Writer = Pick<UserSandboxSettingAuthority, 'confirmDisable' | 'save'>
type OwnerConfirmed = (confirmation: UserSandboxOwnerConfirmation, resume: () => void, close: () => void) => void

/** The original Admin must return the exact receipt to the same connection before Root can commit. */
export function createLinuxUserSandboxWriter(verify: Parameters<CreateUserSandboxSettingAuthority>[0],
  runtime: () => ExecutionResourceOwner, inspect: Parameters<typeof openExecutionSocket>[1]): Writer {
  let pending: Writer['save'] | undefined
  return {
    confirmDisable(change, signal) {
      return new Promise((resolve, reject) => {
        let resumeOriginal: Writer['save'] | undefined
        const outcome = transact(change, signal, verify, runtime, inspect, (issued, resume, close) => {
          resumeOriginal = async (original, receipt, caller) => {
            if (caller !== signal || signal.aborted || !isDeepStrictEqual(original, change) || !isDeepStrictEqual(receipt, issued)) {
              close()
              throw denied()
            }
            resume()
            return outcome
          }
          pending = resumeOriginal
          resolve({ ...issued })
        })
        void outcome.catch(error => {
          if (pending === resumeOriginal) pending = undefined
          reject(error)
        })
      })
    },
    async save(change, confirmation, signal) {
      const resume = pending
      pending = undefined
      if (resume) return resume(change, confirmation, signal)
      if (confirmation || change.desired_policy !== 'enabled') throw denied()
      return transact(change, signal, verify, runtime, inspect)
    },
  }
}

async function transact(change: Readonly<UserSandboxChange>, signal: AbortSignal,
  verify: Parameters<CreateUserSandboxSettingAuthority>[0], runtime: () => ExecutionResourceOwner,
  inspect: Parameters<typeof openExecutionSocket>[1], confirmed?: OwnerConfirmed): Promise<VerifiedUserSandboxSetting> {
  const remaining = change.expires_at - Date.now()
  const action = confirmed ? 'confirm_disable' : 'save'
  if (signal.aborted || remaining <= 0 || remaining > 60_000 || !isAdminUserSandboxSettingParams({ action, change })) throw denied()
  const original = runtime()
  const { socket, generation, current } = await openExecutionSocket('/run/crabot-execution-control', inspect, Math.min(2000, remaining))
    .catch(() => { throw unavailable() })
  const header = { version: 1 as const, id: 1, generation }
  const request: ExecutionControlSaveUserSettingRequest | ExecutionControlConfirmUserSettingRequest = { ...header,
    method: confirmed ? 'confirm_disable_user_sandbox' : 'save_user_sandbox_setting', change }
  return new Promise((resolve, reject) => {
    const checks = new Set<string>()
    let checking = false, sentProof = false
    let phase: 'authenticate' | 'waitForAdmin' | 'save' = confirmed ? 'authenticate' : 'save'
    const active = () => {
      if (socket.destroyed || signal.aborted || Date.now() >= change.expires_at) return false
      try { return current() && isDeepStrictEqual(original, runtime()) } catch { return false }
    }
    const close = () => wire.close()
    const acceptReceipt = (value: object) => {
      if (!confirmed || !('confirmation' in value) || !isUserSandboxOwnerConfirmation(value.confirmation)) return close()
      const confirmation = value.confirmation
      if (confirmation.challenge_id !== change.challenge_id
        || !isDeepStrictEqual(value, { ...header, method: 'confirm_disable_user_sandbox', confirmation })) return close()
      phase = 'waitForAdmin'
      confirmed(confirmation, () => {
        if (phase !== 'waitForAdmin' || !active()) return close()
        phase = 'save'
        const save: ExecutionControlConfirmedSave = { ...header, method: 'save_user_sandbox_setting', change, confirmation }
        void wire.send(save).catch(close)
      }, close)
    }
    const wire = new ExecutionControlWire(socket, 8192, 16392, value => {
      if (!active() || !value || typeof value !== 'object') return close()
      if ('method' in value) {
        if (checking || phase === 'waitForAdmin' || sentProof) return close()
        if (phase === 'authenticate' && checks.size === 2) return acceptReceipt(value)
        if (!('check_id' in value) || !controlUuid(value.check_id) || checks.has(value.check_id)) return close()
        const check: ExecutionControlHumanCheck = { ...header, check_id: value.check_id, method: 'verify_user_sandbox_human',
          params: { challenge_id: change.challenge_id } }
        if (!isDeepStrictEqual(check, value)) return close()
        checks.add(value.check_id)
        checking = true
        void verify(change, signal).then(() => {
          if (!active()) return close()
          const result = { verified: true as const, human_session: change.human_session }
          const reply: ExecutionControlHumanReply = { ...header, check_id: check.check_id, result }
          checking = false
          sentProof = phase === 'save'
          return wire.send(reply)
        }).catch(close)
        return
      }
      const reply = value as ExecutionControlResponse
      if (reply.version !== 1 || reply.id !== 1) return close()
      if (reply.ok === false && Object.keys(reply).sort().join(',') === 'error,id,ok,version'
        && reply.error && Object.keys(reply.error).join(',') === 'code') {
        if (reply.error.code === 'UNAUTHORIZED') reject(denied())
        if (['NOT_READY', 'CAPACITY_WAIT'].includes(reply.error.code)) reject(unavailable())
      }
      if (sentProof && reply.ok === true && Object.keys(reply).sort().join(',') === 'id,ok,result,version'
        && reply.result && 'setting' in reply.result && Object.keys(reply.result).sort().join(',') === 'runtime,setting'
        && isDeepStrictEqual(reply.result.runtime, original) && matchesSavedSetting(reply.result.setting, change)) {
        resolve(reply.result.setting)
      }
      close()
    }, () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', close)
      if (sentProof) reject(unknown())
      else reject(checks.size ? denied() : unavailable())
    })
    const timer = setTimeout(close, Math.max(1, change.expires_at - Date.now()))
    signal.addEventListener('abort', close, { once: true })
    try {
      if (!active()) return close()
      void wire.send(request).catch(close)
    } catch { close() }
  })
}
