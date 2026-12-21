import { expect, it, vi } from 'vitest'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import {
  RpcClient,
  RpcError,
  VOICE_MODEL_VERSIONS,
  createSuccessResponse,
  createErrorResponse,
  type Friend,
  type VoiceOwnerActivation,
  type VoiceDeviceOwner,
} from '@crabot/channel-sdk'
import { VoiceChannel } from './voice-channel.js'

it('initial human pairing through real RPC/WS requires phone save before one durable Master/contact becomes usable', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-owner-ws-'))
  const channelId = 'owner-ws', human = 'fixture-human', runtime = 'fixture-child', rpc = new RpcClient()
  const friends = new Map<string, Friend>(), sockets: WebSocket[] = []
  let channel: VoiceChannel | undefined, channelPort = 0
  let setupStatus: 'draft' | 'complete' = 'draft'
  let revision = 0
  let ownerActivation: VoiceOwnerActivation | null = null
  const contacts: Array<{ platform_user_id: string; display_name: string; friend_id?: string }> = []
  const registrations: Array<{ registration_id: string; display_name: string; platform_user_id: string; model_id: string; status: 'pending' | 'active' | 'revoked'; terminal_cleared: boolean }> = []
  const catalog = () => ({ enrollment_revision: revision, contacts: contacts.map(({ platform_user_id, display_name }) => ({ platform_user_id, display_name })), registrations, pending_enrollment: null })
  const verify = (actual: string | undefined, expected: string) => { if (actual !== expected) throw new RpcError('FORBIDDEN', 'Wrong fixture identity') }
  const server = http.createServer(async (req, res) => {
    let data = ''; for await (const chunk of req) data += chunk
    const request = JSON.parse(data), bearer = req.headers.authorization?.replace(/^Bearer /, '')
    try {
      let result: unknown
      switch (request.method) {
        case 'get_voice_config':
          verify(bearer, runtime)
          result = {
            owner_activation_required: true,
            owner_activation: ownerActivation,
            setup_status: setupStatus,
            terminal_entry: { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/voice/${channelId}` },
            config: { asr: null, tts: null, wake_word: '' },
            enrollment_revision: revision,
            contacts: structuredClone(contacts),
            registrations: structuredClone(registrations),
            pending_enrollment: null,
            unconfirmed_contacts: [],
            asr_connection: null,
            tts_connection: null,
          }
          break
        case 'verify_voice_admin':
          verify(bearer, human)
          result = { verified: true }
          break
        case 'sync_voice_terminal': {
          verify(bearer, runtime)
          const saved = request.params?.owner_saved
          if (saved && ownerActivation && ownerActivation.status === 'pending') {
            if (saved.operation_id !== ownerActivation.operation_id || saved.registration_id !== ownerActivation.registration_id || saved.profile_id !== ownerActivation.owner.profile_id) {
              throw new RpcError('INVALID_PARAMS', 'Owner activation mismatch')
            }
            const friend: Friend = {
              id: randomUUID(),
              display_name: ownerActivation.owner.display_name,
              permission: 'master',
              channel_identities: [{ channel_id: channelId, platform_user_id: ownerActivation.platform_user_id, platform_display_name: ownerActivation.owner.display_name }],
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }
            friends.set(friend.id, structuredClone(friend))
            await fs.writeFile(path.join(directory, 'friends-fixture.json'), JSON.stringify([...friends.values()]))
            contacts.push({ platform_user_id: ownerActivation.platform_user_id, display_name: ownerActivation.owner.display_name, friend_id: friend.id })
            registrations.push({ registration_id: ownerActivation.registration_id, display_name: ownerActivation.owner.display_name, platform_user_id: ownerActivation.platform_user_id, model_id: ownerActivation.owner.model_id, status: 'active', terminal_cleared: false })
            revision++
            ownerActivation = { ...ownerActivation, status: 'completed' }
          }
          result = { synced: true, catalog: catalog(), guided_enrollment: null, owner_activation: ownerActivation, setup_status: setupStatus }
          break
        }
        default: throw new Error('Unexpected owner fixture RPC')
      }
      res.end(JSON.stringify(createSuccessResponse(request.id, result)))
    } catch (error) { res.end(JSON.stringify(createErrorResponse(request.id, 'FORBIDDEN', (error as Error).message))) }
  })
  async function phone(hello: Record<string, unknown>) {
    const socket = new WebSocket(`ws://127.0.0.1:${channelPort}/voice`), controls: any[] = []
    sockets.push(socket)
    socket.on('message', (raw, binary) => { expect(binary).toBe(false); controls.push(JSON.parse(raw.toString())) })
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    socket.send(JSON.stringify(hello))
    return { socket, controls, wait: async (type: string) => {
      await vi.waitFor(() => expect(controls.find(value => value.type === type)).toBeDefined(), { timeout: 3000, interval: 10 })
      return controls.find(value => value.type === type)
    } }
  }
  const channelAction = (command: Record<string, unknown>, activation?: VoiceOwnerActivation) =>
    rpc.callSensitive<any, any>(channelPort, 'voice_admin_action', { channel_id: channelId, command, ...(activation ? { owner_activation: activation } : {}) }, 'fixture-admin', { authorizationBearer: human })

  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const adminPort = (server.address() as AddressInfo).port
    const reserve = net.createServer(); await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve)); channelPort = (reserve.address() as AddressInfo).port
    await new Promise<void>(resolve => reserve.close(() => resolve()))
    channel = new VoiceChannel({ moduleId: channelId, moduleType: 'channel', version: '0.1.0', protocolVersion: '0.9.0', port: channelPort }, path.join(directory, 'terminal'), runtime)
    const client = (channel as unknown as { rpcClient: RpcClient }).rpcClient
    client.resolve = async () => [{ port: adminPort }] as never
    await channel.start()
    const created = await channelAction({ action: 'create_pairing' })
    const owner: VoiceDeviceOwner = { profile_id: randomUUID(), display_name: 'Owner fixture', model_id: VOICE_MODEL_VERSIONS.embedding }
    const pair = await phone({ type: 'pair', protocol_version: 9, nonce: created.pairing.nonce, owner })
    const waiting = await pair.wait('pair_waiting')
    expect(waiting.verification_code).toBe(created.pairing.verification_code)
    const preStatus = await channelAction({ action: 'status' })
    ownerActivation = { operation_id: randomUUID(), owner: preStatus.state.pairing_owner, platform_user_id: randomUUID(), registration_id: randomUUID(), status: 'pending' }
    await channelAction({ action: 'confirm_pairing', pairing_id: waiting.pairing_id }, ownerActivation)
    const paired = await pair.wait('paired'), activation = paired.owner_activation as VoiceOwnerActivation
    expect(activation.status).toBe('pending'); expect(friends.size).toBe(0)
    expect(contacts).toEqual([])
    const live = await phone({ type: 'hello', protocol_version: 9, credential: paired.credential, models: VOICE_MODEL_VERSIONS, aec_verified: false, owner })
    expect((await live.wait('hello')).setup_status).toBe('draft')
    live.socket.send(JSON.stringify({ type: 'heartbeat', foreground: true, microphone: 'closed', playback: 'idle', enrollment_revision: 0, speech_enabled: false, activity: 'idle' }))
    // Phone persistence is simulated here; actual Keystore save-before-ack is covered by Android isolated storage tests.
    live.socket.send(JSON.stringify({ type: 'owner_saved', saved: { operation_id: activation.operation_id, profile_id: owner.profile_id, registration_id: activation.registration_id, model_id: owner.model_id } }))
    const completed = await live.wait('owner_activation')
    expect(completed.activation).toEqual({ ...activation, status: 'completed' })
    expect(friends.size).toBe(1)
    const persisted = JSON.parse(await fs.readFile(path.join(directory, 'friends-fixture.json'), 'utf8'))
    expect(contacts[0]).toMatchObject({ platform_user_id: activation.platform_user_id, friend_id: persisted[0].id })
    expect(persisted[0].permission).toBe('master')
    const status = await channelAction({ action: 'status' })
    expect(status).toMatchObject({ action: 'status', state: { paired: true, owner_activation: { status: 'completed' }, microphone: 'closed' } })
    expect(JSON.stringify(status)).not.toContain(paired.credential)
    expect(live.controls.some(value => value.type === 'playback_start')).toBe(false)
    setupStatus = 'complete'
    live.socket.send(JSON.stringify({ type: 'heartbeat', foreground: true, microphone: 'closed', playback: 'idle', enrollment_revision: revision, speech_enabled: false, activity: 'idle' }))
    expect((await live.wait('setup_status')).status).toBe('complete')
  } finally {
    for (const socket of sockets) socket.terminate()
    await channel?.stop(); server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await fs.rm(directory, { recursive: true, force: true })
  }
})
