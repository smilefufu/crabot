import { storagePermissionFromFields } from '../../../components/storage-permission-form'
import { StoragePermissionEditor } from '../../../components/StoragePermissionEditor'
import React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../../components/Common/Button'
import { Card } from '../../../components/Common/Card'
import { Input } from '../../../components/Common/Input'
import { Loading } from '../../../components/Common/Loading'
import { parseMemoryScopes, summarizeFriendMemoryScopes } from '../friend-permission-utils'
import { buildMemoryEntriesHref } from '../../Memory/memoryContextQuery'
import { CliAccessEditor } from './CliAccessEditor'
import { TemplateInitButton } from './TemplateInitButton'
import type {
  ChannelIdentity,
  CliAccessConfig,
  DialogObjectFriend,
  FriendPermission,
  PermissionTemplate,
  ToolAccessConfig,
  ToolCategory,
} from '../../../types'
import { VISIBLE_TOOL_CATEGORIES, TOOL_CATEGORY_LABELS, TOOL_ENTRY_EXPLANATIONS } from '../../../types'

const workbenchLinkStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: '0.625rem 0.875rem',
  borderRadius: '10px',
  border: '1px solid var(--border)',
  background: 'var(--bg-secondary)',
  color: 'var(--text-primary)',
  textDecoration: 'none',
  fontSize: '0.875rem',
  fontWeight: 500,
}

const buildSceneProfileHref = (sceneKey: string): string => `/memory/scenes/${encodeURIComponent(sceneKey)}`

interface FriendWorkbenchProps {
  friend: DialogObjectFriend | null
  editName: string
  editPerm: FriendPermission
  savingMetadata: boolean
  friendPermissionLoading: boolean
  friendPermissionSource?: 'independent' | 'template' | 'directory_override' | 'unknown'
  friendPermissionState: 'idle' | 'loading' | 'ready' | 'unavailable'
  friendPermissionUnavailableMessage: string | null
  savingPermissions: boolean
  friendToolAccess: ToolAccessConfig
  friendCliAccess: CliAccessConfig
  friendStorageEnabled: boolean
  friendStorageAll?: boolean
  friendStoragePath: string
  friendStorageAccess: 'read' | 'readwrite'
  friendMemoryMode: 'empty' | 'custom'
  friendMemoryScopesInput: string
  confirmUnlinkKey: string | null
  unlinkingIdentity: boolean
  availableTemplates: readonly PermissionTemplate[]
  onEditNameChange: (value: string) => void
  onEditPermChange: (value: FriendPermission) => void
  onSaveMetadata: () => void
  onFriendToolAccessChange: (category: ToolCategory, checked: boolean) => void
  onFriendCliAccessChange: (next: CliAccessConfig) => void
  onFriendStorageEnabledChange: (enabled: boolean) => void
  onFriendStorageAllChange?: (all: boolean) => void
  onFriendStoragePathChange: (value: string) => void
  onFriendStorageAccessChange: (value: 'read' | 'readwrite') => void
  onFriendMemoryModeChange: (value: 'empty' | 'custom') => void
  onFriendMemoryScopesInputChange: (value: string) => void
  onSavePermissions: () => void
  onResetPermissions?: () => void
  onOpenBindDrawer: () => void
  onRequestUnlink: (key: string) => void
  onCancelUnlink: () => void
  onConfirmUnlink: (identity: ChannelIdentity) => void
  onInitializeFromTemplate: (tpl: PermissionTemplate) => void
}

const PermissionSwitchRow: React.FC<{
  label: string
  category: ToolCategory
  checked: boolean
  onChange: (cat: ToolCategory, checked: boolean) => void
}> = ({ label, category, checked, onChange }) => {
  const { t } = useTranslation('social')
  return (
    <label className="session-permission-switch-row" title={category in TOOL_ENTRY_EXPLANATIONS ? TOOL_ENTRY_EXPLANATIONS[category as keyof typeof TOOL_ENTRY_EXPLANATIONS] : undefined}>
      <span className="session-permission-switch-value">
        <span>{label}</span>
        <span>{checked ? t('friend.switchOn') : t('friend.switchOff')}</span>
      </span>
      <span className="toggle-switch">
        <input
          aria-label={label}
          type="checkbox"
          checked={checked}
          onChange={(event) => onChange(category, event.target.checked)}
        />
        <span className="toggle-track" />
      </span>
    </label>
  )
}

export const FriendWorkbench: React.FC<FriendWorkbenchProps> = ({
  friend,
  editName,
  editPerm,
  savingMetadata,
  friendPermissionLoading,
  friendPermissionState,
  friendPermissionSource,
  friendPermissionUnavailableMessage,
  savingPermissions,
  friendToolAccess,
  friendCliAccess,
  friendStorageEnabled,
  friendStorageAll = false,
  friendStoragePath,
  friendStorageAccess,
  friendMemoryMode,
  friendMemoryScopesInput,
  confirmUnlinkKey,
  unlinkingIdentity,
  availableTemplates,
  onEditNameChange,
  onEditPermChange,
  onSaveMetadata,
  onFriendToolAccessChange,
  onFriendCliAccessChange,
  onFriendStorageEnabledChange,
  onFriendStorageAllChange,
  onFriendStoragePathChange,
  onFriendStorageAccessChange,
  onFriendMemoryModeChange,
  onFriendMemoryScopesInputChange,
  onSavePermissions,
  onResetPermissions,
  onOpenBindDrawer,
  onRequestUnlink,
  onCancelUnlink,
  onConfirmUnlink,
  onInitializeFromTemplate,
}) => {
  const { t } = useTranslation('social')

  if (!friend) {
    return (
      <Card title={t('friend.cardTitle')}>
        <div style={{ color: 'var(--text-secondary)' }}>{t('friend.selectPrompt')}</div>
      </Card>
    )
  }

  const friendSceneHref = buildSceneProfileHref(`friend:${friend.id}`)
  const friendMemoryHref = buildMemoryEntriesHref({
    friendId: friend.id,
    contextLabel: friend.display_name,
  })
  const isLockedMaster = friend.permission === 'master'
  const canEditPermissions = friendPermissionState === 'ready'
  const hasChanges = editName !== friend.display_name
    || editPerm !== friend.permission
  const parsedMemoryScopes = parseMemoryScopes(friendMemoryScopesInput)
  const memorySummary = summarizeFriendMemoryScopes(friend.id, friendMemoryMode === 'empty' ? [] : parsedMemoryScopes)

  return (
    <Card title={t('friend.cardTitle')}>
      <div style={{ display: 'grid', gap: '1rem' }}>
        <div style={{ display: 'grid', gap: '0.75rem' }}>
          <Input
            label={t('friend.displayNameLabel')}
            aria-label={t('friend.displayNameLabel')}
            value={editName}
            onChange={(event) => onEditNameChange(event.target.value)}
          />
          <label style={{ display: 'grid', gap: '0.35rem' }}>
            <span style={{ fontSize: '0.875rem', fontWeight: 500 }}>{t('friend.permissionLabel')}</span>
            <select
              aria-label={t('friend.permissionLabel')}
              value={editPerm}
              onChange={(event) => onEditPermChange(event.target.value as FriendPermission)}
              disabled={isLockedMaster}
              className="select"
            >
              <option value="normal">{t('friend.permNormal')}</option>
              <option value="master">{t('friend.permMaster')}</option>
            </select>
          </label>
          <div style={{ display: 'flex', gap: '1rem', fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
            <span>{t('friend.statusLabel', { status: friend.status === 'active' ? t('friend.statusActive') : t('friend.statusInactive') })}</span>
            <span>{t('friend.permissionLevel', { level: friend.permission })}</span>
          </div>
          <Button
            variant="primary"
            onClick={onSaveMetadata}
            disabled={savingMetadata || !editName.trim() || !hasChanges}
          >
            {savingMetadata ? t('friend.saving') : t('friend.saveMetadata')}
          </Button>
        </div>

        <div className="dialog-object-permission-panel">
          <div style={{ display: 'grid', gap: '0.35rem' }}>
            <strong>{t('friend.permissionTitle')}</strong>
            <p>{t('friend.permissionDesc')}</p>
            <div style={{ color: 'var(--text-secondary)', fontSize: '0.875rem' }}>
              {friendPermissionSource === 'independent' ? t('friend.sourceIndependent') : friendPermissionSource === 'directory_override' ? t('friend.sourceDirectoryOverride') : friendPermissionSource === 'template' ? t('friend.sourceTemplate') : t('friend.sourceLoading')}{t('friend.sourceCapSuffix')}
            </div>
          </div>

          {isLockedMaster ? (
            <div className="dialog-object-permission-readonly">
              {t('friend.masterLocked')}
            </div>
          ) : friendPermissionLoading || friendPermissionState === 'loading' ? (
            <Loading />
          ) : !canEditPermissions ? (
            <div className="dialog-object-permission-readonly">
              {friendPermissionUnavailableMessage ?? t('friend.permissionUnavailable')}
            </div>
          ) : (
            <div style={{ display: 'grid', gap: '1rem' }}>
              <div className="session-modal-section">
                <TemplateInitButton
                  templates={availableTemplates}
                  onInitialize={onInitializeFromTemplate}
                />
                {onResetPermissions && <Button variant="secondary" disabled={savingPermissions} onClick={onResetPermissions}>{t('friend.resetToTemplate')}</Button>}
              </div>

              <div className="session-modal-section">
                <div style={{ fontWeight: 600 }}>{t('friend.toolAccessTitle')}</div>
                <div className="session-permission-switch-list">
                  {VISIBLE_TOOL_CATEGORIES.filter((category) => category !== 'desktop').map((category) => (
                    <PermissionSwitchRow
                      key={category}
                      label={TOOL_CATEGORY_LABELS[category]}
                      category={category}
                      checked={friendToolAccess[category]}
                      onChange={onFriendToolAccessChange}
                    />
                  ))}
                </div>
              </div>

              <div className="session-modal-section">
                <div style={{ fontWeight: 600 }}>{t('friend.cliAccessTitle')}</div>
                <CliAccessEditor
                  value={friendCliAccess}
                  onChange={onFriendCliAccessChange}
                />
              </div>

              <div className="session-modal-section">
                <div style={{ fontWeight: 600 }}>{t('friend.storageTitle')}</div>
                <StoragePermissionEditor value={storagePermissionFromFields(friendStorageEnabled, friendStorageAll, friendStoragePath, friendStorageAccess)}
                  onChange={storage => { onFriendStorageEnabledChange(!!storage); onFriendStorageAllChange?.(!!storage && 'scope' in storage); if (storage) { onFriendStorageAccessChange(storage.access); if ('workspace_path' in storage) onFriendStoragePathChange(storage.workspace_path) } }} />
              </div>

              <div className="session-modal-section">
                <div style={{ fontWeight: 600 }}>{t('friend.memoryScopesTitle')}</div>
                <small>{t('friend.memoryScopesDisclaimer')}</small>
                <div className="session-segmented-control" role="radiogroup" aria-label={t('friend.memoryModeAria')}>
                  <label className={`session-segmented-option ${friendMemoryMode === 'empty' ? 'session-segmented-option--active' : ''}`}>
                    <input
                      aria-label={t('friend.memoryModeEmpty')}
                      type="radio"
                      name="friend-memory-mode"
                      checked={friendMemoryMode === 'empty'}
                      onChange={() => onFriendMemoryModeChange('empty')}
                    />
                    <span>{t('friend.memoryModeEmpty')}</span>
                  </label>
                  <label className={`session-segmented-option ${friendMemoryMode === 'custom' ? 'session-segmented-option--active' : ''}`}>
                    <input
                      aria-label={t('friend.memoryModeCustom')}
                      type="radio"
                      name="friend-memory-mode"
                      checked={friendMemoryMode === 'custom'}
                      onChange={() => onFriendMemoryModeChange('custom')}
                    />
                    <span>{t('friend.memoryModeCustom')}</span>
                  </label>
                </div>

                {friendMemoryMode === 'custom' && (
                  <label style={{ display: 'grid', gap: '0.35rem' }}>
                    <span style={{ fontSize: '0.875rem', fontWeight: 500 }}>{t('friend.memoryScopeIdsLabel')}</span>
                    <textarea
                      aria-label={t('friend.memoryScopeIdsLabel')}
                      className="textarea"
                      value={friendMemoryScopesInput}
                      onChange={(event) => onFriendMemoryScopesInputChange(event.target.value)}
                      placeholder={t('friend.memoryScopeIdsPlaceholder')}
                    />
                    <span className="form-help">{t('friend.memoryScopeIdsHelp')}</span>
                  </label>
                )}

                <div className="session-inline-summary">
                  {t('friend.memoryEffectiveLabel')}
                  {' '}
                  {memorySummary}
                </div>
              </div>

              <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                <Button
                  variant="primary"
                  onClick={onSavePermissions}
                  disabled={savingPermissions || friendPermissionLoading}
                >
                  {savingPermissions ? t('friend.saving') : t('friend.savePermissions')}
                </Button>
              </div>
            </div>
          )}
        </div>

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
            <strong>{t('friend.identitiesTitle')}</strong>
            <Button variant="secondary" onClick={onOpenBindDrawer}>{t('friend.bindNewIdentity')}</Button>
          </div>
          {friend.identities.length === 0 ? (
            <div style={{ color: 'var(--text-secondary)' }}>{t('friend.noIdentities')}</div>
          ) : (
            <div style={{ display: 'grid', gap: '0.75rem' }}>
              {friend.identities.map((identity) => {
                const key = `${identity.channel_id}:${identity.platform_user_id}`
                return (
                  <div
                    key={key}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '0.75rem',
                      borderRadius: '10px',
                      background: 'var(--bg-secondary)',
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600 }}>{identity.platform_display_name}</div>
                      <div style={{ fontSize: '0.8125rem', color: 'var(--text-secondary)' }}>
                        {identity.channel_id} / {identity.platform_user_id}
                      </div>
                    </div>
                    {confirmUnlinkKey === key ? (
                      <div style={{ display: 'flex', gap: '0.5rem' }}>
                        <Button
                          variant="danger"
                          onClick={() => onConfirmUnlink(identity)}
                          disabled={unlinkingIdentity}
                        >
                          {t('friend.confirmUnlink')}
                        </Button>
                        <Button variant="secondary" onClick={onCancelUnlink}>
                          {t('friend.cancel')}
                        </Button>
                      </div>
                    ) : (
                      <Button variant="danger" onClick={() => onRequestUnlink(key)}>
                        {t('friend.unlink')}
                      </Button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div style={{ display: 'grid', gap: '0.75rem' }}>
          <strong>{t('friend.sceneMemoryTitle')}</strong>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <a
              href={friendSceneHref}
              aria-label={t('friend.openSceneProfile')}
              style={workbenchLinkStyle}
            >
              {t('friend.openSceneProfile')}
            </a>
            <a
              href={friendMemoryHref}
              aria-label={t('friend.viewMemory')}
              style={workbenchLinkStyle}
            >
              {t('friend.viewMemory')}
            </a>
          </div>
          <div style={{ color: 'var(--text-secondary)', fontSize: '0.875rem' }}>
            {t('friend.sceneMemoryHint')}
          </div>
        </div>

        <div style={{ color: 'var(--text-secondary)' }}>
          {t('friend.footerHint')}
        </div>
      </div>
    </Card>
  )
}
