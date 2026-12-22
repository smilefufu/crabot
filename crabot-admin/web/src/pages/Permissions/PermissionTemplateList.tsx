import React, { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { Loading } from '../../components/Common/Loading'
import { Drawer } from '../../components/Common/Drawer'
import { useToast } from '../../contexts/ToastContext'
import { permissionTemplateService } from '../../services/permission-template'
import { PermissionTemplateForm } from './PermissionTemplateForm'
import type { PermissionTemplate } from '../../types'
import { VISIBLE_TOOL_CATEGORIES, TOOL_CATEGORY_LABELS } from '../../types'

export const PermissionTemplateList: React.FC = () => {
  const { t } = useTranslation('social')
  const toast = useToast()
  const [templates, setTemplates] = useState<PermissionTemplate[]>([])
  const [loading, setLoading] = useState(true)

  // Drawer state
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editingTemplate, setEditingTemplate] = useState<PermissionTemplate | undefined>(undefined)

  // Delete confirmation
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const load = useCallback(async () => {
    try {
      setLoading(true)
      const result = await permissionTemplateService.list({ page_size: 100 })
      setTemplates(result.items)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('permissions.list.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [toast, t])

  useEffect(() => {
    load()
  }, [load])

  const openCreate = () => {
    setEditingTemplate(undefined)
    setDrawerOpen(true)
  }

  const openEdit = (t: PermissionTemplate) => {
    setEditingTemplate(t)
    setDrawerOpen(true)
  }

  const handleDrawerSave = () => {
    setDrawerOpen(false)
    load()
  }

  const handleDelete = async (id: string) => {
    setDeleting(true)
    try {
      await permissionTemplateService.delete(id)
      toast.success(t('permissions.list.deleted'))
      setConfirmDeleteId(null)
      await load()
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('permissions.list.deleteFailed')
      if (msg.includes('TEMPLATE_IN_USE') || msg.includes('in use')) {
        toast.error(t('permissions.list.inUse'))
      } else {
        toast.error(msg)
      }
      setConfirmDeleteId(null)
    } finally {
      setDeleting(false)
    }
  }

  const getEnabledCategories = (t: PermissionTemplate): string[] => {
    if (!t.tool_access) return []
    return VISIBLE_TOOL_CATEGORIES
      .filter(cat => t.tool_access[cat])
      .map(cat => TOOL_CATEGORY_LABELS[cat])
  }

  if (loading) {
    return <MainLayout><Loading /></MainLayout>
  }

  return (
    <MainLayout>
      <div style={{ maxWidth: '900px', margin: '0 auto' }}>
        {/* Header */}
        <div style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: '1.5rem',
        }}>
          <h1 style={{ fontSize: '1.5rem', fontWeight: 700 }}>{t('permissions.list.pageTitle')}</h1>
          <Button variant="primary" onClick={openCreate}>{t('permissions.list.createButton')}</Button>
        </div>

        {/* List */}
        {templates.length === 0 ? (
          <Card>
            <div style={{ textAlign: 'center', padding: '3rem', color: 'var(--text-secondary)' }}>
              {t('permissions.list.empty')}
            </div>
          </Card>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            {templates.map(tpl => {
              const enabledCategories = getEnabledCategories(tpl)
              const scopesDisplay = tpl.memory_scopes.length > 0
                ? tpl.memory_scopes.join(', ')
                : t('permissions.list.unlimited')

              return (
                <Card key={tpl.id}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      {/* Name + badges */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.5rem' }}>
                        <span style={{ fontWeight: 600, fontSize: '1rem' }}>{tpl.name}</span>
                        {tpl.is_system && (
                          <span style={{
                            fontSize: '0.75rem',
                            padding: '0.1rem 0.5rem',
                            background: 'rgba(139, 92, 246, 0.15)',
                            color: '#8b5cf6',
                            borderRadius: '4px',
                          }}>
                            {t('permissions.list.systemBadge')}
                          </span>
                        )}
                      </div>

                      {/* Description */}
                      {tpl.description && (
                        <div style={{
                          fontSize: '0.85rem',
                          color: 'var(--text-secondary)',
                          marginBottom: '0.5rem',
                        }}>
                          {tpl.description}
                        </div>
                      )}

                      {/* Tool access tags */}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem', marginBottom: '0.375rem' }}>
                        {enabledCategories.length > 0 ? (
                          enabledCategories.map(label => (
                            <span key={label} style={{
                              fontSize: '0.7rem',
                              padding: '0.125rem 0.4rem',
                              background: 'rgba(59, 130, 246, 0.1)',
                              color: 'var(--primary)',
                              borderRadius: '4px',
                            }}>
                              {label}
                            </span>
                          ))
                        ) : (
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
                            {t('permissions.list.noToolAccess')}
                          </span>
                        )}
                      </div>

                      {/* Storage + Memory summary */}
                      <div style={{ display: 'flex', gap: '1rem', fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
                        {tpl.storage && (
                          <span>{t('permissions.list.fileSummary', { target: 'scope' in tpl.storage ? t('permissions.list.allDirs') : tpl.storage.workspace_path, access: tpl.storage.access })}</span>
                        )}
                        <span>{t('permissions.list.memorySummary', { scopes: scopesDisplay })}</span>
                      </div>
                    </div>

                    {/* Actions */}
                    <div style={{ display: 'flex', gap: '0.5rem', flexShrink: 0, marginLeft: '1rem' }}>
                      <Button
                        variant="secondary"
                        onClick={() => openEdit(tpl)}
                        style={{ fontSize: '0.8rem', padding: '0.3rem 0.75rem' }}
                      >
                        {tpl.is_system ? t('permissions.list.view') : t('permissions.list.edit')}
                      </Button>
                      {!tpl.is_system && (
                        confirmDeleteId === tpl.id ? (
                          <div style={{ display: 'flex', gap: '0.25rem' }}>
                            <Button
                              variant="danger"
                              onClick={() => handleDelete(tpl.id)}
                              disabled={deleting}
                              style={{ fontSize: '0.8rem', padding: '0.3rem 0.75rem' }}
                            >
                              {t('permissions.list.confirm')}
                            </Button>
                            <Button
                              variant="secondary"
                              onClick={() => setConfirmDeleteId(null)}
                              style={{ fontSize: '0.8rem', padding: '0.3rem 0.75rem' }}
                            >
                              {t('permissions.list.cancel')}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            variant="danger"
                            onClick={() => setConfirmDeleteId(tpl.id)}
                            style={{ fontSize: '0.8rem', padding: '0.3rem 0.75rem' }}
                          >
                            {t('permissions.list.delete')}
                          </Button>
                        )
                      )}
                    </div>
                  </div>
                </Card>
              )
            })}
          </div>
        )}
      </div>

      {/* Create / Edit Drawer */}
      <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)} width={480}>
        <PermissionTemplateForm
          template={editingTemplate}
          onSave={handleDrawerSave}
          onCancel={() => setDrawerOpen(false)}
        />
      </Drawer>
    </MainLayout>
  )
}
