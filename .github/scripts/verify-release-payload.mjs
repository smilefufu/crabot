#!/usr/bin/env node
/**
 * 校验 release staging 目录是否包含全部运行时载荷。
 *
 * 背景：打包脚本用 `--exclude='*.md'` 剔文档，只给 builtin-skills/ 开了 include 白名单，
 * 结果 crabot-admin/builtins/skills/ 下的 SKILL.md 全被剔掉（issue #43）——目录还在、
 * 内容没了，Admin 启动时一个内置 skill 都注册不上。这类"白名单漏一条"人眼 review 挡不住，
 * 打包后直接比对源码与 staging。
 *
 * 用法：node .github/scripts/verify-release-payload.mjs <stagingDir>
 * 退出码：0 = 完整，1 = 有缺失（打印缺失清单）
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { createRequire } from 'node:module'
import { verifyWindowsExecutionBindings, verifyWindowsExecutionPrograms, verifyWindowsMxcPayload } from '../../scripts/desktop/windows-mxc-payload.mjs'
import runtime from '../../scripts/lib/scrapling-runtime.cjs'
import computerUseRuntime from '../../scripts/lib/computer-use-runtime.cjs'

const stagingDir = process.argv[2]
if (!stagingDir) {
  console.error('usage: verify-release-payload.mjs <stagingDir>')
  process.exit(2)
}

const repoRoot = process.cwd()

/** 递归列出目录下所有文件（返回相对 repoRoot 的路径，统一用 / 分隔） */
function listFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...listFiles(full))
    else out.push(relative(repoRoot, full).split(sep).join('/'))
  }
  return out
}

// 1. 两处 skill 载荷：源码里有多少个文件，包里就得有多少个（含 references/*.md）
const skillPayload = [
  ...listFiles(join(repoRoot, 'crabot-admin', 'builtin-skills')),
  ...listFiles(join(repoRoot, 'crabot-admin', 'builtins')),
]

// 2. 其余运行时必需文件（有过漏打前科或缺了就起不来的）
const required = [
  'cli.mjs',
  'package.json',
  'crabot-client/package.json',
  'crabot-client/dist/index.js',
  'crabot-client/dist/contracts/index.js',
  'crabot-native/build/Release/crabot-native.node',
  ...(process.platform === 'win32' ? ['crabot-native/build/Release/crabot-hidden-console.exe'] : []),
  'install.sh',
  'LICENSE',
  'scripts/start.mjs',
  'scripts/prepare-shared-requests.mjs',
  'scripts/upgrade-lib/shared-requests.mjs',
  'crabot-agent/shared_request_version',
  'crabot-agent/dist/manager/request-upgrade.js',
  'crabot-admin/dist/shared-request-impact.js',
  'scripts/check-release.mjs',
  'scripts/lib/release-package.mjs',
  'scripts/lib/toolchain.mjs',
  'scripts/installer-deps.mjs',
  'scripts/prepare-memory.mjs',
  'scripts/lib/install-network.mjs',
  'scripts/lib/memory-deps.mjs',
  'scripts/lib/run-bounded.mjs',
  'scripts/prepare-computer-use.mjs',
  'scripts/lib/computer-use-runtime.cjs',
  'scripts/computer-use/runtime.json',
  'crabot-mcp-tools/dist/computer-use/service.js',
  'crabot-mcp-tools/dist/computer-use/runtime-guard.js',
  'crabot-mcp-tools/dist/lsp/main.js',
  'scripts/prepare-scrapling.mjs',
  'scripts/lib/scrapling-runtime.cjs',
  'scripts/lib/scrapling-prepare.mjs',
  'scrapling-runtime.json',
  'scripts/lib/registry.mjs',
  'scripts/lib/web-port.mjs',
  'scripts/lib/system-boot-autostart.mjs',
  'scripts/lib/system-controller-diagnostics.mjs',
  'crabot-agent/crabot-module.yaml',
  'crabot-memory/schema_version',
  'crabot-memory/uv.lock',
]

const expected = [...new Set([...skillPayload, ...required])].sort()
const missing = expected.filter((rel) => !existsSync(join(stagingDir, rel)))

if (existsSync(join(stagingDir, 'crabot-mcp-tools/dist/git'))) {
  throw new Error('Release still contains the retired server in crabot-mcp-tools/dist/git')
}

if (missing.length > 0) {
  console.error(`[verify-release-payload] 缺少 ${missing.length} 个运行时文件：`)
  for (const m of missing) console.error(`  - ${m}`)
  process.exit(1)
}

if (process.platform === 'win32') await verifyWindowsExecutionPrograms(repoRoot, stagingDir)
const stagedRequire = createRequire(join(resolve(stagingDir), 'package.json'))
const native = stagedRequire('./crabot-native/build/Release/crabot-native.node')
if (native.inspectProcess(process.pid)?.pid !== process.pid) throw new Error('Release native process helper cannot inspect its own runtime')
if (process.platform === 'win32') {
  if (process.arch === 'x64') await verifyWindowsMxcPayload(stagingDir)
  const owner = stagedRequire('./scripts/lib/windows-execution-owner.cjs')
  if (typeof owner.createWindowsMxcExecutionOwner !== 'function' || typeof owner.unpreparedWindowsExecutionReasons !== 'function') {
    throw new Error('Release Windows execution owner is incomplete')
  }
  const originals = stagedRequire('./scripts/lib/windows-work-originals.cjs')
  const registration = stagedRequire('./scripts/lib/windows-work-registration.cjs')
  if (typeof originals.prepareWindowsWorkOriginals !== 'function' || typeof originals.openWindowsWorkOriginals !== 'function'
    || typeof originals.recoverWindowsWorkOriginals !== 'function' || typeof registration.prepareDesktopWorkAccount !== 'function'
    || typeof registration.recoverDesktopWorkAccount !== 'function') {
    throw new Error('Release Windows work journal is incomplete')
  }
  const observer = stagedRequire('./scripts/lib/windows-work-observer.cjs')
  if (typeof observer.createWindowsWorkObserver !== 'function' || typeof observer.confirmWindowsWorkExit !== 'function') throw new Error('Release Windows work observer is incomplete')
  const binding = stagedRequire('./scripts/lib/process-identity.cjs')
  verifyWindowsExecutionBindings(native, binding)
}
runtime.loadRuntime(stagingDir, { full: true })
computerUseRuntime.loadRuntime(stagingDir, { full: true })

console.log(`[verify-release-payload] OK：${expected.length} 个运行时文件齐全（其中 skill 载荷 ${skillPayload.length} 个）`)
