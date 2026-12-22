import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import {
  RpcClient,
  createSuccessResponse,
  createErrorResponse,
  encodeVoiceFrame,
  pcm16Wave,
  sha256CanonicalJson,
  validateSubmitVoiceTurn,
  VOICE_MODEL_VERSIONS,
  voiceSessionId,
  type Friend,
  type SyncVoiceTerminalParams,
  type VoiceCatalog,
  type VoiceContact,
  type VoiceEnrollmentTask,
  type VoiceGuidedEnrollment,
  type VoiceManagementRequest,
  type VoiceManagementResult,
  type VoiceRegistration,
  type VoiceReplyContext,
  type VoiceServerControl,
  type VoiceTurnAuthorizedPayload,
  type VoiceTurnResult,
} from '@crabot/channel-sdk'
import { VoiceChannel } from './voice-channel.js'

interface ConnectionState { epoch: string | null; foreground: boolean }

class VoiceAdminProtocolStub {
  revision = 0
  readonly contacts = new Map<string, VoiceContact>()
  readonly registrations = new Map<string, VoiceRegistration>()
  readonly unconfirmedContacts: Array<{ platform_user_id: string; display_name: string }> = []
  readonly managementResults = new Map<string, VoiceManagementResult>()
  readonly turns = new Map<string, VoiceTurnResult>()
  readonly connections = new Map<string, ConnectionState>()
  pendingEnrollment: VoiceEnrollmentTask | null = null
  guided: VoiceGuidedEnrollment | null = null

  seedContact(platformUserId: string, displayName: string): VoiceRegistration {
    const registration: VoiceRegistration = {
      registration_id: randomUUID(),
      display_name: displayName,
      platform_user_id: platformUserId,
      model_id: VOICE_MODEL_VERSIONS.embedding,
      status: 'active',
      terminal_cleared: false,
    }
    this.contacts.set(platformUserId, { platform_user_id: platformUserId, display_name: displayName })
    this.registrations.set(registration.registration_id, registration)
    this.revision++
    return registration
  }

  revokeSample(registrationId: string): void {
    const reg = this.registrations.get(registrationId)
    if (!reg) throw new Error('Registration not found')
    reg.status = 'revoked'
    reg.terminal_cleared = false
    this.revision++
  }

  catalog(): VoiceCatalog {
    return {
      enrollment_revision: this.revision,
      contacts: [...this.contacts.values()].map(({ platform_user_id, display_name }) => ({ platform_user_id, display_name })),
      registrations: [...this.registrations.values()].map(r => structuredClone(r)),
      pending_enrollment: this.pendingEnrollment ? structuredClone(this.pendingEnrollment) : null,
    }
  }

  registrationsSnapshot(): {
    enrollment_revision: number
    contacts: VoiceContact[]
    registrations: VoiceRegistration[]
    pending_enrollment: VoiceEnrollmentTask | null
    unconfirmed_contacts: Array<{ platform_user_id: string; display_name: string }>
  } {
    return {
      enrollment_revision: this.revision,
      contacts: [...this.contacts.values()].map(c => structuredClone(c)),
      registrations: [...this.registrations.values()].map(r => structuredClone(r)),
      pending_enrollment: this.pendingEnrollment ? structuredClone(this.pendingEnrollment) : null,
      unconfirmed_contacts: structuredClone(this.unconfirmedContacts),
    }
  }

  connectionState(channelId: string): ConnectionState | undefined {
    return this.connections.get(channelId)
  }

  guidedEnrollment(): VoiceGuidedEnrollment | null {
    return this.guided ? structuredClone(this.guided) : null
  }

  sync(params: SyncVoiceTerminalParams): void {
    this.connections.set(params.channel_id, { epoch: params.connection_epoch, foreground: params.foreground })
    if (params.completed_enrollment && this.pendingEnrollment?.registration.registration_id === params.completed_enrollment.registration_id) {
      const reg = this.pendingEnrollment.registration
      reg.status = 'active'
      this.registrations.set(reg.registration_id, reg)
      if (!this.contacts.has(reg.platform_user_id)) {
        this.contacts.set(reg.platform_user_id, { platform_user_id: reg.platform_user_id, display_name: reg.display_name })
      }
      const reqId = this.findPendingRequestId(reg.registration_id)
      this.pendingEnrollment = null
      this.guided = null
      this.revision++
      if (reqId) this.managementResults.set(reqId, { status: 'completed', catalog: this.catalog() })
    }
    if (params.cleared_registration) {
      const reg = this.registrations.get(params.cleared_registration.registration_id)
      if (reg) reg.terminal_cleared = true
    }
  }

  private pendingRequestByReg = new Map<string, string>()

  private findPendingRequestId(registrationId: string): string | undefined {
    return this.pendingRequestByReg.get(registrationId)
  }

  manage(request: VoiceManagementRequest, epoch?: string, guidedAgent = false): VoiceManagementResult {
    const existing = this.managementResults.get(request.request_id)
    if (existing) return structuredClone(existing)
    if (request.command.action === 'enroll_new') {
      this.revision++
      const platformUserId = randomUUID()
      const registration: VoiceRegistration = {
        registration_id: randomUUID(),
        display_name: request.command.display_name,
        platform_user_id: platformUserId,
        model_id: VOICE_MODEL_VERSIONS.embedding,
        status: 'pending',
        terminal_cleared: false,
      }
      this.registrations.set(registration.registration_id, registration)
      this.pendingEnrollment = {
        registration,
        enrollment_revision: this.revision,
        expires_at: new Date(Date.now() + 60000).toISOString(),
      }
      this.pendingRequestByReg.set(registration.registration_id, request.request_id)
      if (guidedAgent && epoch) {
        this.guided = {
          operation_id: request.request_id,
          request_id: 'a'.repeat(64),
          connection_epoch: epoch,
          delivery: 'origin',
          task: structuredClone(this.pendingEnrollment),
        }
      }
      const res: VoiceManagementResult = { status: 'pending', catalog: this.catalog() }
      this.managementResults.set(request.request_id, res)
      return structuredClone(res)
    }
    if (request.command.action === 'cancel_enrollment') {
      const regId = request.command.registration_id
      const origReq = this.findPendingRequestId(regId)
      if (this.pendingEnrollment?.registration.registration_id === regId) {
        this.registrations.delete(regId)
        this.pendingEnrollment = null
        this.guided = null
        this.revision++
      }
      const cat = this.catalog()
      if (origReq) this.managementResults.set(origReq, { status: 'rejected', catalog: cat, message: '本次录入已停止' })
      return { status: 'completed', catalog: cat }
    }
    return { status: 'rejected', catalog: this.catalog(), code: 'UNSUPPORTED' }
  }

  managementResult(requestId: string): VoiceManagementResult {
    return structuredClone(this.managementResults.get(requestId) ?? { status: 'unknown', catalog: this.catalog() })
  }

  submit(params: any, resolveFriend: (platformUserId: string) => Friend | undefined): { payload?: VoiceTurnAuthorizedPayload; result: VoiceTurnResult } {
    validateSubmitVoiceTurn(params)
    const digest = sha256CanonicalJson(params)
    const result: VoiceTurnResult = { status: 'accepted', payload_sha256: digest }
    this.turns.set(params.turn_id, result)
    const payload: VoiceTurnAuthorizedPayload = {
      channel_id: params.channel_id,
      session_id: params.session_id,
      turn_id: params.turn_id,
      connection_epoch: params.connection_epoch,
      enrollment_revision: params.enrollment_revision,
      payload_sha256: digest,
      reply_context: {
        channel_id: params.channel_id,
        session_id: params.session_id,
        turn_id: params.turn_id,
        connection_epoch: params.connection_epoch,
        expires_at: new Date(Date.now() + 60000).toISOString(),
      },
      messages: params.messages.map((message: any) => ({ message, friend: resolveFriend(message.sender.platform_user_id) })),
    }
    return { payload, result }
  }

  status(turnId: string, payloadSha256: string): VoiceTurnResult {
    const entry = this.turns.get(turnId)
    if (!entry || entry.payload_sha256 !== payloadSha256) return { status: 'unknown' }
    return entry
  }
}

class Phone {
  readonly controls: VoiceServerControl[] = []
  readonly frames: Buffer[] = []
  revision = 0
  foreground = false
  autoApply = true
  autoReady = true
  speechEnabled = true
  activity = 'idle'
  constructor(readonly socket: WebSocket) { socket.on('message', (raw, binary) => {
    if (binary) { this.frames.push(Buffer.from(raw as Buffer)); return }
    const control = JSON.parse(raw.toString()); this.controls.push(control)
    const catalog = control.catalog ?? control.result?.catalog
    if (catalog && this.autoApply) {
      this.revision = catalog.enrollment_revision
      for (const r of catalog.registrations) if (r.status === 'revoked' && !r.terminal_cleared) this.send({ type: 'registration_cleared', registration_id: r.registration_id, enrollment_revision: this.revision })
      this.send({ type: 'catalog_applied', enrollment_revision: this.revision })
    }
    if (control.type === 'playback_prepare') { this.send({ type: 'playback_ready', playback_id: control.playback_id, accepted: this.autoReady }); if (this.autoReady) this.send({ type: 'heartbeat', foreground: this.foreground, microphone: 'closed', playback: 'idle', activity: 'answering' }) }
    if (control.type === 'heartbeat') this.send({ type: 'heartbeat', foreground: this.foreground, microphone: 'closed', playback: 'idle' })
  }) }
  send(control: any) { if (control.type === 'heartbeat') { this.foreground = control.foreground; this.speechEnabled = control.speech_enabled ?? this.speechEnabled; this.activity = control.activity ?? this.activity; control = { ...control, enrollment_revision: this.revision, speech_enabled: this.speechEnabled, activity: this.activity } }; this.socket.send(JSON.stringify(control)) }
  async wait<T extends VoiceServerControl['type']>(type: T): Promise<Extract<VoiceServerControl, { type: T }>> {
    let result: VoiceServerControl | undefined
    await vi.waitFor(() => { result = this.controls.find(c => c.type === type); expect(result).toBeDefined() }, { timeout: 4000, interval: 5 })
    this.controls.splice(this.controls.indexOf(result!), 1)
    return result as Extract<VoiceServerControl, { type: T }>
  }
}

describe('Voice Channel with loopback WS, service adapters and durable Admin/core protocol', () => {
  let dir: string, channel: VoiceChannel, admin: http.Server, asr: WebSocketServer, port: number
  let stub: VoiceAdminProtocolStub, registrations: string[], friends: Map<string, Friend>
  let accepted: VoiceTurnAuthorizedPayload[], asrCalls: number, ttsCalls: number, phones: Phone[]
  let asrResponses: string[], setupStatus: 'draft' | 'complete', ttsDelay: number, ttsInvalid: boolean
  let admissionGate: Promise<void> | undefined
  let admissionFailure: boolean, statusGate: Promise<void> | undefined, statusStarted: boolean
  let configGate: Promise<void> | undefined, configStarted: boolean
  let statusFailure: boolean
  const channelId = '语音终端'
  const rpc = new RpcClient(), runtime = 'isolated-voice-runtime', human = 'isolated-human-admin', core = 'isolated-core'
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-channel-')); phones = []; accepted = []; asrCalls = 0; ttsCalls = 0
    setupStatus = 'complete'; ttsDelay = 0; ttsInvalid = false
    admissionGate = undefined
    admissionFailure = false; statusGate = undefined; statusStarted = false
    configGate = undefined; configStarted = false
    statusFailure = false
    asrResponses = ['开灯', '别开灯', '好的']
    stub = new VoiceAdminProtocolStub(); friends = new Map(); registrations = []
    for (const name of ['A', 'B']) {
      const puid = randomUUID()
      const r = stub.seedContact(puid, name)
      registrations.push(r.registration_id)
      friends.set(puid, { id: name, display_name: name, permission: name === 'A' ? 'master' : 'normal', channel_identities: [{ channel_id: channelId, platform_user_id: puid, platform_display_name: name }], created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    }
    admin = http.createServer(async (req, res) => {
      let body = ''; for await (const data of req) body += data
      if (req.url === '/v1/audio/speech') {
        ttsCalls++; const request = JSON.parse(body)
        expect(request).toMatchObject({ lang_code: 'z', stream: false, response_format: 'wav' })
        const pcm = Buffer.alloc(960); for (let i = 0; i < 480; i++) pcm.writeInt16LE(i % 32 * 400, i * 2)
        if (ttsDelay) await new Promise(resolve => setTimeout(resolve, ttsDelay))
        res.end(ttsInvalid ? Buffer.from('RIFF') : pcm16Wave(pcm, 24000)); return
      }
      const request = JSON.parse(body), bearer = req.headers.authorization
      try {
        if (bearer !== `Bearer ${request.method === 'verify_voice_agent' ? core : request.method === 'verify_voice_admin' ? human : runtime}`) throw new Error('invalid runtime/human bearer')
        let result: unknown
        switch (request.method) {
          case 'get_voice_config':
            configStarted = true
            if (configGate) { const gate = configGate; configGate = undefined; await gate }
            result = { owner_activation_required: false, owner_activation: null, setup_status: setupStatus, terminal_entry: { url: `ws://localhost:3000/ws/voice/${encodeURIComponent(channelId)}` }, config: { asr: { provider_id: 'local', model_id: 'sensevoice' }, tts: { provider_id: 'local', model_id: 'kokoro' }, wake_word: '你好螃蟹' }, ...stub.registrationsSnapshot(), contacts: stub.registrationsSnapshot().contacts.map(c => ({ ...c, ...(friends.get(c.platform_user_id) ? { friend_id: friends.get(c.platform_user_id)!.id } : {}) })),
            asr_connection: { provider_id: 'local', format: 'sherpa-offline-ws', endpoint: `ws://localhost:${(admin.address() as AddressInfo).port}/asr`, model_id: 'sensevoice', api_key: 'provider-secret' },
            tts_connection: { provider_id: 'local', format: 'mlx-audio-http', endpoint: `http://localhost:${(admin.address() as AddressInfo).port}`, model_id: 'kokoro', voice: 'zf_xiaobei', api_key: 'provider-secret' } }; break
          case 'verify_voice_agent':
          case 'verify_voice_admin': result = { verified: true }; break
          case 'sync_voice_terminal': stub.sync(request.params); result = { synced: true, catalog: stub.catalog(), guided_enrollment: stub.guidedEnrollment(), owner_activation: null, setup_status: setupStatus }; break
          case 'manage_voice_contacts': result = stub.manage(request.params.request, request.params.connection_epoch); break
          case 'get_voice_management_result': result = stub.managementResult(request.params.request_id); break
          case 'get_voice_turn_status':
            statusStarted = true
            if (statusGate) { const gate = statusGate; statusGate = undefined; await gate }
            if (statusFailure) throw new Error('test: status transport failed')
            result = stub.status(request.params.turn_id, request.params.payload_sha256); break
          case 'submit_voice_turn': {
            const submission = stub.submit(request.params, id => friends.get(id))
            if (submission.payload) { result = submission.result; accepted.push(submission.payload) }
            else result = submission.result
            if (admissionGate) { const gate = admissionGate; admissionGate = undefined; await gate }
            if (admissionFailure) throw new Error('test: admission acknowledgement lost')
            break
          }
          default: throw new Error('unexpected test RPC')
        }
        res.end(JSON.stringify(createSuccessResponse(request.id, result)))
      } catch { res.end(JSON.stringify(createErrorResponse(request.id, 'FORBIDDEN', 'isolated request rejected'))) }
    })
    asr = new WebSocketServer({ server: admin, path: '/asr' })
    asr.on('connection', socket => {
      let length: number | undefined, received = 0
      socket.on('message', (data, binary) => {
        if (!binary) { socket.close(); return }
        const bytes = Buffer.from(data as Buffer)
        if (length === undefined) { expect(bytes.readInt32LE(0)).toBe(16000); length = bytes.readInt32LE(4) }
        else { received += bytes.length; if (received === length) { socket.send(asrResponses[asrCalls++ % asrResponses.length]) } }
      })
    })
    await new Promise<void>(resolve => admin.listen(0, resolve))
    const reserve = net.createServer(); await new Promise<void>(resolve => reserve.listen(0, resolve)); port = (reserve.address() as AddressInfo).port; await new Promise<void>(resolve => reserve.close(() => resolve()))
    channel = new VoiceChannel({ moduleId: channelId, moduleType: 'channel', version: '0.1.0', protocolVersion: '0.9.0', port }, path.join(dir, 'terminal'), runtime)
    const client = (channel as unknown as { rpcClient: RpcClient }).rpcClient
    client.publishEvent = vi.fn(async () => 0)
    client.resolve = async () => [{ port: (admin.address() as AddressInfo).port }] as never
    await channel.start()
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const phone of phones) phone.socket.terminate()
    await channel?.stop(); for (const socket of asr?.clients ?? []) socket.terminate(); asr?.close()
    admin?.closeAllConnections(); await new Promise<void>(resolve => admin ? admin.close(() => resolve()) : resolve())
    await fs.rm(dir, { recursive: true, force: true })
  })
  async function connect() {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/voice`, { rejectUnauthorized: false }); const phone = new Phone(socket); phones.push(phone)
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) }); return phone
  }
  async function pair() {
    const pairing = await rpc.callSensitive<any, any>(port, 'voice_admin_action', { channel_id: channelId, command: { action: 'create_pairing' } }, 'isolated-admin', { authorizationBearer: human })
    const phone = await connect(); phone.send({ type: 'pair', protocol_version: 9, nonce: pairing.pairing.nonce, owner: { profile_id: randomUUID(), display_name: 'Fixture owner', model_id: VOICE_MODEL_VERSIONS.embedding } })
    const waiting = await phone.wait('pair_waiting'); expect(waiting.verification_code).toBe(pairing.pairing.verification_code)
    await rpc.callSensitive(port, 'voice_admin_action', { channel_id: channelId, command: { action: 'confirm_pairing', pairing_id: waiting.pairing_id } }, 'isolated-admin', { authorizationBearer: human })
    const credential = (await phone.wait('paired')).credential, live = await connect()
    live.send({ type: 'hello', protocol_version: 9, credential, models: { embedding: VOICE_MODEL_VERSIONS.embedding, segmentation: VOICE_MODEL_VERSIONS.segmentation }, aec_verified: true })
    const hello = await live.wait('hello'); expect(JSON.stringify(hello)).not.toContain('provider-secret')
    live.send({ type: 'heartbeat', foreground: true, microphone: 'closed', playback: 'idle' })
    await live.wait('catalog_confirmed')
    return { phone: live, hello, credential }
  }
  async function sendTurn(phone: Phone, unknown = false) {
    const id = randomUUID(); phone.send({ type: 'turn_start', turn_id: id }); await phone.wait('turn_ready')
    const pcm = Buffer.alloc(320 * 9 * 2, 1)
    for (let i = 0; i < 9; i++) phone.socket.send(encodeVoiceFrame(1, id, i, pcm.subarray(i * 640, (i + 1) * 640)))
    phone.send({ type: 'turn_end', turn_id: id, audio_sample_count: 2880, sample_rate: 16000, models: VOICE_MODEL_VERSIONS, enrollment_revision: stub.revision,
      segments: [0, 1, 0].map((speaker, index) => ({ segment_index: index, start_sample: index * 960, end_sample: (index + 1) * 960, anonymous_speaker: String(speaker), identity_status: unknown && index === 1 ? 'unknown' : 'matched', ...(unknown && index === 1 ? {} : { registration_id: registrations[speaker] }) })) })
    return id
  }
  async function turn(phone: Phone, unknown = false) {
    await sendTurn(phone, unknown)
    return phone.wait('turn_status')
  }
  it('rejects draft turns before turn_ready and before calling ASR', async () => {
    setupStatus = 'draft'
    const { phone } = await pair()
    phone.send({ type: 'turn_start', turn_id: randomUUID() })
    await phone.wait('error')
    expect(phone.controls.some(c => c.type === 'turn_ready')).toBe(false)
    expect(asrCalls).toBe(0); expect(accepted).toHaveLength(0)
  })
  it('accepts a fresh input after exact cancellation without waiting for the old durable admission response', async () => {
    const { phone } = await pair()
    let release!: () => void
    admissionGate = new Promise<void>(resolve => { release = resolve })
    const old = await sendTurn(phone)
    try {
      await vi.waitFor(() => expect(accepted).toHaveLength(1))
      const next = randomUUID()
      phone.send({ type: 'cancel', turn_id: old })
      phone.send({ type: 'turn_start', turn_id: next })
      await vi.waitFor(() => expect(phone.controls.some(c => c.type === 'turn_ready' && c.turn_id === next)).toBe(true), { timeout: 250, interval: 5 })
      expect(accepted.map(item => item.turn_id)).toEqual([old])
      phone.socket.send(encodeVoiceFrame(1, next, 0, Buffer.alloc(640)))
      phone.send({ type: 'turn_end', turn_id: next, audio_sample_count: 320, sample_rate: 16000, models: VOICE_MODEL_VERSIONS,
        enrollment_revision: phone.revision, segments: [{ segment_index: 0, start_sample: 0, end_sample: 320, anonymous_speaker: '0', identity_status: 'unknown' }] })
      expect(await phone.wait('turn_status')).toMatchObject({ turn_id: next, status: 'accepted' })
      expect(accepted.map(item => item.turn_id)).toEqual([old, next])
    } finally { release() }
    await vi.waitFor(() => expect(stub.status(old, accepted[0].payload_sha256).status).toBe('accepted'))
  })
  it('does not admit an input while the authenticated terminal reports speech disabled', async () => {
    const { phone } = await pair()
    phone.send({ type: 'heartbeat', foreground: true, microphone: 'closed', playback: 'idle', speech_enabled: false })
    phone.send({ type: 'turn_start', turn_id: randomUUID() })
    await phone.wait('error')
    expect(asrCalls).toBe(0); expect(accepted).toHaveLength(0)
    expect(phone.controls.some(c => c.type === 'turn_ready')).toBe(false)
  })
  it('releases a cancelled admission recovery query without losing the accepted message', async () => {
    const { phone } = await pair()
    let release!: () => void
    admissionFailure = true; statusGate = new Promise<void>(resolve => { release = resolve })
    const old = await sendTurn(phone)
    try {
      await vi.waitFor(() => expect(statusStarted).toBe(true))
      phone.send({ type: 'cancel', turn_id: old })
      const next = randomUUID(); phone.send({ type: 'turn_start', turn_id: next })
      await vi.waitFor(() => expect(phone.controls.some(c => c.type === 'turn_ready' && c.turn_id === next)).toBe(true), { timeout: 250, interval: 5 })
      expect(accepted.map(item => item.turn_id)).toEqual([old])
    } finally { release() }
    expect(stub.status(old, accepted[0].payload_sha256).status).toBe('accepted')
  })
  it('does not send a stale turn_ready when cancellation arrives during input preparation', async () => {
    const { phone } = await pair()
    let release!: () => void
    configStarted = false; configGate = new Promise<void>(resolve => { release = resolve })
    const old = randomUUID(), next = randomUUID()
    phone.send({ type: 'turn_start', turn_id: old })
    try {
      await vi.waitFor(() => expect(configStarted).toBe(true))
      phone.send({ type: 'cancel', turn_id: old })
      phone.send({ type: 'turn_start', turn_id: next })
    } finally { release() }
    const ready = await phone.wait('turn_ready')
    expect(ready.turn_id).toBe(next)
    expect(asrCalls).toBe(0); expect(accepted).toHaveLength(0)
  })
  it.each([false, true])('does not let an old status query hold or fail the next input (query failure=%s)', async failure => {
    const { phone } = await pair(), previous = await turn(phone)
    let release!: () => void
    statusStarted = false; statusFailure = failure; statusGate = new Promise<void>(resolve => { release = resolve })
    phone.send({ type: 'turn_query', turn_id: previous.turn_id, payload_sha256: accepted[0].payload_sha256 })
    try {
      await vi.waitFor(() => expect(statusStarted).toBe(true))
      phone.send({ type: 'cancel', turn_id: previous.turn_id })
      const next = randomUUID(); phone.send({ type: 'turn_start', turn_id: next })
      await vi.waitFor(() => expect(phone.controls.some(c => c.type === 'turn_ready' && c.turn_id === next)).toBe(true), { timeout: 250, interval: 5 })
    } finally { release() }
    expect(accepted).toHaveLength(1)
  })
  it('still rejects a failed status query belonging to the current interaction', async () => {
    const { phone } = await pair(), previous = await turn(phone)
    statusFailure = true
    phone.send({ type: 'turn_query', turn_id: previous.turn_id, payload_sha256: accepted[0].payload_sha256 })
    expect((await phone.wait('error')).code).toBe('VOICE_REJECTED')
  })
  it('keeps a same-callback PCM and cancel burst from clearing the next input', async () => {
    const { phone } = await pair(), old = randomUUID(), next = randomUUID()
    phone.send({ type: 'turn_start', turn_id: old }); await phone.wait('turn_ready')
    const socket = (channel as unknown as { connection: { socket: WebSocket } }).connection.socket
    socket.emit('message', encodeVoiceFrame(1, old, 0, Buffer.alloc(640)), true)
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'cancel', turn_id: old })), false)
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'turn_start', turn_id: next })), false)
    expect((await phone.wait('turn_ready')).turn_id).toBe(next)
    expect(phone.socket.readyState).toBe(WebSocket.OPEN)
    expect(accepted).toHaveLength(0)
  })
  it('reserves the pending input before a same-callback start and cancel burst', async () => {
    const { phone } = await pair(), old = randomUUID(), next = randomUUID()
    await vi.waitFor(() => expect(stub.connectionState(channelId)?.foreground).toBe(true))
    const socket = (channel as unknown as { connection: { socket: WebSocket } }).connection.socket
    for (const control of [{ type: 'turn_start', turn_id: old }, { type: 'cancel', turn_id: old }, { type: 'turn_start', turn_id: next }]) {
      socket.emit('message', Buffer.from(JSON.stringify(control)), false)
    }
    expect((await phone.wait('turn_ready')).turn_id).toBe(next)
    expect(accepted).toHaveLength(0)
  })
  it('keeps thirty cancelled admission waits separate from sixty durable messages', async () => {
    const { phone } = await pair()
    const ids = new Set<string>()
    for (let i = 0; i < 30; i++) {
      let release!: () => void
      admissionGate = new Promise<void>(resolve => { release = resolve })
      const old = await sendTurn(phone)
      try {
        await vi.waitFor(() => expect(accepted).toHaveLength(i * 2 + 1))
        phone.send({ type: 'cancel', turn_id: old })
        const next = await turn(phone)
        expect(next.status).toBe('accepted'); ids.add(old); ids.add(next.turn_id)
        const state: any = await rpc.callSensitive(port, 'get_voice_output_state', { channel_id: channelId, session_id: voiceSessionId(channelId) }, 'agent', { authorizationBearer: core })
        expect(state.current_turn_id).toBe(next.turn_id)
        phone.send({ type: 'cancel', turn_id: next.turn_id })
      } finally { release() }
    }
    expect(ids.size).toBe(60); expect(accepted).toHaveLength(60); expect(asrCalls).toBe(180)
  }, 15000)
  it('guides a bounded management task with separate playback IDs, waits for real completion and never calls ASR', async () => {
    const { phone } = await pair()
    await vi.waitFor(() => expect(stub.connectionState(channelId)?.foreground).toBe(true))
    const live = stub.connectionState(channelId)!, operationId = randomUUID()
    const result = stub.manage({
      request_id: operationId,
      expected_revision: stub.revision,
      command: { action: 'enroll_new', display_name: 'Synthetic guest' },
    }, live.epoch!, true)
    phone.send({ type: 'catalog_applied', enrollment_revision: phone.revision })
    const offered = await phone.wait('guided_enroll')
    expect(offered.enrollment.operation_id).toBe(operationId)
    phone.send({ type: 'heartbeat', foreground: true, microphone: 'closed', playback: 'idle', activity: 'management' })
    phone.send({ type: 'guided_prompt', operation_id: operationId, step: 1 })
    const start = await phone.wait('guided_prompt_start'), end = await phone.wait('guided_prompt_end')
    expect(start.operation_id).toBe(operationId); expect(end.sample_count).toBe(480)
    expect(phone.controls.some(control => control.type === 'guided_record')).toBe(false)
    phone.send({ type: 'guided_playback', operation_id: randomUUID(), playback_id: start.playback_id, status: 'completed', played_samples: 480 })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(phone.controls.some(control => control.type === 'guided_record')).toBe(false)
    phone.send({ type: 'guided_playback', operation_id: operationId, playback_id: start.playback_id, status: 'completed', played_samples: 480 })
    expect(await phone.wait('guided_record')).toMatchObject({ operation_id: operationId, step: 1, playback_id: start.playback_id })
    expect(asrCalls).toBe(0); expect(accepted).toEqual([])
    expect(result.catalog.pending_enrollment).not.toBeNull()
    phone.send({ type: 'guided_cancel', operation_id: operationId })
    expect((await phone.wait('guided_end')).status).toBe('rejected')
    expect(stub.catalog().contacts).toHaveLength(2)
    expect(stub.managementResult(operationId).status).toBe('rejected')
    expect(phone.controls.some(control => control.type === 'response_end')).toBe(false)
  })
  it('requires matching human confirmation, admits A B A atomically and keeps Provider credentials off the terminal', async () => {
    await expect(rpc.callSensitive(port, 'voice_admin_action', { channel_id: channelId, command: { action: 'create_pairing' } }, 'agent-cli', { authorizationBearer: runtime })).rejects.toThrow()
    const { phone } = await pair(), status = await turn(phone)
    expect(status.status).toBe('accepted'); expect(asrCalls).toBe(3); expect(accepted).toHaveLength(1)
    expect(accepted[0].messages.map(m => [m.friend?.id, m.message.content.text, m.message.session.type])).toEqual([['A', '开灯', 'group'], ['B', '别开灯', 'group'], ['A', '好的', 'group']])
  })
  it('unknown B preserves all A B A text and reaches admission as a stranger', async () => {
    const { phone } = await pair()
    expect((await turn(phone, true)).status).toBe('accepted'); expect(asrCalls).toBe(3)
    expect(accepted[0].messages.map(m => [m.friend?.id, m.message.content.text])).toEqual([['A', '开灯'], [undefined, '别开灯'], ['A', '好的']])
    expect(accepted[0].messages[1].message.features.voice?.identity_status).toBe('unknown')
  })
  it.each(['<EMPTY>', ' <EMPTY> '])('an ASR empty marker %j fails the whole turn without submitting partial text', async marker => {
    asrResponses[1] = marker
    const { phone } = await pair()
    expect((await turn(phone)).status).toBe('rejected')
    expect(accepted).toHaveLength(0)
  })
  it('rejects a v2 handshake with an explicit version error', async () => {
    const phone = await connect(); phone.send({ type: 'hello', protocol_version: 2, credential: 'old', models: VOICE_MODEL_VERSIONS, aec_verified: false })
    const error = await phone.wait('error'); expect(error.code).toBe('VOICE_VERSION_UNSUPPORTED'); expect(error.message).toContain('protocol_version=9')
  })
  it('keeps a contact in the roster without an active sample and resolves current bindings', async () => {
    const contact = stub.catalog().contacts[0]
    stub.revokeSample(registrations[0])
    const sessions: any = await rpc.call(port, 'get_sessions', {}, 'isolated-core')
    expect(sessions.items[0].participants.find((p: any) => p.platform_user_id === contact.platform_user_id).friend_id).toBe('A')
    friends.delete(contact.platform_user_id)
    const updated: any = await rpc.call(port, 'get_sessions', {}, 'isolated-core')
    expect(updated.items[0].participants.some((p: any) => p.platform_user_id === contact.platform_user_id)).toBe(false)
  })
  it('registers from the terminal, immediately exposes a confirmed contact and queries original requests', async () => {
    const { phone } = await pair()
    const request = { request_id: randomUUID(), expected_revision: stub.revision, command: { action: 'enroll_new', display_name: 'New speaker' } }
    phone.send({ type: 'contact_action', request })
    const pending = (await phone.wait('contact_result')).result
    expect(pending.status).toBe('pending'); expect(pending.catalog.contacts).toHaveLength(2)
    const task = pending.catalog.pending_enrollment!
    const sentAt = Date.now()
    phone.send({ type: 'enrollment_done', registration_id: task.registration.registration_id, model_id: task.registration.model_id, enrollment_revision: task.enrollment_revision })
    await vi.waitFor(() => expect(phone.controls.some(c => c.type === 'catalog' && c.catalog.contacts.some(contact => contact.display_name === 'New speaker'))).toBe(true))
    expect(Date.now() - sentAt).toBeLessThan(2000)
    const list: any = await rpc.call(port, 'list_contacts', {}, 'isolated-core')
    expect(list.items.filter((c: any) => c.display_name === 'New speaker')).toHaveLength(1)
    phone.send({ type: 'contact_action', request })
    expect((await phone.wait('contact_result')).result.status).toBe('completed')
    phone.send({ type: 'contact_action_query', request_id: request.request_id })
    expect((await phone.wait('contact_result')).result.status).toBe('completed')
    expect(stub.catalog().contacts).toHaveLength(3)
  })
  it('does not start a turn while the terminal has not applied the latest catalog', async () => {
    const { phone } = await pair(); phone.autoApply = false
    stub.revokeSample(registrations[0])
    phone.send({ type: 'turn_start', turn_id: randomUUID() })
    expect((await phone.wait('error')).code).toBe('VOICE_CATALOG_NOT_READY')
    expect(asrCalls).toBe(0)
  })
  it('accepts end promptly and exposes delivery only after real completion; interrupted output never replays', async () => {
    const { phone, hello } = await pair(), status = await turn(phone)
    const context: VoiceReplyContext = { channel_id: channelId, session_id: voiceSessionId(channelId), turn_id: status.turn_id, connection_epoch: hello.connection_epoch, expires_at: new Date(Date.now() + 50000).toISOString() }
    const output = (event: any, token = core) => rpc.callSensitive<any, any>(port, 'voice_output', { voice_reply_context: context, event }, 'untrusted-source', { authorizationBearer: token, timeoutMs: 30000 })
    await expect(output({ type: 'reply_start', playback_id: randomUUID() }, human)).rejects.toThrow()
    const send = async (text = '收到。再说一句。') => {
      const playback_id = randomUUID()
      await output({ type: 'reply_start', playback_id })
      await output({ type: 'reply_text', playback_id, sequence: 0, text })
      return output({ type: 'reply_end', playback_id })
    }
    const receipt = (id: string) => rpc.callSensitive<any, any>(port, 'get_voice_playback_receipt', { channel_id: channelId, session_id: voiceSessionId(channelId), playback_id: id }, 'agent', { authorizationBearer: core })
    const first = send()
    const start = await phone.wait('playback_start'); await vi.waitFor(() => expect(phone.frames.length).toBeGreaterThan(0)); phone.send({ type: 'playback', playback_id: start.playback_id, status: 'started', played_samples: 480 })
    const end = await phone.wait('playback_end'); expect(await first).toEqual({ accepted: true })
    expect(await receipt(start.playback_id)).toMatchObject({ status: 'active' })
    phone.send({ type: 'playback', playback_id: start.playback_id, status: 'completed', played_samples: end.sample_count })
    await vi.waitFor(async () => expect(await receipt(start.playback_id)).toMatchObject({ status: 'completed', played_samples: end.sample_count }))
    context.expires_at = new Date(Date.now() - 1000).toISOString()
    const second = send('第二段。'); void second.catch(() => {}); const playing = await phone.wait('playback_start')
    expect(await second).toEqual({ accepted: true })
    phone.send({ type: 'playback', playback_id: playing.playback_id, status: 'interrupted' })
    await vi.waitFor(async () => expect(await receipt(playing.playback_id)).toMatchObject({ status: 'interrupted' }))
    expect(ttsCalls).toBe(3)
    phone.send({ type: 'cancel', turn_id: status.turn_id }); await new Promise(resolve => setTimeout(resolve, 10)); await expect(send()).rejects.toThrow(); expect(ttsCalls).toBe(3)
  })
  it('queries real output availability with exact-core auth, including explicit mute', async () => {
    const { phone } = await pair()
    const params = { channel_id: channelId, session_id: voiceSessionId(channelId) }
    const state = () => rpc.callSensitive<any, any>(port, 'get_voice_output_state', params, 'fake-source', { authorizationBearer: core })
    await expect(state()).resolves.toMatchObject({ foreground: true, speech_enabled: true, activity: 'idle' })
    await expect(rpc.callSensitive(port, 'get_voice_output_state', params, 'fake-source', { authorizationBearer: human })).rejects.toThrow()
    phone.send({ type: 'heartbeat', foreground: true, microphone: 'closed', playback: 'idle', speech_enabled: false })
    await vi.waitFor(async () => expect(await state()).toMatchObject({ speech_enabled: false }))
    expect(ttsCalls).toBe(0)
  })
  it('delivers an original-task notification with no live input turn and persists only actual completion', async () => {
    const { phone } = await pair()
    const state: any = await rpc.callSensitive(port, 'get_voice_output_state', { channel_id: channelId, session_id: voiceSessionId(channelId) }, 'agent', { authorizationBearer: core })
    const context = { binding: { channel_id: channelId, session_id: voiceSessionId(channelId), response_id: randomUUID(), request_id: 'original-request', worker_id: 'worker-a', worker_turn_id: 'turn-a' }, connection_epoch: state.connection_epoch, kind: 'notification' }
    const id = randomUUID()
    const output = (event: any) => rpc.callSensitive<any, any>(port, 'voice_output', { delivery_context: context, event }, 'agent', { authorizationBearer: core, timeoutMs: 30000 })
    await output({ type: 'reply_start', playback_id: id })
    await output({ type: 'reply_text', playback_id: id, sequence: 0, text: '对了，刚才那份资料我找到了。' })
    const completion = output({ type: 'reply_end', playback_id: id }); void completion.catch(() => {})
    await phone.wait('playback_start'); const end = await phone.wait('playback_end')
    const receipt = () => rpc.callSensitive<any, any>(port, 'get_voice_playback_receipt', { channel_id: channelId, session_id: voiceSessionId(channelId), playback_id: id }, 'agent', { authorizationBearer: core })
    expect(await receipt()).toMatchObject({ status: 'active' })
    phone.send({ type: 'playback', playback_id: id, status: 'completed', played_samples: end.sample_count })
    expect(await completion).toEqual({ accepted: true })
    await vi.waitFor(async () => expect(await receipt()).toMatchObject({ status: 'completed', played_samples: end.sample_count }))
    expect(await receipt()).toMatchObject({ status: 'completed', played_samples: end.sample_count })
    await phone.wait('playback_confirmed')
  })
  it('updates only the current terminal pending marker while muted and never starts TTS', async () => {
    const { phone } = await pair()
    phone.send({ type: 'heartbeat', foreground: true, speech_enabled: false, microphone: 'closed', playback: 'idle', activity: 'idle' })
    const target = { channel_id: channelId, session_id: voiceSessionId(channelId) }
    const state: any = await rpc.callSensitive(port, 'get_voice_output_state', target, 'agent', { authorizationBearer: core })
    const context = { binding: { ...target, response_id: 'pending-results' }, connection_epoch: state.connection_epoch, kind: 'notification' }
    const update = (epoch: string) => rpc.callSensitive(port, 'voice_output', { delivery_context: { ...context, connection_epoch: epoch }, event: { type: 'pending_results', count: 2 } }, 'agent', { authorizationBearer: core })
    await expect(update('old-epoch')).rejects.toThrow()
    await update(state.connection_epoch)
    expect(await phone.wait('pending_results')).toMatchObject({ count: 2 })
    expect(ttsCalls).toBe(0); expect(phone.frames).toHaveLength(0)
  })

  it('keeps early playback idle until real speech text arrives and completes over RPC and WS', async () => {
    const { phone, hello } = await pair()
    const binding = { channel_id: channelId, session_id: voiceSessionId(channelId), response_id: randomUUID(), request_id: 'original-request', worker_id: 'worker-a', worker_turn_id: 'turn-a' }
    const context = { binding, connection_epoch: hello.connection_epoch, kind: 'notification' as const }
    const playbackId = randomUUID()
    const output = (event: any) => rpc.callSensitive<any, any>(port, 'voice_output', { delivery_context: context, event }, 'agent', { authorizationBearer: core, timeoutMs: 30000 })
    const receipt = () => rpc.callSensitive<any, any>(port, 'get_voice_playback_receipt', { channel_id: channelId, session_id: voiceSessionId(channelId), playback_id: playbackId }, 'agent', { authorizationBearer: core })
    expect(phone.controls.some(control => control.type === 'playback_prepare')).toBe(false)
    await output({ type: 'reply_start', playback_id: playbackId })
    const start = await phone.wait('playback_start')
    expect(ttsCalls).toBe(0); expect(phone.frames).toHaveLength(0)
    await output({ type: 'reply_text', playback_id: playbackId, sequence: 0, text: '原任务的结果。' })
    const finish = output({ type: 'reply_end', playback_id: playbackId }); void finish.catch(() => {})
    const end = await phone.wait('playback_end')
    phone.send({ type: 'playback', playback_id: start.playback_id, status: 'completed', played_samples: end.sample_count })
    expect(await finish).toEqual({ accepted: true })
    await vi.waitFor(async () => expect(await receipt()).toMatchObject({ status: 'completed', played_samples: end.sample_count }))
    expect(accepted).toHaveLength(0)
  })

  it('cancels an early-start session on incomplete WAV without reporting completion', async () => {
    ttsInvalid = true
    const { phone, hello } = await pair(), id = randomUUID()
    const context = { binding: { channel_id: channelId, session_id: voiceSessionId(channelId), response_id: randomUUID() }, connection_epoch: hello.connection_epoch, kind: 'notification' }
    const output = (event: any) => rpc.callSensitive(port, 'voice_output', { delivery_context: context, event }, 'agent', { authorizationBearer: core })
    await output({ type: 'reply_start', playback_id: id }); await phone.wait('playback_start')
    await output({ type: 'reply_text', playback_id: id, sequence: 0, text: '请完整合成。' })
    expect(await phone.wait('playback_cancel')).toMatchObject({ playback_id: id })
    await vi.waitFor(async () => expect(await rpc.callSensitive(port, 'get_voice_playback_receipt', { channel_id: channelId, session_id: voiceSessionId(channelId), playback_id: id }, 'agent', { authorizationBearer: core })).toMatchObject({ status: 'unknown' }))
    expect(ttsCalls).toBe(1); expect(phone.frames).toHaveLength(0)
    expect(phone.controls.some(control => control.type === 'playback_confirmed' || control.type === 'playback_end')).toBe(false)
  })

  it('starts after readiness before TTS and retains playback through a 3.4-second synthesis', async () => {
    ttsDelay = 3400
    const { phone, hello } = await pair(), id = randomUUID()
    const context = { binding: { channel_id: channelId, session_id: voiceSessionId(channelId), response_id: randomUUID(), request_id: 'original-request', worker_id: 'worker-a', worker_turn_id: 'turn-a' }, connection_epoch: hello.connection_epoch, kind: 'notification' }
    const output = (event: any) => rpc.callSensitive<any, any>(port, 'voice_output', { delivery_context: context, event }, 'agent', { authorizationBearer: core })
    const receipt = () => rpc.callSensitive<any, any>(port, 'get_voice_playback_receipt', { channel_id: channelId, session_id: voiceSessionId(channelId), playback_id: id }, 'agent', { authorizationBearer: core })
    let reserved = false, reservedAtStart = false, timer: ReturnType<typeof setTimeout> | undefined
    phone.socket.on('message', (raw, binary) => {
      if (binary) return
      const control = JSON.parse(raw.toString())
      if (control.type === 'playback_prepare') { reserved = true; timer = setTimeout(() => { reserved = false }, 3000) }
      if (control.type === 'playback_start') { reservedAtStart = reserved; clearTimeout(timer) }
    })
    try {
      await output({ type: 'reply_start', playback_id: id })
      await vi.waitFor(() => expect(phone.controls.some(c => c.type === 'playback_start')).toBe(true), { timeout: 500 })
      expect(reservedAtStart).toBe(true); expect(ttsCalls).toBe(0); expect(phone.frames).toHaveLength(0)
      expect(await receipt()).toMatchObject({ status: 'active' })
      await output({ type: 'reply_start', playback_id: id })
      expect(phone.controls.filter(c => c.type === 'playback_start')).toHaveLength(1)
      expect(await phone.wait('playback_start')).toMatchObject({ playback_id: id, turn_id: id })
      await output({ type: 'reply_text', playback_id: id, sequence: 0, text: '原任务的结果。' })
      expect(await output({ type: 'reply_end', playback_id: id })).toEqual({ accepted: true })
      const end = await phone.wait('playback_end')
      expect(phone.frames.length).toBeGreaterThan(0); expect(await receipt()).toMatchObject({ status: 'active' })
      phone.send({ type: 'playback', playback_id: id, status: 'started', played_samples: 480 })
      phone.send({ type: 'playback', playback_id: id, status: 'completed', played_samples: end.sample_count })
      await vi.waitFor(async () => expect(await receipt()).toMatchObject({ status: 'completed', played_samples: end.sample_count }))
      expect(ttsCalls).toBe(1); expect(accepted).toHaveLength(0)
    } finally { clearTimeout(timer) }
  }, 10000)

  it.each(['start', 'storage'])('releases readiness and owned playback after %s failure without TTS', async failure => {
    const { phone, hello } = await pair(), id = randomUUID()
    const context = { binding: { channel_id: channelId, session_id: voiceSessionId(channelId), response_id: randomUUID() }, connection_epoch: hello.connection_epoch, kind: 'notification' }
    const output = (playback_id: string) => rpc.callSensitive(port, 'voice_output', { delivery_context: context, event: { type: 'reply_start', playback_id } }, 'agent', { authorizationBearer: core })
    const internal = channel as any
    if (failure === 'storage') vi.spyOn(internal.receipts, 'prepare').mockImplementationOnce(() => { throw new Error('fixture storage failure') })
    else {
      const send = internal.send.bind(channel)
      let failed = false
      vi.spyOn(internal, 'send').mockImplementation((socket: any, control: any) => {
        if (!failed && control.type === 'playback_start') { failed = true; throw new Error('fixture start send failure') }
        send(socket, control)
      })
    }
    await expect(output(id)).rejects.toThrow()
    expect(await phone.wait('playback_cancel')).toMatchObject({ playback_id: id })
    await vi.waitFor(() => {
      expect(internal.playback).toBeUndefined(); expect(internal.reservation).toBeUndefined()
      expect(internal.playbacks.size).toBe(0); expect(internal.outputContexts.size).toBe(0)
    })
    expect(ttsCalls).toBe(0); expect(phone.frames).toHaveLength(0)
    phone.send({ type: 'heartbeat', foreground: true, microphone: 'closed', playback: 'idle', activity: 'idle' })
    await vi.waitFor(async () => expect(await rpc.callSensitive(port, 'get_voice_output_state', { channel_id: channelId, session_id: voiceSessionId(channelId) }, 'agent', { authorizationBearer: core })).toMatchObject({ activity: 'idle' }))
    const next = randomUUID(); await output(next)
    expect(await phone.wait('playback_start')).toMatchObject({ playback_id: next })
  })

  it('does not synthesize if the terminal refuses the playback reservation', async () => {
    const { phone } = await pair(); phone.autoReady = false
    const state: any = await rpc.callSensitive(port, 'get_voice_output_state', { channel_id: channelId, session_id: voiceSessionId(channelId) }, 'agent', { authorizationBearer: core })
    const context = { binding: { channel_id: channelId, session_id: voiceSessionId(channelId), response_id: randomUUID() }, connection_epoch: state.connection_epoch, kind: 'notification' }
    await expect(rpc.callSensitive(port, 'voice_output', { delivery_context: context, event: { type: 'reply_start', playback_id: randomUUID() } }, 'agent', { authorizationBearer: core })).rejects.toThrow()
    expect(ttsCalls).toBe(0); expect(phone.frames).toHaveLength(0)
    expect(phone.controls.some(control => control.type === 'playback_start')).toBe(false)
  })
})
