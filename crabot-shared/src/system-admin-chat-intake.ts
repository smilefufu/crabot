export interface SystemAdminChatTurn { runtime_id: string; episode_id: string }

export interface SystemAdminChatIntakeParams {
  manager_key: 'admin-web::admin-chat'
  request_id: string
  payload_sha256: string
  append_to?: SystemAdminChatTurn
}

export type SystemAdminChatIntakeResult =
  | { state: 'unconfirmed'; active_turn?: SystemAdminChatTurn }
  | { state: 'conflict' | 'received' | 'execution_protection_blocked' | 'delivered' }

function fields(value: unknown, required: readonly string[], optional?: string): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    required.every(key => Object.prototype.hasOwnProperty.call(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || key === optional)
}

/** Only original plain text takes the system chat handoff. Media and legacy calls keep their existing path. */
export function isSystemAdminChatText(value: unknown): boolean {
  return fields(value, ['type','text']) && value.type === 'text' && typeof value.text === 'string'
}

export function isSystemAdminChatTurn(value: unknown): value is SystemAdminChatTurn {
  return fields(value, ['runtime_id', 'episode_id']) && [value.runtime_id, value.episode_id].every(id =>
    typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[^A-Za-z0-9._:-]/.test(id))
}

export function isSystemAdminChatIntakeParams(value: unknown): value is SystemAdminChatIntakeParams {
  return fields(value, ['manager_key', 'request_id', 'payload_sha256'], 'append_to') &&
    value.manager_key === 'admin-web::admin-chat' &&
    typeof value.request_id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.request_id) &&
    typeof value.payload_sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.payload_sha256) &&
    (!('append_to' in value) || isSystemAdminChatTurn(value.append_to))
}

export function isSystemAdminChatIntakeResult(value: unknown): value is SystemAdminChatIntakeResult {
  if (!fields(value, ['state'], 'active_turn')) return false
  if (value.state === 'unconfirmed') return !('active_turn' in value) || isSystemAdminChatTurn(value.active_turn)
  return !('active_turn' in value) && (value.state === 'conflict' || value.state === 'received' ||
    value.state === 'execution_protection_blocked' || value.state === 'delivered')
}
