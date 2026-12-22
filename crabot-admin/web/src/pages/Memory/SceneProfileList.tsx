import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { Loading } from '../../components/Common/Loading'
import { useToast } from '../../contexts/ToastContext'
import { sceneProfileService, sceneToKey, type SceneProfile } from '../../services/memory'
import { formatDateTime } from '../../utils/format'

type FilterType = '' | 'friend' | 'group_session'
type GovernanceFilter = 'all' | 'missing-content' | 'missing-source' | 'recent-updated' | 'recent-declared'
type GovernanceTagKey = 'missingContent' | 'missingSource' | 'recentUpdated' | 'recentDeclared'

const SCENE_TYPE_COLORS: Record<string, { bg: string; color: string }> = {
  friend: { bg: 'rgba(59, 130, 246, 0.12)', color: '#3b82f6' },
  group_session: { bg: 'rgba(34, 197, 94, 0.12)', color: '#22c55e' },
}

function isRecent(value?: string | null): boolean {
  if (!value) return false
  return Date.now() - new Date(value).getTime() < 7 * 24 * 60 * 60 * 1000
}

function buildGovernanceTags(profile: SceneProfile): GovernanceTagKey[] {
  const tags: GovernanceTagKey[] = []
  if (!profile.content.trim()) tags.push('missingContent')
  if (!profile.source_memory_ids || profile.source_memory_ids.length === 0) tags.push('missingSource')
  if (isRecent(profile.updated_at)) tags.push('recentUpdated')
  if (isRecent(profile.last_declared_at)) tags.push('recentDeclared')
  return tags
}

function matchesGovernanceFilter(profile: SceneProfile, filter: GovernanceFilter): boolean {
  switch (filter) {
    case 'missing-content':
      return !profile.content.trim()
    case 'missing-source':
      return !profile.source_memory_ids || profile.source_memory_ids.length === 0
    case 'recent-updated':
      return isRecent(profile.updated_at)
    case 'recent-declared':
      return isRecent(profile.last_declared_at)
    default:
      return true
  }
}

export const SceneProfileList: React.FC = () => {
  const { t } = useTranslation('memory')
  const toast = useToast()
  const navigate = useNavigate()

  const [profiles, setProfiles] = useState<SceneProfile[]>([])
  const [filter, setFilter] = useState<FilterType>('')
  const [governanceFilter, setGovernanceFilter] = useState<GovernanceFilter>('all')
  const [loading, setLoading] = useState(true)
  const [serviceError, setServiceError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await sceneProfileService.list({
        sceneType: filter || undefined,
      })
      setProfiles(result.profiles)
      setServiceError('')
    } catch (err) {
      const msg = t('common.serviceNotRunning')
      setServiceError(msg)
      toast.error(err instanceof Error ? err.message : msg)
    } finally {
      setLoading(false)
    }
  }, [filter, t, toast])

  useEffect(() => {
    load()
  }, [load])

  const visibleProfiles = useMemo(
    () => profiles.filter((profile) => matchesGovernanceFilter(profile, governanceFilter)),
    [governanceFilter, profiles],
  )

  return (
    <MainLayout>
      <div style={{ marginBottom: '2rem' }}>
        <h1 style={{ fontSize: '2rem', fontWeight: 700, marginBottom: '0.5rem' }}>{t('sceneList.title')}</h1>
        <p style={{ color: 'var(--text-secondary)' }}>{t('sceneList.subtitle')}</p>
      </div>

      {serviceError && (
        <Card>
          <div style={{ color: 'var(--danger)', textAlign: 'center', padding: '2rem' }}>
            <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>⚠️</div>
            <div>{serviceError}</div>
          </div>
        </Card>
      )}

      {!serviceError && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.5rem', flexWrap: 'wrap' }}>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>{t('sceneList.sceneTypeLabel')}</span>
            <select
              value={filter}
              onChange={e => setFilter(e.target.value as FilterType)}
              style={{
                padding: '0.4rem 0.8rem',
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border)',
                borderRadius: '6px',
                color: 'var(--text-primary)',
              }}
            >
              <option value="">{t('common.all')}</option>
              <option value="friend">{t('sceneTypes.friend')}</option>
              <option value="group_session">{t('sceneTypes.group_session')}</option>
            </select>
            <label style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              {t('sceneList.governanceFilter')}
              <select
                aria-label={t('sceneList.governanceFilter')}
                value={governanceFilter}
                onChange={e => setGovernanceFilter(e.target.value as GovernanceFilter)}
                style={{
                  padding: '0.4rem 0.8rem',
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border)',
                  borderRadius: '6px',
                  color: 'var(--text-primary)',
                }}
              >
                <option value="all">{t('sceneList.governance.all')}</option>
                <option value="missing-content">{t('sceneList.governance.missingContent')}</option>
                <option value="missing-source">{t('sceneList.governance.missingSource')}</option>
                <option value="recent-updated">{t('sceneList.governance.recentUpdated')}</option>
                <option value="recent-declared">{t('sceneList.governance.recentDeclared')}</option>
              </select>
            </label>
            <Button variant="secondary" onClick={load}>
              {t('common.refresh')}
            </Button>
          </div>

          <Card>
            {loading ? (
              <Loading />
            ) : visibleProfiles.length === 0 ? (
              <div style={{ color: 'var(--text-secondary)', textAlign: 'center', padding: '2rem' }}>
                {t('sceneList.empty')}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                {visibleProfiles.map(profile => {
                  const key = sceneToKey(profile.scene)
                  const sceneType = profile.scene.type
                  const badgeStyle = SCENE_TYPE_COLORS[sceneType] ?? { bg: 'rgba(0,0,0,0.1)', color: 'var(--text-secondary)' }
                  const lastDeclared = formatDateTime(profile.last_declared_at)
                  const updatedAt = formatDateTime(profile.updated_at)
                  const tags = buildGovernanceTags(profile)

                  return (
                    <div
                      key={key}
                      style={{
                        border: '1px solid var(--border)',
                        borderRadius: '8px',
                        padding: '0.75rem 1rem',
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: '1rem',
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.375rem', flexWrap: 'wrap' }}>
                          <span style={{
                            padding: '0.1rem 0.5rem',
                            borderRadius: '4px',
                            fontSize: '0.75rem',
                            fontWeight: 600,
                            background: badgeStyle.bg,
                            color: badgeStyle.color,
                          }}>
                            {t(`sceneTypes.${sceneType}`, { defaultValue: sceneType })}
                          </span>
                          <span style={{ fontWeight: 500, fontSize: '0.95rem' }}>
                            {profile.label || key}
                          </span>
                        </div>
                        <div
                          style={{
                            color: 'var(--text-secondary)',
                            fontSize: '0.9rem',
                            marginBottom: '0.5rem',
                            whiteSpace: 'pre-wrap',
                            lineHeight: 1.5,
                            display: '-webkit-box',
                            WebkitLineClamp: 3,
                            WebkitBoxOrient: 'vertical',
                            overflow: 'hidden',
                          }}
                        >
                          {profile.content.trim() || t('sceneList.noDescription')}
                        </div>
                        {tags.length > 0 && (
                          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
                            {tags.map(tag => (
                              <span
                                key={tag}
                                style={{
                                  padding: '0.1rem 0.5rem',
                                  borderRadius: '999px',
                                  background: 'var(--bg-secondary)',
                                  fontSize: '0.75rem',
                                }}
                              >
                                {t(`sceneList.tags.${tag}`)}
                              </span>
                            ))}
                          </div>
                        )}
                        <div style={{ display: 'flex', gap: '1.5rem', fontSize: '0.8rem', color: 'var(--text-secondary)', flexWrap: 'wrap' }}>
                          <span>{t('sceneList.updatedAt', { time: updatedAt })}</span>
                          <span>{t('sceneList.lastDeclaredAt', { time: lastDeclared })}</span>
                        </div>
                      </div>
                      <Button
                        variant="secondary"
                        onClick={() => navigate('/memory/scenes/' + encodeURIComponent(key))}
                        style={{ flexShrink: 0, padding: '0.25rem 0.75rem', fontSize: '0.85rem' }}
                      >
                        {t('common.details')}
                      </Button>
                    </div>
                  )
                })}
              </div>
            )}
          </Card>
        </>
      )}
    </MainLayout>
  )
}
