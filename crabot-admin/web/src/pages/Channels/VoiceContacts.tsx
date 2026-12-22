import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { VoiceContact, VoiceTerminalState, VoiceManagementCommand, VoiceManagementRequest } from 'crabot-shared'
import { Button } from '../../components/Common/Button'
import { api } from '../../services/api'
import { friendService } from '../../services/friend'
import { permissionTemplateService } from '../../services/permission-template'
import { voiceService } from '../../services/voice'
import type { Friend, PermissionTemplate } from '../../types'

function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16)); bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function VoiceContacts({ channelId, state, onChanged }: { channelId: string; state?: VoiceTerminalState; onChanged(): Promise<void> }) {
  const { t } = useTranslation('channels')
  const [contacts, setContacts] = useState<VoiceContact[]>([])
  const [friends, setFriends] = useState<Friend[]>([]), [templates, setTemplates] = useState<PermissionTemplate[]>([])
  const [name, setName] = useState(''), [contactId, setContactId] = useState(''), [friendId, setFriendId] = useState(''), [templateId, setTemplateId] = useState('')
  const [renameName, setRenameName] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const pendingRequest = useRef<VoiceManagementRequest | undefined>(undefined)
  const selected = contacts.find(c => c.platform_user_id === contactId)
  async function loadFriends() {
    const [f, t] = await Promise.all([friendService.listFriends({ page_size: 100 }), permissionTemplateService.list({ page_size: 100 })])
    setFriends(f.items); setTemplates(t.items.filter(p => p.id !== 'master_private'))
  }
  useEffect(() => { if (state) setContacts(state.contacts) }, [state])
  useEffect(() => { void loadFriends().catch(e => setError(e.message)) }, [channelId])
  async function run(work: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('')
    try { await work() } catch (e) { setError(e instanceof Error ? e.message : t('voice.contacts.actionFailed')) } finally { setBusy(false) }
  }
  async function refresh() { await loadFriends(); if (state) await onChanged() }
  const identity = selected && { channel_id: channelId, platform_user_id: selected.platform_user_id, platform_display_name: selected.display_name }
  async function manage(command: VoiceManagementCommand) {
    const previous = pendingRequest.current
    const request = previous && JSON.stringify(previous.command) === JSON.stringify(command) ? previous : { request_id: requestId(), expected_revision: state!.enrollment_revision, command }
    pendingRequest.current = request
    const result = await voiceService.action(channelId, { ...command, request_id: request.request_id, expected_revision: request.expected_revision })
    if (!('result' in result)) throw new Error(t('voice.contacts.invalidResult'))
    if (result.result.status === 'unknown') { await onChanged(); throw new Error(t('voice.contacts.unknownResult')) }
    pendingRequest.current = undefined
    if (result.result.status === 'rejected') { await onChanged(); throw new Error(result.result.message ?? t('voice.contacts.rejected')) }
    await onChanged()
    setNotice(result.result.status === 'pending' ? t('voice.contacts.noticePending') : t('voice.contacts.noticeSubmitted'))
  }
  async function enrollNew() {
    await manage({ action: 'enroll_new', display_name: name.trim() }); setName('')
  }
  async function bindExisting() {
    await friendService.linkIdentity(friendId, identity!)
    setContacts(current => current.map(c => c.platform_user_id === contactId ? { ...c, friend_id: friendId } : c))
    await refresh(); setNotice(t('voice.contacts.boundNotice'))
  }
  async function createFriend() {
    const result = await api.post<{ friend: Friend }>('/friends', {
      display_name: selected!.display_name, permission: 'normal', permission_template_id: templateId, channel_identities: [identity],
    })
    setContacts(current => current.map(c => c.platform_user_id === contactId ? { ...c, friend_id: result.friend.id } : c))
    await refresh(); setNotice(t('voice.contacts.friendCreatedNotice'))
  }
  async function unlink(contact: VoiceContact) {
    await friendService.unlinkIdentity(contact.friend_id!, channelId, contact.platform_user_id)
    setContacts(current => current.map(c => c.platform_user_id === contact.platform_user_id ? { platform_user_id: c.platform_user_id, display_name: c.display_name } : c))
    await refresh()
  }

  return <div>
    <h4>{t('voice.contacts.title')}</h4><p>{t('voice.contacts.intro')}</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="voice-fields"><label>{t('voice.contacts.enrollNameLabel')}<input className="input" value={name} maxLength={128} onChange={e => setName(e.target.value)} /></label></div>
    <Button disabled={busy || !state || !name.trim() || !state.connected || !state.foreground || !!state.pending_enrollment} onClick={() => void run(enrollNew)}>{t('voice.contacts.enrollButton')}</Button>
    {state?.pending_enrollment && <div role="status"><p>{t('voice.contacts.enrolling', { name: state.pending_enrollment.registration.display_name })}</p><Button disabled={busy} onClick={() => void run(() => manage({ action: 'cancel_enrollment', registration_id: state.pending_enrollment!.registration.registration_id }))}>{t('voice.contacts.cancelEnroll')}</Button></div>}
    {state?.unconfirmed_contacts.map(contact => <div className="voice-service-row" key={contact.platform_user_id}><span>{t('voice.contacts.unconfirmedRow', { name: contact.display_name })}</span><Button disabled={busy || !state.connected || !state.foreground || !!state.pending_enrollment} onClick={() => void run(() => manage({ action: 'enroll', platform_user_id: contact.platform_user_id }))}>{t('voice.contacts.reEnroll')}</Button></div>)}
    {contacts.map(contact => {
      const registration = state?.registrations.find(r => r.platform_user_id === contact.platform_user_id && r.status !== 'revoked')
      const revoked = state?.registrations.filter(r => r.platform_user_id === contact.platform_user_id && r.status === 'revoked').slice(-1)[0]
      const friend = friends.find(f => f.id === contact.friend_id)
      return <div className="voice-service-row" key={contact.platform_user_id}><span><strong>{contact.display_name}</strong> · {contact.friend_id ? t('voice.contacts.boundFriend', { name: friend?.display_name ?? contact.friend_id }) : t('voice.contacts.unboundFriend')}<br /><small>{registration?.status === 'active' ? t('voice.contacts.statusActive') : registration?.status === 'pending' ? t('voice.contacts.statusPending') : revoked && !revoked.terminal_cleared ? t('voice.contacts.statusRevoked') : t('voice.contacts.statusNone')}</small></span><div className="voice-actions">
        <Button disabled={busy || !state?.connected || !state.foreground || !!state.pending_enrollment} onClick={() => void run(() => manage({ action: 'enroll', platform_user_id: contact.platform_user_id }))}>{registration?.status === 'active' ? t('voice.contacts.reRecord') : t('voice.contacts.enrollVoiceprint')}</Button>
        {registration && <Button variant="danger" disabled={busy} onClick={() => void run(() => manage({ action: 'delete_registration', registration_id: registration.registration_id }))}>{t('voice.contacts.deleteVoiceprint')}</Button>}
        {contact.friend_id && <Button variant="secondary" disabled={busy} onClick={() => void run(() => unlink(contact))}>{t('voice.contacts.unlinkFriend')}</Button>}
      </div></div>
    })}
    <div className="voice-fields"><label>{t('voice.contacts.bindContactLabel')}<select className="select" value={contactId} onChange={e => setContactId(e.target.value)}><option value="">{t('voice.contacts.selectContact')}</option>{contacts.map(c => <option key={c.platform_user_id} value={c.platform_user_id}>{c.display_name}</option>)}</select></label><label>{t('voice.contacts.existingFriendLabel')}<select className="select" value={friendId} onChange={e => setFriendId(e.target.value)}><option value="">{t('voice.contacts.selectFriend')}</option>{friends.map(f => <option key={f.id} value={f.id}>{f.display_name}</option>)}</select></label></div>
    <Button disabled={busy || !identity || !!selected?.friend_id || !friendId} onClick={() => void run(bindExisting)}>{t('voice.contacts.bindExisting')}</Button>
    <div className="voice-fields"><label>{t('voice.contacts.renameLabel')}<input className="input" value={renameName} maxLength={128} onChange={e => setRenameName(e.target.value)} /></label></div>
    <Button variant="secondary" disabled={busy || !selected || !renameName.trim() || !!state?.pending_enrollment} onClick={() => void run(() => manage({ action: 'rename_contact', platform_user_id: selected!.platform_user_id, display_name: renameName.trim() }))}>{t('voice.contacts.renameButton')}</Button>
    <div className="voice-fields"><label>{t('voice.contacts.templateLabel')}<select className="select" value={templateId} onChange={e => setTemplateId(e.target.value)}><option value="">{t('voice.contacts.selectTemplate')}</option>{templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label></div>
    <Button variant="secondary" disabled={busy || !identity || !!selected?.friend_id || !templateId} onClick={() => void run(createFriend)}>{t('voice.contacts.createAndBind')}</Button>
  </div>
}
