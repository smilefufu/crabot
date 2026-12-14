import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError } from 'crabot-shared'
import { isAdminUserSandboxSettingParams, type UserSandboxChange, type VerifiedUserSandboxSetting } from 'crabot-shared/dist/user-sandbox-setting.js'
import { openExecutionSocket } from './execution-control-client.js'
import { controlUuid, matchesSavedSetting } from './execution-control-protocol.js'
import type { ExecutionControlHumanCheck, ExecutionControlHumanReply, ExecutionControlResponse,
  ExecutionControlSaveUserSettingRequest } from './execution-control-types.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'
import type { CreateUserSandboxSettingAuthority } from './user-sandbox-setting-channel.js'

const unavailable = () => new RuntimeRpcError('NOT_READY', '无法核实原沙盒设置服务，请检查安装后重试。')
const denied = () => new RuntimeRpcError('FORBIDDEN', '本次沙盒设置请求已失效。')
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '请重新读取本机沙盒设置，核对实际保存结果。')

/** Only this single-purpose connection may carry a login check for the original in-flight Admin request. */
export async function enableLinuxUserSandbox(change: Readonly<UserSandboxChange>, signal: AbortSignal,
  verify: Parameters<CreateUserSandboxSettingAuthority>[0], runtime: () => ExecutionResourceOwner,
  inspect: Parameters<typeof openExecutionSocket>[1]): Promise<VerifiedUserSandboxSetting> {
  const remaining = change.expires_at - Date.now()
  if (signal.aborted || remaining <= 0 || remaining > 60_000 || !isAdminUserSandboxSettingParams({ action: 'save', change })) throw denied()
  const original = runtime()
  const { socket, generation, current } = await openExecutionSocket('/run/crabot-execution-control', inspect, Math.min(2000, remaining))
    .catch(() => { throw unavailable() })
  const header = { version: 1 as const, id: 1, generation }
  const request: ExecutionControlSaveUserSettingRequest = { ...header, method: 'save_user_sandbox_setting', change }
  return new Promise((resolve, reject) => {
    let checking = false, sentProof = false
    const active = () => !socket.destroyed && !signal.aborted && Date.now() < change.expires_at
      && current() && isDeepStrictEqual(original, runtime())
    const close = () => wire.close()
    const wire = new ExecutionControlWire(socket, 8192, 16392, value => {
      if (!active() || !value || typeof value !== 'object') return close()
      if ('method' in value) {
        if (checking || !('check_id' in value) || !controlUuid(value.check_id)) return close()
        const check: ExecutionControlHumanCheck = { ...header, check_id: value.check_id, method: 'verify_user_sandbox_human',
          params: { challenge_id: change.challenge_id } }
        if (!isDeepStrictEqual(check, value)) return close()
        checking = true
        void verify(change, signal).then(() => {
          if (!active()) return close()
          const result = { verified: true as const, human_session: change.human_session }
          const reply: ExecutionControlHumanReply = { ...header, check_id: check.check_id, result }
          sentProof = true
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
      else reject(checking ? denied() : unavailable())
    })
    const timer = setTimeout(close, Math.max(1, change.expires_at - Date.now()))
    signal.addEventListener('abort', close, { once: true })
    try {
      if (!active()) return close()
      void wire.send(request).catch(close)
    } catch { close() }
  })
}
