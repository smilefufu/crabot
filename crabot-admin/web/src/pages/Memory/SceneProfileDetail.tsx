import React, { useCallback, useEffect, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { Loading } from '../../components/Common/Loading'
import { ConfirmModal } from '../../components/Common/ConfirmModal'
import { useToast } from '../../contexts/ToastContext'
import {
  defaultSceneProfileLabel,
  parseSceneKey,
  sceneProfileService,
  type SceneProfile,
} from '../../services/memory'
import { memoryV2Service, type MemoryEntryV2 } from '../../services/memoryV2'
import { formatDateTime } from '../../utils/format'
import { buildMemoryEntriesHref } from './memoryContextQuery'

const SCENE_TYPE_COLORS: Record<string, { bg: string; color: string }> = {
  friend: { bg: 'rgba(59, 130, 246, 0.12)', color: '#3b82f6' },
  group_session: { bg: 'rgba(34, 197, 94, 0.12)', color: '#22c55e' },
  global: { bg: 'rgba(168, 85, 247, 0.12)', color: '#a855f7' },
}

const inputStyle: React.CSSProperties = {
  padding: '0.4rem 0.8rem',
  background: 'var(--bg-secondary)',
  border: '1px solid var(--border)',
  borderRadius: '6px',
  color: 'var(--text-primary)',
  width: '100%',
  boxSizing: 'border-box',
}

type DetailMode = 'view' | 'edit'

type SceneProfileDraft = {
  label: string
  content: string
}

const EMPTY_DRAFT: SceneProfileDraft = {
  label: '',
  content: '',
}

function toDraft(profile: SceneProfile): SceneProfileDraft {
  return {
    label: profile.label,
    content: profile.content,
  }
}

function renderDocumentValue(value: string, emptyText: string) {
  if (!value.trim()) {
    return <div style={{ color: 'var(--text-secondary)' }}>{emptyText}</div>
  }

  return <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>{value}</div>
}

export const SceneProfileDetail: React.FC = () => {
  const { t } = useTranslation('memory')
  const { key = '' } = useParams<{ key: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const toast = useToast()
  const contextLabel = new URLSearchParams(location.search).get('context_label')?.trim() || ''

  const [profile, setProfile] = useState<SceneProfile | null | undefined>(undefined)
  const [profileExists, setProfileExists] = useState(false)
  const [serviceError, setServiceError] = useState('')
  const [mode, setMode] = useState<DetailMode>('view')
  const [draft, setDraft] = useState<SceneProfileDraft>(EMPTY_DRAFT)
  const [validationError, setValidationError] = useState('')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [sourceMemories, setSourceMemories] = useState<MemoryEntryV2[]>([])

  const buildDraftProfile = useCallback((): SceneProfile => {
    const scene = parseSceneKey(key)
    const now = new Date().toISOString()
    return {
      scene,
      label: contextLabel || defaultSceneProfileLabel(scene),
      content: '',
      source_memory_ids: [],
      created_at: now,
      updated_at: now,
      last_declared_at: null,
    }
  }, [contextLabel, key])

  const load = useCallback(async () => {
    let draftProfile: SceneProfile
    try {
      draftProfile = buildDraftProfile()
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('sceneDetail.invalidKey')
      setProfile(null)
      setProfileExists(false)
      setServiceError(msg)
      return
    }

    try {
      const result = await sceneProfileService.get(key)
      const nextProfile = result.profile ?? draftProfile
      setProfile(nextProfile)
      setProfileExists(result.profile != null)
      setDraft(toDraft(nextProfile))
      setValidationError('')
      setMode('view')
      setServiceError('')
    } catch (err) {
      const msg = t('common.serviceNotRunning')
      setProfile(null)
      setProfileExists(false)
      setServiceError(msg)
      toast.error(err instanceof Error ? err.message : msg)
    }
  }, [buildDraftProfile, key, t, toast])

  useEffect(() => {
    load()
  }, [load])

  const enterEditMode = useCallback(() => {
    if (profile) {
      setDraft(toDraft(profile))
    }
    setValidationError('')
    setMode('edit')
  }, [profile])

  const exitEditMode = useCallback(() => {
    if (profile) {
      setDraft(toDraft(profile))
    }
    setValidationError('')
    setMode('view')
  }, [profile])

  const updateDraft = useCallback(
    (field: keyof SceneProfileDraft, value: string) => {
      setValidationError('')
      setDraft((prev) => ({ ...prev, [field]: value }))
    },
    [],
  )

  const handleSave = useCallback(async () => {
    const normalizedDraft: SceneProfileDraft = {
      label: draft.label.trim(),
      content: draft.content.trim(),
    }

    if (!normalizedDraft.content) {
      const message = t('sceneDetail.contentRequired')
      setValidationError(message)
      toast.error(message)
      return
    }

    setValidationError('')
    setSaving(true)
    try {
      const result = await sceneProfileService.patch(key, normalizedDraft)
      setProfile(result.profile)
      setProfileExists(true)
      setDraft(toDraft(result.profile))
      setValidationError('')
      setMode('view')
      toast.success(profileExists ? t('sceneDetail.saved') : t('sceneDetail.created'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('sceneDetail.saveFailed'))
    } finally {
      setSaving(false)
    }
  }, [draft, key, profileExists, t, toast])

  useEffect(() => {
    let cancelled = false
    const sourceMemoryIds = profile?.source_memory_ids ?? []

    const loadSourceMemories = async () => {
      if (!profileExists || sourceMemoryIds.length === 0) {
        setSourceMemories([])
        return
      }

      try {
        const uniqueIds = [...new Set(sourceMemoryIds)]
        const items = await Promise.all(
          uniqueIds.map(async (id) => {
            try {
              return await memoryV2Service.getEntry(id)
            } catch {
              return null
            }
          }),
        )

        if (!cancelled) {
          setSourceMemories(items.filter((item): item is MemoryEntryV2 => item !== null))
        }
      } catch (err) {
        if (!cancelled) {
          toast.error(err instanceof Error ? err.message : t('sceneDetail.loadSourcesFailed'))
          setSourceMemories([])
        }
      }
    }

    loadSourceMemories()
    return () => {
      cancelled = true
    }
  }, [profile?.source_memory_ids, profileExists, t, toast])

  const handleDelete = useCallback(async () => {
    if (!profileExists) {
      setConfirmOpen(false)
      return
    }
    setDeleting(true)
    try {
      await sceneProfileService.delete(key)
      toast.success(t('sceneDetail.deleted'))
      navigate('/memory/scenes')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('sceneDetail.deleteFailed'))
      setDeleting(false)
    }
  }, [key, navigate, profileExists, t, toast])

  if (profile === undefined) {
    return (
      <MainLayout>
        <Loading />
      </MainLayout>
    )
  }

  if (serviceError) {
    return (
      <MainLayout>
        <div style={{ marginBottom: '2rem' }}>
          <h1 style={{ fontSize: '2rem', fontWeight: 700, marginBottom: '0.5rem' }}>{t('sceneDetail.title')}</h1>
        </div>
        <Card>
          <div style={{ color: 'var(--danger)', textAlign: 'center', padding: '2rem' }}>
            <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>⚠️</div>
            <div>{serviceError}</div>
          </div>
        </Card>
      </MainLayout>
    )
  }

  if (profile === null) {
    return (
      <MainLayout>
        <Card>
          <div style={{ color: 'var(--text-secondary)' }}>{t('sceneDetail.parseError')}</div>
        </Card>
      </MainLayout>
    )
  }

  const activeProfile = profile
  const sceneType = activeProfile.scene.type
  const badgeStyle = SCENE_TYPE_COLORS[sceneType] ?? {
    bg: 'rgba(0,0,0,0.1)',
    color: 'var(--text-secondary)',
  }

  return (
    <MainLayout>
      <div style={{ marginBottom: '2rem' }}>
        <h1 style={{ fontSize: '2rem', fontWeight: 700, marginBottom: '0.5rem' }}>{t('sceneDetail.title')}</h1>
        <p style={{ color: 'var(--text-secondary)' }}>{activeProfile.label || key}</p>
      </div>

      <Card>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '1.25rem', flexWrap: 'wrap' }}>
          <Button variant="secondary" onClick={() => navigate('/memory/scenes')}>
            {t('common.back')}
          </Button>
          <span
            style={{
              padding: '0.1rem 0.5rem',
              borderRadius: '4px',
              fontSize: '0.75rem',
              fontWeight: 600,
              background: badgeStyle.bg,
              color: badgeStyle.color,
            }}
          >
            {t(`sceneTypes.${sceneType}`, { defaultValue: sceneType })}
          </span>
        </div>

        <div style={{ marginBottom: '0.75rem' }}>
          <div style={{ fontSize: '0.95rem', fontWeight: 600, marginBottom: '0.35rem' }}>
            {t('sceneDetail.introTitle')}
          </div>
          <div style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
            {t('sceneDetail.introSubtitle')}
          </div>
        </div>

        {contextLabel && (
          <div
            style={{
              marginBottom: '0.75rem',
              padding: '0.75rem 1rem',
              borderRadius: '8px',
              background: 'var(--bg-secondary)',
              color: 'var(--text-secondary)',
            }}
          >
            {t('sceneDetail.contextBanner', { label: contextLabel })}
          </div>
        )}

        <div style={{ marginBottom: '0.75rem' }}>
          <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{t('sceneDetail.rawScene')}</span>
          <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginLeft: '0.5rem', fontFamily: 'var(--font-mono)' }}>
            {JSON.stringify(activeProfile.scene)}
          </span>
        </div>

        <div style={{ display: 'flex', gap: '1.5rem', fontSize: '0.85rem', color: 'var(--text-secondary)', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
          {profileExists ? (
            <>
              <span>{t('sceneDetail.createdAt', { time: formatDateTime(activeProfile.created_at) })}</span>
              <span>{t('sceneDetail.updatedAt', { time: formatDateTime(activeProfile.updated_at) })}</span>
              {activeProfile.last_declared_at && (
                <span>{t('sceneDetail.lastDeclaredAt', { time: formatDateTime(activeProfile.last_declared_at) })}</span>
              )}
            </>
          ) : (
            <span>{t('sceneDetail.notCreatedStatus')}</span>
          )}
        </div>

        <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
          {t('sceneDetail.sourceMemoryIds', {
            value:
              profileExists && activeProfile.source_memory_ids && activeProfile.source_memory_ids.length > 0
                ? activeProfile.source_memory_ids.join(t('common.listSeparator'))
                : profileExists
                  ? '—'
                  : t('sceneDetail.notCreated'),
          })}
        </div>

        <div style={{ marginTop: '1rem' }}>
          <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '0.5rem' }}>{t('sceneDetail.sourceLongTermTitle')}</div>
          {sourceMemories.length === 0 ? (
            <div style={{ color: 'var(--text-secondary)' }}>{t('sceneDetail.noSourceMemories')}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              {sourceMemories.map((memory) => (
                <Link
                  key={memory.id}
                  to={buildMemoryEntriesHref({ tab: 'long', mode: 'search', memoryId: memory.id })}
                  style={{ color: 'var(--primary)' }}
                >
                  {memory.brief}
                </Link>
              ))}
            </div>
          )}
        </div>
      </Card>

      {mode === 'view' ? (
        <>
          {profileExists ? (
            <Card title={t('sceneDetail.currentContentTitle')}>
              <div style={{ display: 'grid', gap: '1rem' }}>
                <div>
                  <div style={{ fontWeight: 600, marginBottom: '0.35rem' }}>{t('sceneDetail.labelField')}</div>
                  {renderDocumentValue(activeProfile.label, t('sceneDetail.noLabel'))}
                </div>
                <div>
                  <div style={{ fontWeight: 600, marginBottom: '0.35rem' }}>{t('sceneDetail.contentField')}</div>
                  {renderDocumentValue(activeProfile.content, t('sceneDetail.noContent'))}
                </div>
              </div>
            </Card>
          ) : (
            <Card title={t('sceneDetail.createHintTitle')}>
              <div style={{ display: 'grid', gap: '0.65rem' }}>
                <div style={{ color: 'var(--text-secondary)' }}>
                  {t('sceneDetail.createHint1')}
                </div>
                <div style={{ color: 'var(--text-secondary)' }}>{t('sceneDetail.createHint2')}</div>
              </div>
            </Card>
          )}

          <div style={{ display: 'flex', gap: '1rem', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}>
            <Button variant="primary" onClick={enterEditMode}>
              {profileExists ? t('sceneDetail.editProfile') : t('sceneDetail.createProfile')}
            </Button>
            {profileExists ? (
              <Button variant="danger" onClick={() => setConfirmOpen(true)}>
                {t('sceneDetail.deleteProfile')}
              </Button>
            ) : (
              <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                {t('sceneDetail.noDeleteNeeded')}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <Card>
            <div style={{ color: 'var(--text-secondary)' }}>
              {t('sceneDetail.editingNotice')}
            </div>
          </Card>

          {validationError && (
            <Card>
              <div style={{ color: 'var(--danger)' }}>{validationError}</div>
            </Card>
          )}

          <div style={{ marginTop: '1.5rem', marginBottom: '1.5rem' }}>
            <label htmlFor="scene-profile-label" style={{ display: 'block', fontWeight: 500, marginBottom: '0.5rem', fontSize: '0.9rem' }}>
              {t('sceneDetail.labelInputLabel')}
            </label>
            <input
              id="scene-profile-label"
              aria-label={t('sceneDetail.labelInputLabel')}
              value={draft.label}
              onChange={(event) => updateDraft('label', event.target.value)}
              placeholder={t('sceneDetail.labelPlaceholder')}
              style={inputStyle}
            />
          </div>

          <div style={{ marginBottom: '1.5rem' }}>
            <label htmlFor="scene-profile-content" style={{ display: 'block', fontWeight: 500, marginBottom: '0.5rem', fontSize: '0.9rem' }}>
              {t('sceneDetail.contentInputLabel')}
            </label>
            <textarea
              id="scene-profile-content"
              aria-label={t('sceneDetail.contentInputLabel')}
              value={draft.content}
              onChange={(event) => updateDraft('content', event.target.value)}
              placeholder={t('sceneDetail.contentPlaceholder')}
              rows={12}
              style={{ ...inputStyle, resize: 'vertical' }}
            />
          </div>

          <div style={{ display: 'flex', gap: '1rem', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <Button variant="primary" onClick={handleSave} disabled={saving}>
                {saving
                  ? (profileExists ? t('common.savingDots') : t('sceneDetail.creatingDots'))
                  : (profileExists ? t('common.save') : t('sceneDetail.createProfile'))}
              </Button>
              <Button variant="secondary" onClick={exitEditMode} disabled={saving}>
                {t('common.cancel')}
              </Button>
            </div>
            {profileExists ? (
              <Button variant="danger" onClick={() => setConfirmOpen(true)}>
                {t('sceneDetail.deleteProfile')}
              </Button>
            ) : (
              <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                {t('sceneDetail.noDeleteNeeded')}
              </div>
            )}
          </div>
        </>
      )}

      <ConfirmModal
        open={confirmOpen}
        title={t('sceneDetail.confirmDeleteTitle')}
        message={t('sceneDetail.confirmDeleteMessage')}
        confirmText={t('common.delete')}
        confirmVariant="danger"
        loading={deleting}
        onConfirm={handleDelete}
        onCancel={() => setConfirmOpen(false)}
      />
    </MainLayout>
  )
}
