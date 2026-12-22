import { storagePermissionFromFields } from '../../components/storage-permission-form'
import { StoragePermissionEditor } from '../../components/StoragePermissionEditor'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../components/Common/Button'
import { Drawer } from '../../components/Common/Drawer'
import { Input } from '../../components/Common/Input'
import { Select } from '../../components/Common/Select'
import { Loading } from '../../components/Common/Loading'
import { MainLayout } from '../../components/Layout/MainLayout'
import { useToast } from '../../contexts/ToastContext'
import { useDialogApplications } from '../../contexts/DialogApplicationsContext'
import { dialogObjectsService } from '../../services/dialog-objects'
import { friendService } from '../../services/friend'
import { permissionTemplateService } from '../../services/permission-template'
import { sessionService, type GroupSessionPermissionConfig } from '../../services/session'
import { ApplicationQueueModal } from './components/ApplicationQueueModal'
import { CliAccessEditor } from './components/CliAccessEditor'
import { DialogDomain, DomainNav } from './components/DomainNav'
import { FriendWorkbench } from './components/FriendWorkbench'
import { GroupWorkbench } from './components/GroupWorkbench'
import {
  buildExplicitFriendPermissionConfig,
  parseMemoryScopes,
  summarizeFriendMemoryScopes,
} from './friend-permission-utils'
import { ObjectList, dialogObjectSelectionId } from './components/ObjectList'
import { buildGroupPermissionOverrides, resolveGroupPermissions } from './group-permission-utils'
import { PrivatePoolWorkbench } from './components/PrivatePoolWorkbench'
import type {
  DialogObjectApplication,
  ChannelIdentity,
  CliAccessConfig,
  DialogObjectFriend,
  DialogObjectGroupEntry,
  DialogObjectPrivatePoolEntry,
  Friend,
  FriendPermission,
  PermissionTemplate,
  ToolAccessConfig,
  ToolCategory,
} from '../../types'
import { createCliAccessConfig, VISIBLE_TOOL_CATEGORIES, TOOL_CATEGORY_LABELS, TOOL_ENTRY_EXPLANATIONS } from '../../types'

type QueueTarget = { id: string; channel_id: string; title: string }
type QueueTargetKind = 'privatePool' | 'application'
type FriendPermissionState = 'idle' | 'loading' | 'ready' | 'unavailable'

const DEFAULT_STORAGE_PATH = '/workspace'

function buildToolAccess(defaultValue: boolean): ToolAccessConfig {
  return {
    memory: defaultValue,
    messaging: defaultValue,
    task: defaultValue,
    mcp_skill: defaultValue,
    file_io: defaultValue,
    browser: defaultValue,
    shell: defaultValue,
    remote_exec: defaultValue,
    desktop: defaultValue,
  }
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

export const DialogObjectsPage: React.FC = () => {
  const { t } = useTranslation('social')
  const { success, error: notifyError } = useToast()
  const { refresh: refreshApplicationCount } = useDialogApplications()
  const [loading, setLoading] = useState(true)
  const [refreshKey, setRefreshKey] = useState(0)
  const [search, setSearch] = useState('')
  const [domain, setDomain] = useState<DialogDomain>('friends')

  const [friends, setFriends] = useState<DialogObjectFriend[]>([])
  const [privatePool, setPrivatePool] = useState<DialogObjectPrivatePoolEntry[]>([])
  const [groups, setGroups] = useState<DialogObjectGroupEntry[]>([])
  const [applications, setApplications] = useState<DialogObjectApplication[]>([])
  const [friendOptions, setFriendOptions] = useState<Friend[]>([])
  const [permissionTemplates, setPermissionTemplates] = useState<PermissionTemplate[]>([])

  const [selectedIds, setSelectedIds] = useState<Record<DialogDomain, string | null>>({
    friends: null,
    privatePool: null,
    groups: null,
  })

  const [applicationQueueOpen, setApplicationQueueOpen] = useState(false)
  const [selectedApplicationId, setSelectedApplicationId] = useState<string | null>(null)

  const [createTarget, setCreateTarget] = useState<QueueTarget | null>(null)
  const [createTargetKind, setCreateTargetKind] = useState<QueueTargetKind>('privatePool')
  const [createName, setCreateName] = useState('')
  const [assignTarget, setAssignTarget] = useState<QueueTarget | null>(null)
  const [assignTargetKind, setAssignTargetKind] = useState<QueueTargetKind>('privatePool')
  const [assignFriendId, setAssignFriendId] = useState('')
  const [actionLoading, setActionLoading] = useState(false)

  const [editName, setEditName] = useState('')
  const [editPerm, setEditPerm] = useState<FriendPermission>('normal')
  const [savingFriendMetadata, setSavingFriendMetadata] = useState(false)
  const [friendPermissionLoading, setFriendPermissionLoading] = useState(false)
  const [friendPermissionSource, setFriendPermissionSource] = useState<'independent' | 'template' | 'directory_override' | 'unknown'>('unknown')
  const [friendPermissionState, setFriendPermissionState] = useState<FriendPermissionState>('idle')
  const [friendPermissionUnavailableMessage, setFriendPermissionUnavailableMessage] = useState<string | null>(null)
  const [savingFriendPermissions, setSavingFriendPermissions] = useState(false)
  const [friendToolAccess, setFriendToolAccess] = useState<ToolAccessConfig>(() => buildToolAccess(false))
  const [friendCliAccess, setFriendCliAccess] = useState<CliAccessConfig>(() => createCliAccessConfig('none'))
  const [friendStorageEnabled, setFriendStorageEnabled] = useState(false)
  const [friendStorageAll, setFriendStorageAll] = useState(false)
  const [friendStoragePath, setFriendStoragePath] = useState('')
  const [friendStorageAccess, setFriendStorageAccess] = useState<'read' | 'readwrite'>('read')
  const [friendMemoryMode, setFriendMemoryMode] = useState<'empty' | 'custom'>('empty')
  const [friendMemoryScopesInput, setFriendMemoryScopesInput] = useState('')
  const [showBindDrawer, setShowBindDrawer] = useState(false)
  const [bindChannelId, setBindChannelId] = useState('')
  const [bindPlatformUserId, setBindPlatformUserId] = useState('')
  const [bindDisplayName, setBindDisplayName] = useState('')
  const [bindingIdentity, setBindingIdentity] = useState(false)
  const [confirmUnlinkKey, setConfirmUnlinkKey] = useState<string | null>(null)
  const [unlinkingIdentity, setUnlinkingIdentity] = useState(false)
  const [editingGroup, setEditingGroup] = useState<DialogObjectGroupEntry | null>(null)
  const [groupConfigLoading, setGroupConfigLoading] = useState(false)
  const [groupTemplate, setGroupTemplate] = useState<PermissionTemplate | null>(null)
  const [groupConfig, setGroupConfig] = useState<GroupSessionPermissionConfig | null>(null)
  const groupConfigRequest = useRef(0)
  const [groupSaving, setGroupSaving] = useState(false)
  const [groupToolAccess, setGroupToolAccess] = useState<ToolAccessConfig>(() => buildToolAccess(false))
  const [groupCliAccess, setGroupCliAccess] = useState<CliAccessConfig>(() => createCliAccessConfig('none'))
  const [groupStorageEnabled, setGroupStorageEnabled] = useState(false)
  const [groupStorageAll, setGroupStorageAll] = useState(false)
  const [groupStoragePath, setGroupStoragePath] = useState('')
  const [groupStorageAccess, setGroupStorageAccess] = useState<'read' | 'readwrite'>('read')
  const [groupMemoryMode, setGroupMemoryMode] = useState<'session' | 'custom'>('session')
  const [groupMemoryScopesInput, setGroupMemoryScopesInput] = useState('')
  const initialLoadDone = useRef(false)

  const resetFriendPermissionForm = useCallback(() => {
    setFriendPermissionState('idle')
    setFriendPermissionUnavailableMessage(null)
    setFriendToolAccess(buildToolAccess(false))
    setFriendCliAccess(createCliAccessConfig('none'))
    setFriendStorageEnabled(false)
    setFriendStorageAll(false)
    setFriendStoragePath('')
    setFriendStorageAccess('read')
    setFriendMemoryMode('empty')
    setFriendMemoryScopesInput('')
  }, [])

  const handleInitializeGroupFromTemplate = useCallback((tpl: PermissionTemplate) => {
    setGroupTemplate(tpl)
    setGroupConfig(null)
    setGroupToolAccess({ ...tpl.tool_access, desktop: false })
    setGroupCliAccess({ ...tpl.cli_access })
    setGroupStorageEnabled(!!tpl.storage)
    setGroupStorageAll(!!tpl.storage && 'scope' in tpl.storage)
    if (tpl.storage) {
      setGroupStoragePath('workspace_path' in tpl.storage ? tpl.storage.workspace_path : '')
      setGroupStorageAccess(tpl.storage.access)
    }
    if (tpl.memory_scopes.length === 0) {
      setGroupMemoryMode('session')
      setGroupMemoryScopesInput('')
    } else {
      setGroupMemoryMode('custom')
      setGroupMemoryScopesInput(tpl.memory_scopes.join(', '))
    }
  }, [])

  const handleInitializeFriendFromTemplate = useCallback((tpl: PermissionTemplate) => {
    setFriendToolAccess({ ...tpl.tool_access })
    setFriendCliAccess({ ...tpl.cli_access })
    setFriendStorageEnabled(!!tpl.storage)
    setFriendStorageAll(!!tpl.storage && 'scope' in tpl.storage)
    if (tpl.storage) {
      setFriendStoragePath('workspace_path' in tpl.storage ? tpl.storage.workspace_path : '')
      setFriendStorageAccess(tpl.storage.access)
    }
    setFriendMemoryScopesInput(tpl.memory_scopes.join(', '))
  }, [])

  const loadDialogObjects = useCallback(async (showLoading = false) => {
    try {
      if (showLoading) {
        setLoading(true)
      }
      const results = await Promise.allSettled([
        dialogObjectsService.listFriends(),
        dialogObjectsService.listPrivatePool(),
        dialogObjectsService.listGroups(),
        dialogObjectsService.listApplications(),
      ])
      const failures: string[] = []

      if (results[0].status === 'fulfilled') {
        setFriends(results[0].value.items)
      } else {
        setFriends([])
        failures.push(t('domain.friends'))
      }

      if (results[1].status === 'fulfilled') {
        setPrivatePool(results[1].value.items)
      } else {
        setPrivatePool([])
        failures.push(t('domain.privatePool'))
      }

      if (results[2].status === 'fulfilled') {
        setGroups(results[2].value.items)
      } else {
        setGroups([])
        failures.push(t('domain.groups'))
      }

      if (results[3].status === 'fulfilled') {
        setApplications(results[3].value.items)
        refreshApplicationCount().catch(() => {})
      } else {
        setApplications([])
        failures.push(t('dialogObjects.domainQueue'))
      }

      if (failures.length > 0) {
        notifyError(t('dialogObjects.partialLoadFailed', { items: failures.join(t('dialogObjects.itemSeparator')) }))
      }
    } finally {
      if (showLoading) {
        setLoading(false)
      }
    }
  }, [notifyError, refreshApplicationCount, t])

  useEffect(() => {
    if (!initialLoadDone.current) {
      initialLoadDone.current = true
      void loadDialogObjects(true)
      return
    }
    void loadDialogObjects(false)
  }, [loadDialogObjects, refreshKey])

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void loadDialogObjects(false)
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', onVisibilityChange)
    }
  }, [loadDialogObjects])

  useEffect(() => {
    permissionTemplateService.list({ page_size: 100 })
      .then((result) => {
        setPermissionTemplates(result.items)
      })
      .catch(() => {})
  }, [])

  const itemsByDomain = useMemo(() => ({
    friends,
    privatePool,
    groups,
  }), [friends, privatePool, groups])

  const filteredItems = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    const currentItems = itemsByDomain[domain]
    if (!keyword) return currentItems

    return currentItems.filter((item) => {
      const haystacks = [
        'channel_id' in item ? item.channel_id : '',
        'display_name' in item ? item.display_name : '',
        'title' in item ? item.title : '',
        ...('identities' in item ? item.identities.map((identity) => identity.platform_display_name) : []),
        ...('participants' in item ? item.participants.map((participant) => participant.platform_user_id) : []),
      ].map((value) => value.toLowerCase())

      return haystacks.some((value) => value.includes(keyword))
    })
  }, [domain, itemsByDomain, search])

  useEffect(() => {
    const currentItems = itemsByDomain[domain]
    setSelectedIds((prev) => {
      const selectedId = prev[domain]
      if (currentItems.some((item) => dialogObjectSelectionId(item) === selectedId)) return prev
      const nextId = currentItems.length > 0 ? dialogObjectSelectionId(currentItems[0]) : null
      return selectedId === nextId ? prev : { ...prev, [domain]: nextId }
    })
  }, [domain, itemsByDomain, selectedIds])

  useEffect(() => {
    if (!selectedApplicationId && applications.length > 0) {
      setSelectedApplicationId(applications[0].id)
    }
    if (applications.length === 0) {
      setSelectedApplicationId(null)
    }
  }, [applications, selectedApplicationId])

  const selectedItem = filteredItems.find((item) => dialogObjectSelectionId(item) === selectedIds[domain]) ?? filteredItems[0] ?? null

  const masterFriends = useMemo(
    () => friends.filter((friend) => friend.permission === 'master'),
    [friends]
  )

  useLayoutEffect(() => {
    if (domain !== 'friends' || !selectedItem) return
    const friend = selectedItem as DialogObjectFriend
    setEditName(friend.display_name)
    setEditPerm(friend.permission)
    setShowBindDrawer(false)
    setBindChannelId('')
    setBindPlatformUserId('')
    setBindDisplayName('')
    setConfirmUnlinkKey(null)
    resetFriendPermissionForm()
  }, [domain, selectedItem, resetFriendPermissionForm])

  useEffect(() => {
    if (domain !== 'friends' || !selectedItem) return undefined
    const friend = selectedItem as DialogObjectFriend
    if (friend.permission === 'master') {
      resetFriendPermissionForm()
      return undefined
    }

    let active = true
    setFriendPermissionState('loading')
    setFriendPermissionUnavailableMessage(null)
    setFriendPermissionLoading(true)

    void friendService.getPermissions(friend.id)
      .then((result) => {
        if (!active) return
        if (!result.resolved) {
          setFriendPermissionState('unavailable')
          setFriendPermissionUnavailableMessage(t('friend.permissionUnavailable'))
          notifyError(t('dialogObjects.permissionNotEditable'))
          return
        }
        setFriendPermissionSource(result.config ? 'independent' : result.storage_override ? 'directory_override' : 'template')
        const resolved = result.resolved
        setFriendToolAccess(resolved.tool_access)
        setFriendCliAccess(resolved.cli_access ?? createCliAccessConfig('none'))
        setFriendStorageEnabled(resolved.storage !== null)
        setFriendStorageAll(!!resolved.storage && 'scope' in resolved.storage)
        setFriendStoragePath(resolved.storage && 'workspace_path' in resolved.storage ? resolved.storage.workspace_path : DEFAULT_STORAGE_PATH)
        setFriendStorageAccess(resolved.storage?.access ?? 'read')
        setFriendMemoryMode(resolved.memory_scopes.length === 0 ? 'empty' : 'custom')
        setFriendMemoryScopesInput(resolved.memory_scopes.join(', '))
        setFriendPermissionState('ready')
      })
      .catch((caughtError) => {
        if (!active) return
        const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.loadFriendPermissionsFailed')
        setFriendPermissionState('unavailable')
        setFriendPermissionUnavailableMessage(t('friend.permissionUnavailable'))
        notifyError(message)
      })
      .finally(() => {
        if (active) {
          setFriendPermissionLoading(false)
        }
      })

    return () => {
      active = false
    }
  }, [domain, selectedItem, notifyError, resetFriendPermissionForm, refreshKey, t])

  const openAssignModal = async (target: QueueTarget, kind: QueueTargetKind) => {
    setAssignTarget(target)
    setAssignTargetKind(kind)
    setAssignFriendId('')
    try {
      const result = await friendService.listFriends({ page: 1, page_size: 200 })
      setFriendOptions(result.items)
      if (result.items.length > 0) {
        setAssignFriendId(result.items[0].id)
      }
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.loadFriendsFailed')
      notifyError(message)
    }
  }

  const openCreateModal = (target: QueueTarget, kind: QueueTargetKind, defaultName?: string) => {
    setCreateTarget(target)
    setCreateTargetKind(kind)
    setCreateName(defaultName ?? target.title)
  }

  const handleCreateFriend = async () => {
    if (!createTarget || !createName.trim()) return
    try {
      setActionLoading(true)
      if (createTargetKind === 'application') {
        await dialogObjectsService.createApplicationFriend(createTarget.id, {
          display_name: createName.trim(),
        })
        success(t('dialogObjects.friendCreated'))
      } else {
        await dialogObjectsService.createFriendFromPrivatePool(createTarget.id, {
          channel_id: createTarget.channel_id,
          display_name: createName.trim(),
        })
        success(t('dialogObjects.friendCreatedFromPool'))
      }
      setCreateTarget(null)
      setCreateName('')
      setRefreshKey((value) => value + 1)
      if (createTargetKind === 'privatePool') {
        setDomain('friends')
      }
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.createFriendFailed')
      notifyError(message)
    } finally {
      setActionLoading(false)
    }
  }

  const handleAssignFriend = async () => {
    if (!assignTarget || !assignFriendId) return
    try {
      setActionLoading(true)
      if (assignTargetKind === 'application') {
        await dialogObjectsService.assignApplicationFriend(assignTarget.id, {
          friend_id: assignFriendId,
        })
        success(t('dialogObjects.assignedToFriend'))
      } else {
        await dialogObjectsService.assignPrivatePoolToFriend(assignTarget.id, {
          channel_id: assignTarget.channel_id,
          friend_id: assignFriendId,
        })
        success(t('dialogObjects.assignedToFriend'))
      }
      setAssignTarget(null)
      setAssignFriendId('')
      setRefreshKey((value) => value + 1)
      if (assignTargetKind === 'privatePool') {
        setDomain('friends')
      }
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.assignFriendFailed')
      notifyError(message)
    } finally {
      setActionLoading(false)
    }
  }

  const handleLinkApplicationMaster = async (application: DialogObjectApplication) => {
    try {
      setActionLoading(true)
      const result = await dialogObjectsService.linkApplicationMaster(application.id)
      success(result.created ? t('dialogObjects.masterCreated') : t('dialogObjects.masterLinked'))
      setRefreshKey((value) => value + 1)
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.linkMasterFailed')
      notifyError(message)
    } finally {
      setActionLoading(false)
    }
  }

  const handleRejectApplication = async (application: DialogObjectApplication) => {
    try {
      setActionLoading(true)
      await dialogObjectsService.rejectApplication(application.id)
      success(t('dialogObjects.applicationRejected'))
      setRefreshKey((value) => value + 1)
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.rejectApplicationFailed')
      notifyError(message)
    } finally {
      setActionLoading(false)
    }
  }

  const triggerRefresh = () => {
    setRefreshKey((value) => value + 1)
  }

  const handleSaveFriendMetadata = async () => {
    if (domain !== 'friends' || !selectedItem || !editName.trim()) return
    const friend = selectedItem as DialogObjectFriend
    try {
      setSavingFriendMetadata(true)
      await friendService.updateFriend(friend.id, {
        display_name: editName.trim(),
        permission: editPerm,
      })
      success(t('dialogObjects.metadataSaved'))
      triggerRefresh()
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.saveFailed')
      notifyError(message)
    } finally {
      setSavingFriendMetadata(false)
    }
  }

  const handleResetFriendPermissions = async () => {
    if (domain !== 'friends' || !selectedItem || friendPermissionState !== 'ready') return
    const friend = selectedItem as DialogObjectFriend
    if (friend.permission === 'master') return
    setSavingFriendPermissions(true)
    try {
      await friendService.updatePermissions(friend.id, null)
      setFriendPermissionState('loading')
      triggerRefresh()
      success(t('dialogObjects.resetSuccess'))
    } catch (error) { notifyError(error instanceof Error ? error.message : t('dialogObjects.resetFailed')) }
    finally { setSavingFriendPermissions(false) }
  }

  const handleSaveFriendPermissions = async () => {
    if (domain !== 'friends' || !selectedItem) return
    const friend = selectedItem as DialogObjectFriend
    if (friend.permission === 'master' || friendPermissionState !== 'ready') return

    try {
      setSavingFriendPermissions(true)
      const trimmedStoragePath = friendStoragePath.trim()
      if (friendStorageEnabled && !friendStorageAll && !trimmedStoragePath) {
        notifyError(t('dialogObjects.storagePathRequired'))
        return
      }

      const memoryScopes = friendMemoryMode === 'empty'
        ? []
        : parseMemoryScopes(friendMemoryScopesInput)
      if (friendMemoryMode === 'custom' && memoryScopes.length === 0) {
        notifyError(t('dialogObjects.friendMemoryScopeRequired'))
        return
      }

      await friendService.updatePermissions(friend.id, buildExplicitFriendPermissionConfig({
        tool_access: friendToolAccess,
        cli_access: friendCliAccess,
        storage: storagePermissionFromFields(friendStorageEnabled, friendStorageAll, trimmedStoragePath, friendStorageAccess),
        memory_scopes: memoryScopes,
      }))
      setFriendPermissionSource('independent')
      success(t('dialogObjects.friendPermissionsSaved'))
      triggerRefresh()
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.saveFailed')
      notifyError(message)
    } finally {
      setSavingFriendPermissions(false)
    }
  }

  const handleBindIdentity = async () => {
    if (domain !== 'friends' || !selectedItem || !bindChannelId.trim() || !bindPlatformUserId.trim()) return
    const friend = selectedItem as DialogObjectFriend
    try {
      setBindingIdentity(true)
      const identity: ChannelIdentity = {
        channel_id: bindChannelId.trim(),
        platform_user_id: bindPlatformUserId.trim(),
        platform_display_name: bindDisplayName.trim() || bindPlatformUserId.trim(),
      }
      await friendService.linkIdentity(friend.id, identity)
      success(t('dialogObjects.identityBound'))
      setShowBindDrawer(false)
      setBindChannelId('')
      setBindPlatformUserId('')
      setBindDisplayName('')
      triggerRefresh()
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.bindFailed')
      notifyError(message)
    } finally {
      setBindingIdentity(false)
    }
  }

  const handleUnlinkIdentity = async (identity: ChannelIdentity) => {
    if (domain !== 'friends' || !selectedItem) return
    const friend = selectedItem as DialogObjectFriend
    try {
      setUnlinkingIdentity(true)
      await friendService.unlinkIdentity(friend.id, identity.channel_id, identity.platform_user_id)
      success(t('dialogObjects.identityUnbound'))
      setConfirmUnlinkKey(null)
      triggerRefresh()
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.unlinkFailed')
      notifyError(message)
    } finally {
      setUnlinkingIdentity(false)
    }
  }

  const resetGroupConfigForm = useCallback(() => {
    setGroupTemplate(null)
    setGroupConfig(null)
    setGroupToolAccess(buildToolAccess(false))
    setGroupCliAccess(createCliAccessConfig('none'))
    setGroupStorageEnabled(false)
    setGroupStorageAll(false)
    setGroupStoragePath('')
    setGroupStorageAccess('read')
    setGroupMemoryMode('session')
    setGroupMemoryScopesInput('')
  }, [])

  const openGroupPermissionEditor = useCallback(async (group: DialogObjectGroupEntry) => {
    const request = ++groupConfigRequest.current
    setEditingGroup(group)
    resetGroupConfigForm()
    setGroupConfigLoading(true)

    try {
      const configResult = await sessionService.getGroupConfig(group.channel_id, group.id)
      const templateId = configResult.config?.template_id ?? 'group_default'
      const template = permissionTemplates.find((item) => item.id === templateId)
        ?? (await permissionTemplateService.get(templateId)).template
      if (request !== groupConfigRequest.current) return
      if (!template) throw new Error(t('dialogObjects.groupTemplateMissing'))
      const resolved = resolveGroupPermissions(group.id, template, configResult.config)
      setGroupTemplate(template)
      setGroupConfig(configResult.config)

      setGroupToolAccess(resolved.tool_access)
      setGroupCliAccess(resolved.cli_access ?? createCliAccessConfig('none'))
      setGroupStorageEnabled(resolved.storage !== null)
      setGroupStorageAll(!!resolved.storage && 'scope' in resolved.storage)
      setGroupStoragePath(resolved.storage && 'workspace_path' in resolved.storage ? resolved.storage.workspace_path : DEFAULT_STORAGE_PATH)
      setGroupStorageAccess(resolved.storage?.access ?? 'read')
      if (resolved.memory_scopes.length === 1 && resolved.memory_scopes[0] === group.id) {
        setGroupMemoryMode('session')
        setGroupMemoryScopesInput('')
      } else {
        setGroupMemoryMode('custom')
        setGroupMemoryScopesInput(resolved.memory_scopes.join(', '))
      }
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.loadGroupPermissionsFailed')
      if (request === groupConfigRequest.current) notifyError(message)
    } finally {
      if (request === groupConfigRequest.current) setGroupConfigLoading(false)
    }
  }, [notifyError, permissionTemplates, resetGroupConfigForm, t])

  const closeGroupPermissionEditor = useCallback(() => {
    groupConfigRequest.current++
    setEditingGroup(null)
  }, [])

  const handleSaveGroupConfig = async () => {
    if (!editingGroup || !groupTemplate) return

    try {
      setGroupSaving(true)
      const trimmedStoragePath = groupStoragePath.trim()
      if (groupStorageEnabled && !groupStorageAll && !trimmedStoragePath) {
        notifyError(t('dialogObjects.storagePathRequired'))
        return
      }

      const memoryScopes = groupMemoryMode === 'session'
        ? [editingGroup.id]
        : parseMemoryScopes(groupMemoryScopesInput)
      if (memoryScopes.length === 0) {
        notifyError(t('dialogObjects.groupMemoryScopeRequired'))
        return
      }

      const storage = storagePermissionFromFields(groupStorageEnabled, groupStorageAll, trimmedStoragePath, groupStorageAccess)

      const config = buildGroupPermissionOverrides(editingGroup.id, groupTemplate, {
        tool_access: groupToolAccess,
        cli_access: groupCliAccess,
        storage,
        memory_scopes: memoryScopes,
      }, groupConfig)

      const request = groupConfigRequest.current
      const result = await sessionService.updateGroupConfig(editingGroup.channel_id, editingGroup.id, config)
      if (request === groupConfigRequest.current) setGroupConfig(result.config)
      success(t('dialogObjects.groupPermissionsSaved'))
      triggerRefresh()
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : t('dialogObjects.saveFailed')
      notifyError(message)
    } finally {
      setGroupSaving(false)
    }
  }

  if (loading) {
    return (
      <MainLayout>
        <Loading />
      </MainLayout>
    )
  }

  return (
    <MainLayout>
      <div className="dlg-page">
        <header className="dlg-page__header">
          <div>
            <span className="dlg-page__eyebrow">{t('dialogObjects.eyebrow')}</span>
            <h1 className="dlg-page__title">{t('dialogObjects.title')}</h1>
            <p className="dlg-page__subtitle">
              {t('dialogObjects.subtitle')}
            </p>
          </div>
          <div className="dlg-page__actions">
            <Button variant="secondary" onClick={triggerRefresh}>{t('dialogObjects.refresh')}</Button>
            <button
              type="button"
              className={`dlg-page__queue-btn${applications.length > 0 ? ' has-pending' : ''}`}
              onClick={() => setApplicationQueueOpen(true)}
              aria-label={
                applications.length > 0
                  ? t('dialogObjects.queueAriaPending', { count: applications.length })
                  : t('dialogObjects.queueAriaEmpty')
              }
            >
              <span>{t('dialogObjects.queueButton')}</span>
              <span className="dlg-page__queue-count" aria-hidden="true">
                {applications.length}
              </span>
            </button>
          </div>
        </header>

        <div className="dlg-toolbar">
          <Input
            placeholder={t('dialogObjects.searchPlaceholder')}
            aria-label={t('dialogObjects.searchAria')}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <DomainNav
            activeDomain={domain}
            onChange={setDomain}
            counts={{
              friends: friends.length,
              privatePool: privatePool.length,
              groups: groups.length,
            }}
          />
          <span className="dlg-toolbar__meta">{filteredItems.length} / {itemsByDomain[domain].length}</span>
        </div>

        <div className="dlg-body">
          <ObjectList
            domain={domain}
            items={filteredItems}
            selectedId={selectedItem ? dialogObjectSelectionId(selectedItem) : null}
            onSelect={(id) => setSelectedIds((prev) => ({ ...prev, [domain]: id }))}
          />

          {domain === 'friends' ? (
            <FriendWorkbench
              friend={(selectedItem as DialogObjectFriend | null)}
              editName={editName}
              editPerm={editPerm}
              savingMetadata={savingFriendMetadata}
              friendPermissionLoading={friendPermissionLoading}
              friendPermissionState={friendPermissionState}
              friendPermissionSource={friendPermissionSource}
              friendPermissionUnavailableMessage={friendPermissionUnavailableMessage}
              savingPermissions={savingFriendPermissions}
              friendToolAccess={friendToolAccess}
              friendCliAccess={friendCliAccess}
              friendStorageEnabled={friendStorageEnabled}
              friendStorageAll={friendStorageAll}
              friendStoragePath={friendStoragePath}
              friendStorageAccess={friendStorageAccess}
              friendMemoryMode={friendMemoryMode}
              friendMemoryScopesInput={friendMemoryScopesInput}
              confirmUnlinkKey={confirmUnlinkKey}
              unlinkingIdentity={unlinkingIdentity}
              availableTemplates={permissionTemplates}
              onEditNameChange={setEditName}
              onEditPermChange={setEditPerm}
              onSaveMetadata={handleSaveFriendMetadata}
              onFriendToolAccessChange={(category, checked) => {
                setFriendToolAccess((prev) => ({ ...prev, [category]: checked }))
              }}
              onFriendCliAccessChange={setFriendCliAccess}
              onFriendStorageEnabledChange={(enabled) => {
                setFriendStorageEnabled(enabled)
                if (enabled && !friendStoragePath.trim()) {
                  setFriendStoragePath(DEFAULT_STORAGE_PATH)
                }
              }}
              onFriendStorageAllChange={setFriendStorageAll}
              onFriendStoragePathChange={setFriendStoragePath}
              onFriendStorageAccessChange={setFriendStorageAccess}
              onFriendMemoryModeChange={setFriendMemoryMode}
              onFriendMemoryScopesInputChange={setFriendMemoryScopesInput}
              onSavePermissions={handleSaveFriendPermissions}
              onResetPermissions={handleResetFriendPermissions}
              onOpenBindDrawer={() => setShowBindDrawer(true)}
              onRequestUnlink={setConfirmUnlinkKey}
              onCancelUnlink={() => setConfirmUnlinkKey(null)}
              onConfirmUnlink={handleUnlinkIdentity}
              onInitializeFromTemplate={handleInitializeFriendFromTemplate}
            />
          ) : domain === 'privatePool' ? (
            <PrivatePoolWorkbench
              entry={(selectedItem as DialogObjectPrivatePoolEntry | null)}
              onAssignToFriend={() => {
                if (selectedItem) {
                  void openAssignModal(selectedItem as DialogObjectPrivatePoolEntry, 'privatePool')
                }
              }}
              onCreateFriend={() => {
                if (selectedItem) {
                  openCreateModal(selectedItem as DialogObjectPrivatePoolEntry, 'privatePool')
                }
              }}
            />
          ) : (
            <GroupWorkbench
              group={(selectedItem as DialogObjectGroupEntry | null)}
              onEditPermission={() => {
                if (selectedItem) {
                  void openGroupPermissionEditor(selectedItem as DialogObjectGroupEntry)
                }
              }}
            />
          )}
        </div>
      </div>

      <ApplicationQueueModal
        open={applicationQueueOpen}
        onClose={() => setApplicationQueueOpen(false)}
        applications={applications}
        selectedApplicationId={selectedApplicationId}
        masterFriendCount={masterFriends.length}
        actionLoading={actionLoading}
        onSelectApplication={setSelectedApplicationId}
        onAssignExistingFriend={(application) => openAssignModal({
          id: application.id,
          channel_id: application.channel_id,
          title: application.platform_display_name,
        }, 'application')}
        onCreateFriend={(application) => openCreateModal({
          id: application.id,
          channel_id: application.channel_id,
          title: application.platform_display_name,
        }, 'application', application.platform_display_name)}
        onLinkMaster={(application) => void handleLinkApplicationMaster(application)}
        onReject={(application) => void handleRejectApplication(application)}
      />

      {showBindDrawer && domain === 'friends' && selectedItem && (
        <Drawer open onClose={() => setShowBindDrawer(false)} width={420}>
          <div style={{ display: 'grid', gap: '1rem' }}>
            <h2 style={{ margin: 0 }}>{t('dialogObjects.bindDrawer.title')}</h2>
            <Input
              label={t('dialogObjects.bindDrawer.channelIdLabel')}
              aria-label={t('dialogObjects.bindDrawer.channelIdLabel')}
              value={bindChannelId}
              onChange={(event) => setBindChannelId(event.target.value)}
            />
            <Input
              label={t('dialogObjects.bindDrawer.platformUserIdLabel')}
              aria-label={t('dialogObjects.bindDrawer.platformUserIdLabel')}
              value={bindPlatformUserId}
              onChange={(event) => setBindPlatformUserId(event.target.value)}
            />
            <Input
              label={t('dialogObjects.bindDrawer.displayNameLabel')}
              aria-label={t('dialogObjects.bindDrawer.displayNameLabel')}
              value={bindDisplayName}
              onChange={(event) => setBindDisplayName(event.target.value)}
            />
            <div style={{ display: 'flex', gap: '0.75rem' }}>
              <Button
                variant="primary"
                onClick={handleBindIdentity}
                disabled={bindingIdentity || !bindChannelId.trim() || !bindPlatformUserId.trim()}
              >
                {bindingIdentity ? t('dialogObjects.bindDrawer.binding') : t('dialogObjects.bindDrawer.submit')}
              </Button>
              <Button variant="secondary" onClick={() => setShowBindDrawer(false)} disabled={bindingIdentity}>
                {t('dialogObjects.bindDrawer.cancel')}
              </Button>
            </div>
          </div>
        </Drawer>
      )}

      {createTarget && (
        <Drawer open onClose={() => {
          setCreateTarget(null)
          setCreateTargetKind('privatePool')
        }} width={420}>
          <div style={{ display: 'grid', gap: '1rem' }}>
            <h2 style={{ margin: 0 }}>{createTargetKind === 'application' ? t('dialogObjects.createDrawer.titleFromApplication') : t('dialogObjects.createDrawer.titleFromPool')}</h2>
            <Input
              label={t('dialogObjects.createDrawer.nameLabel')}
              aria-label={t('dialogObjects.createDrawer.nameLabel')}
              value={createName}
              onChange={(event) => setCreateName(event.target.value)}
            />
            <div style={{ display: 'flex', gap: '0.75rem' }}>
              <Button variant="primary" onClick={handleCreateFriend} disabled={actionLoading || !createName.trim()}>
                {t('dialogObjects.createDrawer.submit')}
              </Button>
              <Button variant="secondary" onClick={() => {
                setCreateTarget(null)
                setCreateTargetKind('privatePool')
              }} disabled={actionLoading}>
                {t('dialogObjects.createDrawer.cancel')}
              </Button>
            </div>
          </div>
        </Drawer>
      )}

      {assignTarget && (
        <Drawer open onClose={() => {
          setAssignTarget(null)
          setAssignTargetKind('privatePool')
        }} width={420}>
          <div style={{ display: 'grid', gap: '1rem' }}>
            <h2 style={{ margin: 0 }}>{assignTargetKind === 'application' ? t('dialogObjects.assignDrawer.titleFromApplication') : t('dialogObjects.assignDrawer.titleFromPool')}</h2>
            <label style={{ display: 'grid', gap: '0.5rem' }}>
              <span>{t('dialogObjects.assignDrawer.selectFriendLabel')}</span>
              <select
                aria-label={t('dialogObjects.assignDrawer.selectFriendLabel')}
                value={assignFriendId}
                onChange={(event) => setAssignFriendId(event.target.value)}
                className="select"
              >
                {friendOptions.map((friend) => (
                  <option key={friend.id} value={friend.id}>
                    {friend.display_name}
                  </option>
                ))}
              </select>
            </label>
            <div style={{ display: 'flex', gap: '0.75rem' }}>
              <Button variant="primary" onClick={handleAssignFriend} disabled={actionLoading || !assignFriendId}>
                {t('dialogObjects.assignDrawer.submit')}
              </Button>
              <Button variant="secondary" onClick={() => {
                setAssignTarget(null)
                setAssignTargetKind('privatePool')
              }} disabled={actionLoading}>
                {t('dialogObjects.assignDrawer.cancel')}
              </Button>
            </div>
          </div>
        </Drawer>
      )}

      {editingGroup && (
        <Drawer open onClose={closeGroupPermissionEditor} width={540}>
          <div style={{ display: 'grid', gap: '1rem' }}>
            <div>
              <h2 style={{ margin: 0 }}>{t('dialogObjects.groupDrawer.title')}</h2>
              <p>{t('dialogObjects.groupDrawer.description')}</p>
            </div>

            {groupConfigLoading ? (
              <Loading />
            ) : (
              <>
                <div style={{ display: 'grid', gap: '0.75rem' }}>
                  <Select
                    label={t('dialogObjects.groupDrawer.templateLabel')}
                    value={groupTemplate?.id ?? ''}
                    disabled={!groupTemplate || groupSaving}
                    options={[
                      ...permissionTemplates,
                      ...(groupTemplate && !permissionTemplates.some(item => item.id === groupTemplate.id) ? [groupTemplate] : []),
                    ].map(template => ({ value: template.id, label: template.name }))}
                    onChange={(event) => {
                      const template = permissionTemplates.find(item => item.id === event.target.value)
                      if (template) handleInitializeGroupFromTemplate(template)
                    }}
                  />
                  <Button variant="secondary" disabled={!groupTemplate || groupSaving} onClick={() => {
                    if (groupTemplate) handleInitializeGroupFromTemplate(groupTemplate)
                  }}>{t('dialogObjects.groupDrawer.restoreTemplate')}</Button>
                </div>

                <div style={{ display: 'grid', gap: '0.75rem' }}>
                  <div style={{ fontWeight: 600 }}>{t('dialogObjects.groupDrawer.toolAccessTitle')}</div>
                  <div className="session-permission-switch-list">
                    {VISIBLE_TOOL_CATEGORIES.filter(category => category !== 'desktop').map((category) => (
                      <PermissionSwitchRow
                        key={category}
                        label={TOOL_CATEGORY_LABELS[category]}
                        category={category}
                        checked={groupToolAccess[category]}
                        onChange={(cat, checked) => {
                          setGroupToolAccess((prev) => ({ ...prev, [cat]: checked }))
                        }}
                      />
                    ))}
                  </div>
                </div>

                <div style={{ display: 'grid', gap: '0.75rem' }}>
                  <div style={{ fontWeight: 600 }}>{t('dialogObjects.groupDrawer.cliAccessTitle')}</div>
                  <CliAccessEditor
                    value={groupCliAccess}
                    onChange={setGroupCliAccess}
                  />
                </div>

                <div style={{ display: 'grid', gap: '0.75rem' }}>
                  <div style={{ fontWeight: 600 }}>{t('dialogObjects.groupDrawer.storageTitle')}</div>
                  <StoragePermissionEditor value={storagePermissionFromFields(groupStorageEnabled, groupStorageAll, groupStoragePath, groupStorageAccess)}
                    onChange={storage => { setGroupStorageEnabled(!!storage); setGroupStorageAll(!!storage && 'scope' in storage); if (storage) { setGroupStorageAccess(storage.access); if ('workspace_path' in storage) setGroupStoragePath(storage.workspace_path) } }} />
                </div>

                <div style={{ display: 'grid', gap: '0.75rem' }}>
                  <div style={{ fontWeight: 600 }}>{t('dialogObjects.groupDrawer.memoryScopesTitle')}</div>
                  <small>{t('dialogObjects.groupDrawer.memoryScopesDisclaimer')}</small>
                  <div className="session-segmented-control" role="radiogroup" aria-label={t('dialogObjects.groupDrawer.memoryModeAria')}>
                    <label className={`session-segmented-option ${groupMemoryMode === 'session' ? 'session-segmented-option--active' : ''}`}>
                      <input
                        aria-label={t('dialogObjects.groupDrawer.memoryModeSession')}
                        type="radio"
                        name="group-memory-mode"
                        checked={groupMemoryMode === 'session'}
                        onChange={() => setGroupMemoryMode('session')}
                      />
                      <span>{t('dialogObjects.groupDrawer.memoryModeSession')}</span>
                    </label>
                    <label className={`session-segmented-option ${groupMemoryMode === 'custom' ? 'session-segmented-option--active' : ''}`}>
                      <input
                        aria-label={t('dialogObjects.groupDrawer.memoryModeCustom')}
                        type="radio"
                        name="group-memory-mode"
                        checked={groupMemoryMode === 'custom'}
                        onChange={() => setGroupMemoryMode('custom')}
                      />
                      <span>{t('dialogObjects.groupDrawer.memoryModeCustom')}</span>
                    </label>
                  </div>

                  {groupMemoryMode === 'custom' && (
                    <label style={{ display: 'grid', gap: '0.35rem' }}>
                      <span style={{ fontSize: '0.875rem', fontWeight: 500 }}>{t('dialogObjects.groupDrawer.memoryScopeIdsLabel')}</span>
                      <textarea
                        aria-label={t('dialogObjects.groupDrawer.memoryScopeIdsLabel')}
                        className="textarea"
                        value={groupMemoryScopesInput}
                        onChange={(event) => setGroupMemoryScopesInput(event.target.value)}
                        placeholder={t('dialogObjects.groupDrawer.memoryScopeIdsPlaceholder')}
                      />
                      <span className="form-help">{t('dialogObjects.groupDrawer.memoryScopeIdsHelp')}</span>
                    </label>
                  )}

                  <div className="session-inline-summary">
                    {t('dialogObjects.groupDrawer.memoryEffectiveLabel')}
                    {' '}
                    {summarizeFriendMemoryScopes(
                      editingGroup.id,
                      groupMemoryMode === 'session'
                        ? [editingGroup.id]
                        : parseMemoryScopes(groupMemoryScopesInput)
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                  <Button
                    variant="primary"
                    onClick={() => void handleSaveGroupConfig()}
                    disabled={groupSaving || !groupTemplate}
                  >
                    {groupSaving ? t('dialogObjects.groupDrawer.saving') : t('dialogObjects.groupDrawer.save')}
                  </Button>
                </div>
              </>
            )}
          </div>
        </Drawer>
      )}
    </MainLayout>
  )
}

export default DialogObjectsPage
