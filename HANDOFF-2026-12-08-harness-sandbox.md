# Crabot 沙盒安全改造交接

日期：2026-12-08（Asia/Shanghai）

## 当前工作树

- 工作树：`/private/tmp/crabot-harness-sandbox-admin-20261208`
- 分支：`feat/harness-sandbox-admin-20261203`
- 交接前 HEAD：`29c5614b`（P119 持锁与双实例 Git 验证记录）
- 交接前工作区干净。
- 最近核对的 `origin/main`：`89f86a8385882f6b773f3852c0d04bddeca2c4b5`，当时 HEAD 基于该提交；继续前重新核对远端。

桌面默认工作目录 `/Users/fufu/codes/playground/crabot` 当前在无关的 `deploy/voice-channel-v2-20261011` 分支，并带有未提交语音改动。不要在该目录切分支、清理或改写这些文件；继续使用上面的沙盒工作树。

## 用户目标和边界

整体目标是让 Crabot 在不同操作系统和部署模式下默认受保护，避免 agent 未经人类知情留下风险，同时以宿主硬限制避免资源耗尽。system mode 必须有保护才能运行；user mode 默认开启保护，允许本人经严重警告长期关闭，并能明显看到状态和一键恢复。资源池应按整机可用量稳健分配，空闲实例释放后可供活动实例复用；MCP 并行度要受本实例可用资源约束。普通用户的修复提示应可直接操作。

明确范围约束：

- 磁盘配额和存储迁移暂缓。
- 未经用户确认，不实现状态机、权限、启动所有权或恢复语义的新方案。
- 用户明确要求：完整链路通过前不提产品 PR；此限制仍生效。
- 当前工作重点是 Linux system mode，再继续 Linux x64、user mode 与其它 OS 资格验收。

## 已完成：P117 ARM64 完整链路

用户此前要求的 P117 整机恢复、双实例真实 Git MCP、额度回收复用和管理后台故障恢复，已在 ARM64 正式包完成，不必重复跑同一项：

- 正式安装通过 15 步首次准备；整机重启通过 13 步恢复，A 自动恢复，B 由管理员批量启动。
- 重启前后各完成两轮双实例真实 Git MCP；第二轮复用原工作位并归还额度。实测每个工作域为 1.5 核、1.25 GiB、零 swap、192 PIDs。
- Chrome 管理后台实测共享服务故障：新任务返回 503，保留原承诺和租约。服务恢复后旧工作域未核实退出前拒绝启动；确认退出并归还额度后仅恢复 A，点击「重新核验」后显示就绪，新 Git 有持久投递回执。
- 收尾时工作域、承诺、租约和容器均归零，VM 正常关机。
- 该轮宿主可用磁盘最低 40.91 GiB；后续使用 VM 前仍要重新检查磁盘和内存压力。

记录：`PROGRESS.md` 第 352–358 行；核心证据：
`/Users/fufu/.codex/visualizations/2026/11/20/01a1f977-2cc7-7322-84ce-033a75b60061/sandbox-qualification-20261122/evidence/linux-arm64-p117-full-chain-20261208.json`

## 最新 Linux system mode 状态：P119

P119 的大部分 Linux ARM64 验收已通过，包括正式初始化、整机恢复、双实例真实 Git、共享资源池回收复用、实际 CPU/内存/PID 限额、本人文件交接、工作区故障恢复和真实桌面。相关结果均记在 `PROGRESS.md` 第 362–380 行及同一 evidence 目录。

最近一次独立副本实测：在验收夹具临时持有现有维护锁时，自动启动 A 成功；抢先提交的管理员批量启动约 5.52 秒后退出，未创建作业或维护记录，B 保持停止。释放锁后，正式批量入口跳过健康 A 并启动 B。两实例完成两轮真实 Git，第二轮复用原工作位；停止后工作域、承诺、租约和容器均归零。原盘保持不变，宿主磁盘最低 48.01 GiB，未增加 swap。

证据：

- `/Users/fufu/.codex/visualizations/2026/11/20/01a1f977-2cc7-7322-84ce-033a75b60061/sandbox-qualification-20261122/evidence/linux-arm64-p119-real-maintenance-lock-and-git-20261208.json`
- `/Users/fufu/.codex/visualizations/2026/11/20/01a1f977-2cc7-7322-84ce-033a75b60061/sandbox-qualification-20261122/evidence/linux-arm64-p119-real-boot-and-batch-overlap-20261208.json`

尚未完成或不可宣称通过：

1. 同次开机自启与管理员批量作业的产品级协调尚未实现。现有锁的夹具验证已通过，但 Root 尚未接入共享互斥权。
2. Root 观察到本人控制器早期退出时只记录 `DEADLINE_EXCEEDED`，没有当次失败项。合成目录权限拒绝已复现，systemd 原生日志可定位退出，但管理员诊断尚未接线。
3. 以上两项属于设计语义变更，文档仓的两份方案目前状态均为“待确认”。在用户确认前不得实现：
   - `/private/tmp/crabot-harness-safety-docs-20261203/superpowers/specs/2026-12-08-linux-system-boot-autostart-maintenance-coordination-design.md`
   - `/private/tmp/crabot-harness-safety-docs-20261203/superpowers/specs/2026-12-08-linux-system-controller-early-diagnostic-design.md`
4. P119 有头浏览器曾在 `starting` / `SOURCE_UNSETTLED` 恢复路径遇到阻断；后续 P119 独立副本已完成真实 Chrome 桌面和点击验收，但原故障盘现场仍须保留，不能把独立副本结果等同于原盘已恢复。

P119 关键证据还包括 `linux-arm64-p119-paired-early-start-diagnostics-20261208.json`、`linux-arm64-p119-structured-controller-exit-20261208.json`、`linux-arm64-p119-real-work-hard-limit-20261208.json`、`linux-arm64-p119-three-instance-elastic-pool-20261208.json` 和 `linux-arm64-p119-scoped-workspace-recovery-20261208.json`。

## Linux x64 原生资格阻塞

- 当前有 P09 Linux x64 发行包和仿真客机组装证明，但那不是原生 AMD64 实机验收。
- P09 的运行资格函数只认可 ARM64；x64 在保护启动准入和公开预览转换预检均被正确拒绝。因此不能用 P09 宣称 Linux x64 正式链路通过。
- 当前 host 是 ARM64 Mac；本地自托管 runner 数量为 0。已评估可用 4 vCPU、16 GiB x64 云实例候选，但尚无已接入、可独立重启的原生 Linux x64 测试机。
- 下一个跨越 x64 门禁的要求：取得原生 x64 环境后，按正式时限运行 Linux system 安装、整机恢复、管理员批量启动、真实双实例 Git、管理后台故障恢复、退出回收及额度复用。不能用 QEMU/仿真结果代替。

相关记录：`PROGRESS.md` 第 382 行起；证据 `linux-x64-p09-p119-package-proof-20261208.json`、`linux-x64-p09-native-host-preflight-targets-20261208.json`。当前宿主最近实测 `/System/Volumes/Data` 可用约 49 GiB，但这是本交接时刻的读数；执行前重新测量。历史试验最低保护线为 40 GiB，并同时检查内存压力。

## 跨平台和 user mode 后续

- Linux user mode：已完成真实 cgroup v2 / systemd 用户管理器限额前置验证，以及 Polkit 原生本人认证挑战验证；正式 Crabot 本机设置服务、管理后台关闭入口和完整 Core→Agent→MCP 仍未接通。设计稿待确认：`2026-12-06-linux-user-sandbox-integration-design.md`。
- macOS user mode：已完成 Virtualization.framework 私有 Linux 客体、文件协作和资源采样原型；不是正式产品集成。设计稿待确认：`2026-12-06-macos-user-sandbox-integration-design.md`。
- Windows：现有 UTM 测试 VM 是 ARM64 Windows 11，用于 MXC/Job 的原生 API 和 GUI 验收；不等于 x64。P117 只读介质与验收材料已备好，Guest Agent 不可用，必要时通过 UTM GUI 登录。尚未完成正式包端到端验收。
- 开源 OpenSandbox 仍是已选底座；Crabot 自有受限 Root 控制服务负责 system mode 身份、资源总账和准入。保持此前确认的本地管理边界，不把本轮扩大到无关管理网络或存储迁移。

## 文档仓与规格状态

`crabot-docs` 是独立 Git 仓。此次任务使用的隔离副本为 `/private/tmp/crabot-harness-safety-docs-20261203`；其 `protocol-system.md` 与 `protocol-execution-control.md` 已与当时 `origin/main` 对齐。真实嵌套文档仓 `/Users/fufu/codes/playground/crabot/crabot-docs` 有其它本地工作，未经核对不得 reset、rebase 或清理。

已获确认并实施/验收的系统转换设计包括：升级保护平台交接、旧 system 安装首次保护转换、Linux x64 公开预览版的本人 UID IPC 绑定。需要接手时先按当前文档状态确认，不要仅凭旧对话推定新增设计点已获批准。

## 接手步骤

1. 从 `/private/tmp/crabot-harness-sandbox-admin-20261208` 继续，先运行 `git status --short --branch`，确认分支和工作区；检查 `origin/main` 是否已前进。不要切换到默认语音工作树。
2. 先读 `PROGRESS.md` 第 352–382 行、P117/P119 证据 JSON，以及上面列出的两份待确认设计。P117 已通过；不要重复消耗 VM 资源。
3. 开 VM 前重新采样宿主磁盘和内存压力，确认留有足够余量；只在用户已批准的隔离 VM 或合格的原生 x64 环境测试。优先使用原盘的独立副本，保留 donor 和故障现场。
4. 对 P119 两个待确认设计先逐项取得用户确认；获批后再更新独立 `crabot-docs` 仓中的对应协议和设计记录，按协议实现、定向回归、正式包验收。
5. 同步继续寻找/接入原生 Linux x64 环境，不能将 ARM VM 仿真、容器或云规格页面冒充实机验收。
6. 依次补齐 P119 产品级启动并发/早期诊断、原故障恢复、x64 正式链路，再完成 Linux/macOS/Windows user mode 及资源/管理后台跨平台验收。每项保留包摘要、平台和架构、结果投递证据、退出与资源账本证据。
7. **全部正式链路通过之前不要提 PR。** 不要为了“推进”把未确认设计或待验收平台包装成已完成。
