// Closed administrator diagnostics. Never interpolate a child error, argv or credential.
const repairs = {
  state: '检查 /var/lib 的权限、剩余空间及原 execution-state.sqlite；保留原库和备份。',
  account: '检查 crabot-execution-uplink 是否为专用、锁定密码的非登录账号及空成员专用组。',
  credentials: '检查原 platform-key.json、uplink-account.json 的 root 私有权限和原账号绑定。',
  configuration: '检查 /var/lib/crabot-execution 和固定 /run/crabot-execution-* 目录的归属、权限与原配置。',
  units: '检查 /etc/systemd/system/crabot-execution* 的原定义、drop-in 和 daemon-reload 状态。',
  platform_parent: '检查 crabot-execution.slice 的原 InvocationID、cgroup v2 及 CPU/内存/PIDs/后代数量硬限制。',
  infrastructure_parent: '检查 crabot-execution-infrastructure.slice 的原身份及实际硬限制。',
  helpers_parent: '检查 crabot-execution-helpers.slice 的原身份及实际硬限制。',
  object_capacity: '检查原 object-capacity.json 是否仍对应当前 boot、父组 inode 和 InvocationID。',
  pool_preparation: '检查 root 私有 pool-preparation.json、原 SQL 库存及固定控制／工作位；沿同一准备操作核实原效果，保留未知记录，不删库或重复创建。',
  security_policy: '检查 AppArmor 是否启用，匹配发行的 crabot-sandbox-v1 策略是否处于 enforce。',
  anchor: '检查 crabot-execution-network.service 的原进程、网络命名空间和实际限额。',
  engine: '检查 crabot-execution-engine.service 的原进程、私有 socket、overlay2 和原数据目录。',
  images: '检查随包固定镜像是否完整，以及专用 engine 的镜像导入日志；不连接其它 Docker。',
  uplink: '检查 crabot-execution-uplink.service 的原进程、TAP、专用账号及权限交接。',
  server: '检查 crabot-execution-server.service 的原进程、私有管理网络及匹配的内置 Python。',
  control_start: '检查 crabot-execution.service 的原进程、平台写锁和原状态恢复诊断。',
  preflight: '检查当前选中的完整 system 发行、systemd/cgroup v2、AppArmor、宿主资源预留及原维护停机证明。',
}
const serverManagementRepair = '检查 crabot-execution-server.service 是否持续运行、私有管理网络和固定鉴权接口是否真实应答。'
const controlPublicationRepair = '在等待期限内未能认证可信控制入口。请先核对实际发布情况和控制服务日志，再继续原操作。'
const serviceByStep = { anchor: 'network', engine: 'engine', images: 'engine', backend_images: 'engine', uplink: 'uplink', server: 'server' }
const reasons = {
  server_management_unavailable: serverManagementRepair,
  host_mount_namespace_unverified: '初始化器不在可核验的宿主挂载 namespace。请在服务器普通宿主管理员终端/脚本执行原安装命令，不在隔离挂载环境重试。',
  host_namespace_unverified: '原 host-netns/host-netns.json 无法核验。请检查 root 私有只读引用及当前 boot/Core/profile 绑定；保留原记录，不自动补建。',
  host_reserve_insufficient: '宿主剩余容量不满足本发行的资源预留。请管理员选择匹配容量的完整发行或释放其它占用后重试。',
  maintenance_unverified: '已有实例的原维护/退出证明不完整。请先收口原升级或兼容转换操作。',
  incomplete_install_from_another_boot: '未完成的首次准备记录来自此前开机。请保留原收据，核对最后派发的步骤及其服务日志。',
  original_state_without_install_record: '已有执行状态却缺少原准备记录。请恢复匹配的原记录，不能按新机重建。',
  platform_unit_conflict: '发现同名平台单元或 drop-in 冲突。请核实原设施来源，不覆盖或接管。',
  platform_runtime_conflict: '发现原运行材料或 cgroup。请核实原生产者已退出及原准备记录。',
  account_conflict: '专用账号或组已存在但没有原准备事实。请核实来源，不借用现有账号。',
  systemd_cgroup_unavailable: 'systemd 或统一 cgroup v2 不可用，当前机器不能运行 system mode。',
  workspace_mount_unavailable: '工作区无法带安全限制接入。请核对 Linux 内核的 open_tree、mount_setattr、move_mount 和服务挂载权限，修复后重试。',
  engine_mount_unverified: '请核对 crabot-execution-engine.service 的原进程、PrivateMounts 和工作目录。请用匹配发行修复，不要手改服务或挂载。',
  fixed_profile_unavailable: '当前完整发行缺少或无法读取 execution-profile.json。请使用附带匹配执行容量 profile 的完整 system 发行修复。',
  fixed_images_unavailable: '当前发行的 .execution-images 固定镜像材料缺失或不可读。请用匹配完整安装包修复，不在运行时拉取其它镜像。',
  fixed_profile_invalid: '当前 execution-profile.json 的格式或预算覆盖不合要求，请使用匹配的完整发行修复。',
  profile_unqualified: '当前架构的 system mode 执行保护尚未通过验收。原发行与实例保持运行，待该架构通过验收后再转换。',
}
function repairReason(repairsByCode, stage, reason) {
  if (reason === 'service_unverified') {
    return stage === 'control_start' ? controlPublicationRepair : '此阶段的固定服务尚未通过核验。'
  }
  return Object.hasOwn(repairsByCode, reason) ? repairsByCode[reason] : ''
}
function incompleteFirstInstallRepair(error) {
  const step = error.prior_boot_step, status = error.prior_boot_step_status
  const known = typeof step === 'string' && Object.hasOwn(repairs, step) && step !== 'preflight' && step !== 'control_start'
  const progress = status === 'dispatching' ? '已派发，结果待核验' : status === 'completed' ? '已核验' : ''
  const lastStep = known && progress ? '最后派发的步骤 ' + step + ' ' + progress + '。' : '请核对原收据中最后派发的步骤。'
  const unit = (known && progress && serviceByStep[step]) || 'boot'
  return '请保留原账本及 /var/lib/crabot-execution-install.json。' + lastStep
    + '只读排查：journalctl -u crabot-execution-' + unit + '.service -n 80 --no-pager。'
    + '原首次准备尚待核验时，再次运行会继续拒绝，业务保持停止。'
}
export function executionInstallRetry(root) {
  if (typeof root !== 'string' || !root.startsWith('/') || /[\0\r\n]/.test(root)) return '重新运行原 system 安装/配置入口'
  return "sudo '" + (root + '/bin/crabot').replaceAll("'", "'\\''") + "' _execution-install"
}
export function executionInstallDiagnostic(error, root, { conversionId, conversionPreflight = false } = {}) {
  const stage = Object.hasOwn(repairs, error?.install_step) ? error.install_step : 'preflight'
  if (!conversionPreflight && conversionId === undefined && error?.install_reason === 'incomplete_install_from_another_boot') {
    return '[crabot-execution] 首次准备失败，阶段=' + stage + '。未完成的首次准备记录来自此前开机。'
      + incompleteFirstInstallRepair(error)
  }
  const unavailable = ['ENOENT', 'EACCES', 'ENOTDIR'].includes(error?.code)
  let material
  if (unavailable && error?.path === root + '/execution-profile.json') material = 'fixed_profile_unavailable'
  else if (unavailable && [root + '/.execution-images', root + '/.execution-images/manifest.json'].includes(error?.path)) material = 'fixed_images_unavailable'
  else if (error?.code === 'CRABOT_EXECUTION_PROFILE_UNVERIFIED') material = 'fixed_profile_invalid'
  const reason = repairReason(reasons, stage, material ?? error?.install_reason)
  const unknown = error?.code === 'CRABOT_EXECUTION_INSTALL_UNKNOWN'
  const unit = serviceByStep[stage]
  const service = unit ? 'crabot-execution-' + unit + '.service' : 'crabot-execution.service'
  const retry = conversionPreflight ? '重新执行原 system 安装命令'
    : typeof conversionId === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(conversionId)
      ? 'sudo crabot system recover ' + conversionId + ' --continue' : executionInstallRetry(root)
  return '[crabot-execution] 首次准备失败，阶段=' + stage + '；必要保护未放行，原材料已保留。'
    + reason + repairs[stage] + (unknown ? '原派发结果未知，重试不会重复创建；须由管理员核查原效果。' : '')
    + '只读排查：journalctl -u ' + service + ' -n 80 --no-pager；查看 root 私有 /var/lib/crabot-execution-install.json 的固定阶段。'
    + '修复后由管理员执行：' + retry + '；这是显式重试，成功应显示准备完成，且正式控制服务核验通过。不要删记录、建立空库或自动重做业务。'
}

const bootRepairs = {
  boot_preflight: '检查原发行、原账本、凭据、固定配置、写锁和宿主挂载视图。',
  runtime_directories: '核实固定 /run 目录归属和原进程退出情况。',
  host_network: '检查 PID 1 网络、原 host-netns 和本次开机的只读挂载事实。',
  backend_images: '检查专用引擎数据目录、原镜像和遗留对象的 plan、身份及重启策略。',
  instances: '检查原实例登记、工作区、开通收据及未收口工作，保留原额度。',
}
const bootReasons = {
  engine_mount_unverified: reasons.engine_mount_unverified,
  boot_driver_unverified: '当前发行的开机恢复入口与已核验的部署模式不匹配。请管理员核对所选完整发行及其封签；system 必须使用同包资源池恢复入口，保留原账，不改用旧永久实例入口绕过。',
  server_management_unavailable: serverManagementRepair,
  boot_source_unverified: '有限共享恢复的原实例来源尚未通过核验。请检查 root 私有 boot-instances.json 与上次完整开机的操作 ID，以及 execution-state.sqlite 内原 Core 已空闲、原工作域已停止、承诺和租约已清零、旧辅助派发已退休；保留原账，不手动删除记录。',
  boot_persistent_state_unverified: '持久材料与原准备记录不一致，请核对原文件和对应摘要。',
  boot_host_network_record_unverified: '原 /var/lib/crabot-execution/host-netns.json 与来源开机的原收据不一致。请管理员核对其摘要、boot/Core/profile 绑定及 boot-recovery.json 中对应的 host_network 收据；保留原文件，不按当前开机重建或删除记录。',
  boot_object_capacity_record_unverified: '原 /var/lib/crabot-execution/object-capacity.json 与来源开机的原收据不一致。请管理员核对其摘要及 boot-recovery.json 中对应的 object_capacity 收据；保留原文件，不补造当前容量或删除记录。',
  boot_engine_storage_unverified: '原专用引擎存储身份无法确认，请核对已安装数据目录的实际挂载、归属和权限。',
  boot_backend_unverified: '专用引擎的遗留容器或镜像没有通过核验。',
  host_reserve_unverified: '宿主 CPU 容量无法核验，请检查 cgroup v2 顶层 CPU 限额和可用 CPU。 ',
  host_reserve_insufficient: '宿主容量不足以同时提供原限额和系统预留，请检查本机实际资源。 ',
  maintenance_unverified: '原管理员作业仍有未闭合状态，请先查看 crabot system status。',
}
const bootDiagnosticSteps = new Set([...Object.keys(bootRepairs), 'platform_parent', 'infrastructure_parent',
  'helpers_parent', 'object_capacity', 'security_policy', 'anchor', 'engine', 'uplink', 'server', 'control_start'])

export function executionBootDiagnostic(error) {
  if (error?.install_reason === 'first_install_incomplete') {
    return '[crabot-execution-boot] 恢复失败，阶段=boot_preflight。首次准备记录尚未完成。'
      + incompleteFirstInstallRepair(error)
  }
  if (error?.install_reason === 'incomplete_recovery_from_another_boot') {
    const step = error.prior_boot_step
    const knownStep = bootDiagnosticSteps.has(step) && step !== 'boot_preflight' && step !== 'control_start'
    const status = error.prior_boot_step_status
    const progress = status === 'dispatching' ? '已派发，结果待核验' : status === 'completed' ? '已核验' : ''
    const lastStep = knownStep && progress ? '最后记录步骤 ' + step + ' ' + progress + '。' : ''
    const unit = (knownStep && serviceByStep[step]) || 'boot'
    return '[crabot-execution-boot] 恢复失败，阶段=boot_preflight。上一次开机的共享恢复尚未完成。' + lastStep
      + '请保留原账本及 /var/lib/crabot-execution/boot-recovery.json，核对 current 记录对应的开机。'
      + '只读排查：journalctl -u crabot-execution-' + unit + '.service -n 80 --no-pager。'
      + '这份恢复记录尚未完成时，重复启动恢复服务会继续拒绝业务。'
  }
  const candidate = error?.boot_step ?? error?.install_step
  const stage = bootDiagnosticSteps.has(candidate) ? candidate : 'boot_preflight'
  const reason = repairReason(bootReasons, stage, error?.install_reason)
  const repair = error?.code === 'CRABOT_EXECUTION_INSTALLATION_UNVERIFIED'
    ? '当前选中的 system 发行未通过完整性或归属核验。请核对启用版本及随包镜像，使用匹配的完整安装包恢复发行材料。'
    : reason + (bootRepairs[stage] ?? repairs[stage])
  const uncertain = error?.code === 'CRABOT_EXECUTION_BOOT_UNKNOWN' ? '原派发结果未知，请先核对本次恢复收据和原实际效果。' : ''
  return '[crabot-execution-boot] 恢复失败，阶段=' + stage + '。' + repair + uncertain
    + '请用 journalctl -u crabot-execution-boot.service -n 80 --no-pager 查看，并保留原账本和收据。'
    + '修复后可执行 sudo systemctl start crabot-execution-boot.service。成功时会报告本次开机恢复收据核验通过。'
}
