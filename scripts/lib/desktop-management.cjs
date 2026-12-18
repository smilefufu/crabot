const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const identity = require('./process-identity.cjs')

const markerName = 'desktop-managed.json'
const fail = (code, message, fields = {}) => { throw Object.assign(new Error(message), { code, ...fields }) }

function labelName(options) {
  return typeof options?.label === 'string' && options.label ? options.label : '数据目录'
}

function windowsReasonMessage(reason, detail) {
  switch (reason) {
    case 'unsupported_filesystem':
      return `所在磁盘文件系统为 ${detail || '未知'}（需要 NTFS 或 ReFS 才能启用权限保护）；请将目录置于本地 NTFS 分区。`
    case 'unsupported_drive_type':
      return '所在磁盘不是本地固定磁盘（不支持移动/网络磁盘）；请改用本机固定 NTFS 分区。'
    case 'readonly_volume':
      return '所在磁盘为只读卷，无法写入或保持权限保护。'
    case 'volume_error':
      return '无法读取所在磁盘卷的权限能力信息；请确认磁盘可用后重试。'
    case 'symlink':
      return '目录是符号链接或联接点，不支持作为受保护目录；请改用真实普通文件夹。'
    case 'not_directory':
      return '目标路径不是普通文件夹。'
    case 'access_denied':
      return '当前账号无权读取目录权限信息，请确认目录归属当前用户或更换目录。'
    case 'owner_mismatch':
      return `目录所有者为 ${detail || '其他账号'}，与当前账号不匹配；请更换新目录或将所有者设为当前账号。`
    case 'other_writer':
      return `存在其他用户或组的可写权限（${detail || '其他主体'}）；请移除其写入权限（如 Windows 常见盘符继承的 Authenticated Users / Users / Everyone），或更换到私有目录。`
    case 'not_protected_acl':
      return `目录未禁用权限继承${detail ? `（含继承主体：${detail}）` : ''}；请关闭权限继承并仅保留当前账号完全控制。`
    case 'extra_acl_entries':
      return `目录包含多余的权限条目（${detail || '非仅当前账号'}）；私有目录仅允许当前账号完全控制。`
    case 'invalid_private_ace':
      return '目录私有权限条目不完整（需为仅当前账号且可继承的完全控制）。'
    case 'no_full_access':
      return '当前账号对该目录缺少完全控制权限；请检查目录及父目录权限。'
    case 'invalid_acl':
    case 'unsupported_ace':
    case 'token_error':
      return '目录访问控制列表（ACL）损坏或包含不支持的权限条目。'
    default:
      return '目录权限不符合私有或只读保护要求；请用 icacls 检查是否存在其他用户写入权限或所有者不匹配。'
  }
}

function diagnoseDirectoryAccess(directory, stat, privateOnly) {
  if (process.platform === 'win32') {
    if (typeof identity.inspectDirectoryAccess === 'function') {
      const result = identity.inspectDirectoryAccess(directory, privateOnly)
      if (result.allowed) return { allowed: true, reason: 'ok', text: '' }
      return { allowed: false, reason: result.reason || 'acl_check_failed', text: windowsReasonMessage(result.reason, result.detail) }
    }
    const allowed = privateOnly ? identity.isPrivateDirectory(directory) : identity.isExistingDataDirectory(directory)
    return allowed ? { allowed: true, reason: 'ok', text: '' } : { allowed: false, reason: 'acl_check_failed', text: windowsReasonMessage('', '') }
  }
  const expectedOwner = identity.inspectProcess(process.pid).owner
  const actualOwner = String(stat.uid)
  if (actualOwner !== expectedOwner) {
    return { allowed: false, reason: 'owner_mismatch', text: `目录所有者 UID 为 ${actualOwner}，与当前用户 ${expectedOwner} 不匹配。` }
  }
  const mode = stat.mode & 0o777
  const modeText = '0' + mode.toString(8).padStart(3, '0')
  if (privateOnly) {
    if (mode !== 0o700) {
      return { allowed: false, reason: 'not_private_mode', text: `目录权限为 ${modeText}，私有目录要求 0700（仅当前用户可读写执行）。` }
    }
    return { allowed: true, reason: 'ok', text: '' }
  }
  if ((mode & 0o022) !== 0) {
    return { allowed: false, reason: 'other_writer', text: `目录权限为 ${modeText}，包含同组或其它用户的写权限；请移除 g+w / o+w（例如改为 0700 或 0755）。` }
  }
  if ((mode & 0o700) !== 0o700) {
    return { allowed: false, reason: 'no_full_access', text: `目录权限为 ${modeText}，当前所有者缺少完整的读写执行权限（需包含 0700）。` }
  }
  return { allowed: true, reason: 'ok', text: '' }
}

function ensurePrivateDataRoot(directory, options) {
  directory = path.resolve(directory)
  if (!fs.existsSync(directory)) {
    fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 })
    try {
      if (process.platform === 'win32') identity.createPrivateDirectory(directory)
      else fs.mkdirSync(directory, { mode: 0o700 })
    } catch (error) { if (!fs.existsSync(directory)) throw error }
  }
  return requirePrivateDataRoot(directory, options)
}

// Existing data operations must never create an empty replacement profile.
function requireDataRoot(directory, privateOnly, options) {
  directory = path.resolve(directory)
  const label = labelName(options)
  let stat
  try { stat = fs.lstatSync(directory) }
  catch (error) {
    if (error.code === 'ENOENT') fail('CRABOT_DATA_MISSING', `${label}（${directory}）不存在，未创建空实例；请检查原目录及备份。`, { directory, reason: 'missing' })
    throw error
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    fail('CRABOT_DATA_NOT_PRIVATE', `${label}（${directory}）不是可验证的本机普通目录。`, { directory, reason: stat.isSymbolicLink() ? 'symlink' : 'not_directory' })
  }
  const diagnosis = diagnoseDirectoryAccess(directory, stat, privateOnly)
  if (!diagnosis.allowed) {
    fail('CRABOT_DATA_NOT_PRIVATE', `${label}（${directory}）访问权限未通过检查：${diagnosis.text} 未修改已有权限或数据。`, { directory, reason: diagnosis.reason })
  }
  return fs.realpathSync(directory)
}

// Existing user data may retain legacy read/traverse permissions. Credentials
// and control directories still use the strict private validator independently.
function requireExistingDataRoot(directory, options) { return requireDataRoot(directory, false, options) }
function requirePrivateDataRoot(directory, options) { return requireDataRoot(directory, true, options) }

function decodeDesktopManagement(marker) {
  if (marker.schema_version !== 1 || marker.install_kind !== 'desktop'
    || !['127.0.0.1', '::1', '0.0.0.0'].includes(marker.admin_listen_host)
    || Object.keys(marker).some(key => !['schema_version', 'install_kind', 'admin_listen_host'].includes(key))) {
    fail('CRABOT_DESKTOP_STATE_INVALID', '桌面管理记录不兼容，请查看诊断。')
  }
  return marker
}

function readDesktopManagement(dataDir) {
  const file = path.join(dataDir, markerName)
  if (!fs.existsSync(file)) return null
  return decodeDesktopManagement(JSON.parse(fs.readFileSync(file, 'utf8')))
}

// Caller holds the common lifecycle lock. Existing business data requires explicit P6 takeover.
function initializeDesktopManagement(dataDir) {
  const existing = readDesktopManagement(dataDir)
  if (existing) return existing
  const allowed = new Set(['cli.lock', '.DS_Store', 'desktop-profile'])
  if (fs.readdirSync(dataDir).some(name => !allowed.has(name))) fail('CRABOT_DESKTOP_TAKEOVER_REQUIRED', '发现已有 Crabot 数据，请先检查并确认接管。')
  const marker = { schema_version: 1, install_kind: 'desktop', admin_listen_host: '127.0.0.1' }
  const target = path.join(dataDir, markerName), temporary = target + '.tmp-' + randomUUID()
  let created = false
  try {
    const text = JSON.stringify(marker) + '\n'
    if (process.platform === 'win32') identity.writePrivateFile(temporary, text)
    else fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 })
    created = true
    fs.linkSync(temporary, target) // never replace another initializer's marker
  } finally { if (created) fs.rmSync(temporary, { force: true }) }
  return marker
}

module.exports = { ensurePrivateDataRoot, requirePrivateDataRoot, requireExistingDataRoot, readDesktopManagement, decodeDesktopManagement, initializeDesktopManagement }
