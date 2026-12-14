// Fixed Native Root role. Complete source proof precedes Native or preparation imports.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertLinuxUserPreparationRole, verifyLinuxUserPreparationSource } from './lib/linux-user-preparation-source.mjs'

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
let stage = 'verify_role'
const deadline = setTimeout(() => {
  console.error('[crabot-user-sandbox] 管理员准备到期，结果待核实。请保留原登记、准备意图和账本，从原准备入口查看阶段并显式重试。')
  process.exit(64)
}, 600000)
deadline.unref()
try {
  if (process.argv.length !== 2) throw Error('invalid invocation')
  assertLinuxUserPreparationRole()
  stage = 'read_request'
  const request = await new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0)
    const timer = setTimeout(() => finish(Error('input expired')), 20000)
    const finish = (error, value) => {
      clearTimeout(timer); process.stdin.off('data', data); process.stdin.off('end', end); process.stdin.off('error', fail)
      process.stdin.pause(); error ? reject(error) : resolve(value)
    }
    const data = chunk => { if (bytes.length + chunk.length > 8192) finish(Error('input too large')); else bytes = Buffer.concat([bytes, chunk]) }
    const end = () => { try { finish(null, JSON.parse(bytes.toString('utf8'))) } catch { finish(Error('invalid input')) } }
    const fail = () => finish(Error('input failed'))
    process.stdin.on('data', data); process.stdin.once('end', end); process.stdin.once('error', fail)
  })
  if (!request || Array.isArray(request) || Object.keys(request).sort().join(',') !== 'data_dir,uid'
    || !Number.isSafeInteger(request.uid) || request.uid <= 0 || request.uid > 0xfffffffe
    || typeof request.data_dir !== 'string' || request.data_dir === '/' || request.data_dir !== path.resolve(request.data_dir)
    || Buffer.byteLength(request.data_dir) > 4096 || /[\u0000-\u001f\u007f]/.test(request.data_dir)) throw Error('invalid input')
  stage = 'verify_source'
  const source = await verifyLinuxUserPreparationSource(root)
  stage = 'load_fixed_preparation'
  const { prepareLinuxUserInstallation } = await import('./lib/linux-user-installation-prepare.mjs')
  const result = await prepareLinuxUserInstallation(source, request)
  console.log('[crabot-user-sandbox] 本人安装与平台设施准备已核验。请从原 Crabot 入口正常启动，实际运行策略和业务仍由本次启动重新核验。')
  console.log(JSON.stringify(result))
} catch (error) {
  const detail = typeof error?.user_prepare_stage === 'string' && /^[a-z_]{1,48}$/.test(error.user_prepare_stage) ? error.user_prepare_stage : stage
  const code = typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'NOT_READY'
  const anchorFailure = detail === 'prepare_platform' && ['user_base_anchor_unknown', 'user_base_anchor_unverified'].includes(error?.install_reason)
  let repair = '请保留原数据、登记和额度；管理员检查完整匹配只读包、有限宿主准备环境及原执行平台诊断后，从原准备入口显式重试。本次不降级、不清账或重做业务。'
  if (detail === 'verify_original_core') {
    repair = '请先从本人原安装运行 crabot status 并查看数据目录里的 user-sandbox/startup.log。管理员核对 crabot-execution.service 中原实例的启动和停止记录，确认原 Core 已停止后再重试准备。'
  } else if (anchorFailure) {
    repair = '请管理员用 systemctl status crabot-execution-network.service 核对原进程，并与 /var/lib/crabot-execution/user-base.json 的原启动记录比对。保留记录和额度，确认原效果后从个人准备入口重试。'
  }
  console.error('[crabot-user-sandbox] 管理员准备失败，阶段=' + detail + '，原因=' + code + '。' + repair)
  process.exitCode = 64
} finally { clearTimeout(deadline) }
