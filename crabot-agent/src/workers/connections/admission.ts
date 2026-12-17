/**
 * Worker operation connection admission（P6-B plan §7；protocol-agent-v3 §6.5）。
 *
 * 每次 spawn/resume/handoff 当前调用内实时解析连接：
 * - admin_provider：经调用方注入的 resolver 走 Admin `resolve_worker_connection`
 *   （callSensitive + runtime bearer，无 RpcTraceContext，不缓存给下一操作）；
 * - native_account/existing_host：无 Admin 往返，零注入（credential 走 CLI 原生 store）。
 *
 * 产出的 env/runtime file 只在本操作内存活；runtime 目录 finally 清理。
 */

import { promises as fs, lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { CODEX_ADMIN_PROVIDER_KEY_ENV } from 'crabot-shared/dist/agent-worker-terminal.js'
import { installedPersonalExecutionPlatform } from '../../engine/execution-protection.js'
import { writeSensitiveFileAtomic } from '../provision/materialize.js'
import type { ActivationRegistry } from '../activation-registry.js'
import type { CLIWorkerImplId, WorkerConnectionConfig, WorkerImplId, WorkerImplementationStatus } from '../types.js'
import { findTranslator } from './registry.js'
import { RuntimeFileSet } from './runtime-file.js'
import type { ResolvedWorkerConnection } from './types.js'

export interface WorkerConnectionAdmission {
  /** 注入 child env 的最小连接字段（codex admin_provider 含 CODEX_HOME 指向 runtime 目录）。 */
  readonly env: Record<string, string>
  /** 本次操作的 connection revision（spawn 前与 registry binding 最终比对用）。 */
  readonly connectionRevision?: string
  readonly connectionMode?: WorkerConnectionConfig['mode']
  assertCurrent?(): void
  dispose(): Promise<void>
}

const NOOP_ADMISSION: WorkerConnectionAdmission = { env: {}, dispose: async () => {} }

async function verifyCodexEndpoint(target: string, endpoint?: string): Promise<void> {
  const original = lstatSync(target, { throwIfNoEntry: false })
  if (!original) return
  const mismatch = () => new Error('Codex 原服务地址已变更或无法核实，请检查后台模型或新建任务。')
  if (!original.isFile()) throw mismatch()
  try {
    const saved = parseToml(await fs.readFile(target, 'utf8')) as {
      model_provider?: string
      model_providers?: Record<string, { base_url?: string; env_key?: string }>
    }
    const provider = saved.model_providers?.['crabot-admin']
    if (saved.model_provider === 'crabot-admin' && endpoint && provider?.base_url === endpoint
      && provider.env_key === CODEX_ADMIN_PROVIDER_KEY_ENV) return
  } catch { /* 不把旧配置内容带进错误。 */ }
  throw mismatch()
}

export async function admitWorkerConnection(
  registry: ActivationRegistry,
  impl: WorkerImplId,
  deps: {
    /** 化身归属标签（workerId）——runtime 目录名携带，供启动 sweep 识别孤儿。 */
    operationLabel?: string
    resolveAdminProviderConnection: (impl: CLIWorkerImplId, expectedPolicyRevision: number) => Promise<{
      connection: ResolvedWorkerConnection
      connection_revision: string
      policy_revision: number
    }>
    runtimeRoot: string
  },
): Promise<WorkerConnectionAdmission> {
  if (impl === 'builtin') return NOOP_ADMISSION
  const status: WorkerImplementationStatus = registry.getStatus(impl) // not ready 在 spawn gate 已拦
  const policy = registry.getPolicy(impl)
  const changed = () => new Error('worker connection revision changed for ' + impl + '; retry after next config pull')
  const { policy_revision, connection_revision, connection_mode } = status
  const assertCurrent = () => {
    const current = registry.getStatus(impl)
    if (!current.enabled || !current.ready || !current.installed || !connection_revision
      || current.policy_revision !== policy_revision || registry.getSnapshot().revision !== policy_revision
      || current.connection_revision !== connection_revision || current.connection_mode !== connection_mode) throw changed()
  }
  assertCurrent()
  if (!policy?.connection || policy.connection.mode !== connection_mode) throw changed()
  const translator = findTranslator(impl, policy.connection.mode)
  if (!translator) throw changed()
  if (connection_mode === 'admin_provider') {
    const resolved = await deps.resolveAdminProviderConnection(impl, policy_revision)
    assertCurrent()
    if (resolved.policy_revision !== policy_revision || resolved.connection_revision !== connection_revision) throw changed()
    const injection = translator.buildInjection({ connection: resolved.connection })
    if (injection.runtimeFiles && Object.keys(injection.runtimeFiles).length > 0) {
      // agent_runtime_file 的 CODEX_HOME 按 **worker** 持久（config.toml 只含 env_key 引用，
      // 不含 credential 明文；真正的 key 在进程 env）：rollout/session 跨化身延续，
      // resume 才找得到 session。每次操作原子覆写内容（连接轮换即更新）。
      // 无 operationLabel（verify 等真一次性操作）才用 op 目录 + dispose。
      if (deps.operationLabel) {
        const home = path.join(deps.runtimeRoot, deps.operationLabel)
        if (!path.isAbsolute(home) || path.dirname(home) !== deps.runtimeRoot || path.basename(home) !== deps.operationLabel) {
          throw new Error('cannot verify worker runtime path')
        }
        if (process.platform === 'win32') {
          await fs.mkdir(deps.runtimeRoot, { recursive: true })
          if (realpathSync(deps.runtimeRoot) !== deps.runtimeRoot) throw new Error('cannot verify worker runtime path')
          if (!lstatSync(home, { throwIfNoEntry: false })) {
            require('../../../../scripts/lib/process-identity.cjs').createPrivateDirectory(home)
          }
        } else {
          await fs.mkdir(home, { recursive: true, mode: 0o700 })
        }
        const original = lstatSync(home, { bigint: true })
        const assertHome = () => {
          assertCurrent()
          const current = lstatSync(home, { bigint: true })
          if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino || realpathSync(home) !== home
            || (process.platform === 'win32' ? !require('../../../../scripts/lib/process-identity.cjs').isPrivateDirectory(home)
              : Number(current.uid) !== process.getuid!() || (Number(current.mode) & 0o777) !== 0o700)) {
            throw new Error('cannot verify private worker runtime directory')
          }
        }
        for (const [relative, content] of Object.entries(injection.runtimeFiles)) {
          const target = path.resolve(home, relative)
          if (path.dirname(target) !== home) throw new Error('cannot verify worker runtime file')
          assertHome()
          if (impl === 'codex' && relative === 'config.toml' && installedPersonalExecutionPlatform()) {
            await verifyCodexEndpoint(target, resolved.connection.endpoint)
            assertHome()
          }
          await writeSensitiveFileAtomic(target, content)
        }
        assertHome()
        return {
          env: { ...injection.env, CODEX_HOME: home },
          connectionRevision: connection_revision, connectionMode: connection_mode, assertCurrent: assertHome,
          dispose: async () => {}, // worker 级持久，终态不清理（resume 依赖）
        }
      }
      const files = await RuntimeFileSet.create(deps.runtimeRoot, injection.runtimeFiles)
      return {
        env: { ...injection.env, CODEX_HOME: files.root },
        connectionRevision: connection_revision, connectionMode: connection_mode, assertCurrent,
        dispose: () => files.dispose(),
      }
    }
    return { env: injection.env, connectionRevision: connection_revision, connectionMode: connection_mode, assertCurrent, dispose: async () => {} }
  }

  // native_account / existing_host：零注入，revision 由 registry 状态面给出
  const injection = translator.buildInjection({})
  return { env: injection.env, connectionRevision: connection_revision, connectionMode: connection_mode, assertCurrent, dispose: async () => {} }
}
