# Crabot 沙盒安全改造交接

日期：2026-12-08；更新：2026-12-09（Asia/Shanghai）

## 当前工作树

- 工作树：`/private/tmp/crabot-harness-sandbox-admin-20261208`
- 分支：`feat/harness-sandbox-admin-20261203`
- 本轮开始前 HEAD：`2f9724ea`（P119 在途指令拒绝与不完整恢复记录）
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
5. 旧开机实例结算方案仍待确认：`/private/tmp/crabot-harness-safety-docs-20261203/superpowers/specs/2026-12-07-linux-system-prior-boot-instance-settlement-design.md`。当前实现保留原运行代及尚未结算的额度，不得通过删除记录或重建账本解锁。以上三份 system mode 设计的具体确认问题已发送，尚未收到答复。
6. 在途模型响应专项第五轮取得一次完整通过，但间歇启动失败未修复。第三轮已认证 Admin 时间线在自动启动 Agent、Memory 失败时观察到 A 为 `not_ready / BACKEND_UNAVAILABLE`，约两秒后变为 `ready`，两个模块仍停止；B 完整健康，原批量作业失败。后端具体子检查未确定，不从通用 `SERVICE_UNAVAILABLE` 推断连接失败。第五轮沿原管理员 CLI 修复后，两实例批量恢复直接成功，完成新双实例真实 Git、持久投递和额度归还；预备的 Admin 模块重启分支未执行，不声称该分支在本场景通过。90 秒健康期限及安全门禁未改，原失败仍是失败。
7. 间歇模块启动的最小修复已写为 `2026-12-09-linux-system-initial-module-protection-wait-design.md`，状态待确认、未实施；单独的确认问题已发出。建议仅在固定 Agent、Memory 的本次首次进程派发前，各允许一次 15 秒只读等待，尊重人类启停和原运行代，超时不自动复活。不能用这项确认替代前三项 system mode 设计，也不能重试整个启动流程或重放已撤销的 cutover 凭据。原 CLI 90 秒期限、必要保护和限额不变。

P119 关键证据还包括 `linux-arm64-p119-paired-early-start-diagnostics-20261208.json`、`linux-arm64-p119-structured-controller-exit-20261208.json`、`linux-arm64-p119-real-work-hard-limit-20261208.json`、`linux-arm64-p119-three-instance-elastic-pool-20261208.json` 和 `linux-arm64-p119-scoped-workspace-recovery-20261208.json`。

同封签 P119 已补齐计划脚本五种结果的正式 API 实机复验，包括成功、仅 stderr、非零退出、超时和输出超限。真实 Bash 的 AppArmor、1.5 核／1.25 GiB／零 swap／192 PIDs、原工作区、原来源/trigger/摘要和投递目标均通过。六次真实 Git 持久交付，在线归还及后续复用通过，Root/Core/Agent 原代保持，最终工作资源归零并正常关机。证据为 `linux-arm64-p119-real-scheduled-script-20261208.json`。成功副本为 `/private/tmp/cq-p119-schedules.tbcu_5s3/lima`，已停止；夹具为 evidence 同级 `input/p119-arm64-schedules.3pybwm_3`。第一轮夹具未观察到 Bash 即结束，未记录完整进程时序；后续实测活动标记早于 Bash 启动，改为有界等待实际进程后通过。第二轮把普通聊天账本用于 `system-tasks`，已由只读停机盘证实消息落盘，业务未重放。两轮均已保存原盘和记录。

12 月 9 日同封签 P119 在独立副本通过后台 Bash 的 `setsid`／双重派生和普通 Kill 验收。另一个副本通过父命令自然退出：不用 Kill，实际子进程和原工作域在 Worker 提交完成前已清空。每轮 6 个实际存活进程的归属、任务目录和强制 AppArmor 已核对，另一实例保持同一 Git 进程后取得持久交付，本人新 Git 复用原工作位和相同额度，成果保持。Root/Core/Agent 原代保持，在线及最终工作计数归零，宿主最低分别 48.42／48.27 GiB、无新增 swap。两副本均正常关机，原盘保持。

后台 Bash 副本为 `/private/tmp/cq-p119-bg-shell.ft_dvaem/lima`，夹具为 `input/p119-arm64-bg-shell.48u6ztgh`，证据为 `linux-arm64-p119-real-bg-shell-and-detached-tree-20261209.json`。自然退出副本为 `/private/tmp/cq-p119-natural-shell.n34p9lnj/lima`，夹具为 `input/p119-arm64-natural-shell.kdfznpkj`，证据为 `linux-arm64-p119-real-natural-shell-exit-and-detached-tree-20261209.json`。原报告直接和递归枚举同一 cgroup 的重复 PID 保持，证据各列 6 个去重 PID。自然退出该轮子进程将标准流转到 `/dev/null`，未覆盖后代故意保持输出管道打开；外部 CLI Worker 和其它 P5 分支仍未完成。远端 main 再查仍为 `89f86a83`，封包源码和当前分支均已包含，记录在自然退出夹具的 `main-readback.json`。

在途响应专项的五份副本均已正常停止并保留原盘。首轮 `input/p119-arm64-late-tool.xnwchege` 误用 Manager trace 格式；关机盘只读按原指令及三个调用 ID 核实明确未执行。第二轮 `faor39ra` 因 A 恢复未健康失败；第三轮 `rsimw1wh` 保存了当前保护和模块时间线，重现同一失败。第四轮 `u6dzgyl0` 在模块修复前因夹具未刷新 B 的登录收到 401，已修正。第五轮 `fvlg4vd7` 在 `/private/tmp/cq-p119-late-tool.z4vtxodd/lima` 完整通过，批量恢复作业 `859bdd6a-4cf5-47c4-9bd9-81bb7e9ae33b` 两实例已启动，随后两份实际 Git 有持久投递，旧 Worker 模型请求保持一次、原 Bash 无副作用、在线及最终工作资源归零。BOOT/engine/uplink 原代保持，Root/server 是显式修复的新代；模型响应为合成 loopback，产品门禁、Worker 和 Git 为实际运行。宿主最低 47.54 GiB、内存压力正常、无新增 swap，donor 不变。证据 `linux-arm64-p119-inflight-tool-refusal-and-repair-20261209.json` 保留全部失败并核对 60 份文件摘要。会话 `75406`、`47411`、`33975`、`48566` 均以 1 完成；`68161` 以 0 完成；均不能继续轮询。

随后仅修正已确认修复指引的可见性：system mode 的新鲜 `ready` 观察也显示检查两个模块、只重启 stopped 项和管理员核验的步骤。原后端原因消失时，原诊断内的指引也会消失。前端先红后绿、13 项回归、类型检查及 Vite 构建通过，没有自动启停或新增请求。源入口与构建包摘要保存在 `admin-ready-module-repair-guidance-20261209.json`；不是新正式发行包或 GUI 实机验收。MM 与 Admin 源码仍与 P119 封包完全相同：cutover 消费一次凭据后发起自动启动；保护拒绝后，Admin 的切换重试只对账原标记并等待 Agent，不再创建模块。不能把重放已撤销的 cutover 凭据当修法，自动补启动涉及生命周期语义，需按已列规则确认。

本轮还只读核对了 Engine hooks 的实际装配：Builtin Worker 只注册固定内部 handler，子 Agent 追加固定内部 handler；普通命令 hook 的宿主 spawn 前有 system 拒绝门禁，尚无受管执行资格。不通过给测试额外注册任意命令来声称正式入口已支持，也不把它与外部 Codex/Claude 原生 hooks 混为一项。证据为 `linux-arm64-p119-hook-registration-readonly-review-20261209.json`。

## Linux x64 原生资格进度

- 当前有 P09 Linux x64 发行包和仿真客机组装证明，但那不是原生 AMD64 实机验收。
- P09 的运行资格函数只认可 ARM64；x64 在保护启动准入和公开预览转换预检均被正确拒绝。因此不能用 P09 宣称 Linux x64 正式链路通过。
- 原生测试载体已取得。临时分支 `test/sandbox-x64-kvm-preflight-20261208` 的 [CI 48074949093](https://github.com/smilefufu/crabot/actions/runs/48074949093) 在 GitHub Ubuntu 24.04 runner 内用 `-accel kvm -cpu host` 启动 4 核、12 GiB 客体，不允许 TCG 回退。固定 Canonical 镜像 SHA-256 为 `d80fe50055e780901549d0dfab203551d79e31cb0fa9ac2b4d45efa1e8a51052`。同一持久盘完成两次不同 boot ID 的启动和正常关机，持久标记保持，cgroup 实际限额与回收通过，AppArmor 内核已启用。该轮未安装 Crabot。
- 载体证明为 `linux-x64-native-kvm-guest-reboot-20261208.json`。临时测试工作树为 `/private/tmp/crabot-x64-kvm-preflight-20261208`，远端测试分支 HEAD 为 `5838cc76`。[CI 48083529168](https://github.com/smilefufu/crabot/actions/runs/48083529168) 已另行核实 9 项系统工具和实际 AppArmor 允许/拒绝，临时策略已移除、客体正常关机。客体启动、官方 apt 准备和关机合计 21.625 秒，外层 runner 准备另计。两轮夹具失败与修复均留在 `linux-x64-native-install-prerequisites-20261208.json`。
- 正式安装原稿 `input/linux-x64-p09-native-install-guest-20261208.py` 与原 SHA 保持。新版 `input/linux-x64-p09-native-install-guest-aligned-20261208.py` 和 `input/linux-x64-p09-native-install-host-20261208.py` 已补齐只读载体准备，精确验证原包后加 477 个零字节对齐扇区，客体核验容量、只读属性、原包摘要和填充。8 项本地合成输入检查通过，坏摘要、大小不符和软链接拒绝，已有文件保持。证据为 `linux-x64-p09-prepared-install-carrier-20261208.json`。仅准备夹具，未复制原包、再上传或启动原生安装；仍需完成已授权输入的下载重组及实际鉴权，不能把脚本存在记成正式安装通过。CI 默认只读凭据首轮未取到草稿元数据，但未留存具体 HTTP 分类。安装包外传授权仍待答复。
- 已创建草稿 Release `473825419`，标签 `sandbox-qualification-p09-20261208`，未发布。约 1.8 GB 的 P09 整包上传被本机代理中断。分块方案尚未执行，自动审批要求用户明确授权该文件外传，具体授权问题已经提交。不要把继续验收的泛化许可当作这次审批的答复，也不要绕过拒绝。上传脚本为 `/private/tmp/crabot-upload-p09-parts-20261208.py`。
- 原生业务仍须按正式时限运行 Linux system 安装、整机恢复、管理员批量启动、真实双实例 Git、管理后台故障恢复、退出回收及额度复用。不得用 ARM 主机上的 x64 CPU 仿真代替。

相关记录：`PROGRESS.md` 第 382 行起；证据 `linux-x64-p09-p119-package-proof-20261208.json`、`linux-x64-p09-native-host-preflight-targets-20261208.json`。当前宿主最近实测 `/System/Volumes/Data` 可用约 49 GiB，但这是本交接时刻的读数；执行前重新测量。历史试验最低保护线为 40 GiB，并同时检查内存压力。

## 跨平台和 user mode 后续

- Linux user mode：已完成真实 cgroup v2 / systemd 用户管理器限额前置验证，以及 Polkit 原生本人认证挑战验证；正式 Crabot 本机设置服务、管理后台关闭入口和完整 Core→Agent→MCP 仍未接通。设计稿待确认：`2026-12-06-linux-user-sandbox-integration-design.md`。
- macOS user mode：已完成 Virtualization.framework 私有 Linux 客体、文件协作和资源采样原型；不是正式产品集成。设计稿待确认：`2026-12-06-macos-user-sandbox-integration-design.md`。
- Windows：现有 UTM 测试 VM 是 ARM64 Windows 11，用于 MXC/Job 的原生 API 和 GUI 验收；不等于 x64。P117 只读介质与验收材料已备好，Guest Agent 不可用，必要时通过 UTM GUI 登录。尚未完成正式包端到端验收。
- Windows 12 月 9 日复查仍在密码登录页。`utmctl status` 实际为 started；`exec ... --cmd cmd.exe /c ver` 外层返回 0，正文仍报告 OSStatus -2700、Guest Agent 未运行或未安装，不能记为 Windows 命令成功。原生 UTM 截图在唤醒显示后证实密码页，未输入凭据或重启 VM。新记录为 `windows-utm/36-login-and-guest-agent-recheck-20261209.json`，前次 `35` 记录保持，原登录交接仍待完成；未重复发送登录问题。
- 外部 Worker 仍未取得完整准入。固定执行器和受管 Codex 会话的分项通过，不等于正式 Worker 可用。`2026-12-05-managed-codex-human-approval-design.md` 仍为待确认，不能从 Manager 的 `respond_to_worker_ui` 推定人类授权，也不能据材料齐备开放当前 `EXECUTION_POLICY_UNSUPPORTED` 门禁。
- 开源 OpenSandbox 仍是已选底座；Crabot 自有受限 Root 控制服务负责 system mode 身份、资源总账和准入。保持此前确认的本地管理边界，不把本轮扩大到无关管理网络或存储迁移。

## 文档仓与规格状态

`crabot-docs` 是独立 Git 仓。此次任务使用的隔离副本为 `/private/tmp/crabot-harness-safety-docs-20261203`；其 `protocol-system.md` 与 `protocol-execution-control.md` 已与当时 `origin/main` 对齐。真实嵌套文档仓 `/Users/fufu/codes/playground/crabot/crabot-docs` 有其它本地工作，未经核对不得 reset、rebase 或清理。

此前已只更新真实文档仓的远端引用至 `8ce2d45`，本地分支和 WIP 未改。隔离副本补回该提交的原实施计划和 `protocol-execution-safety.md`，不得再用旧的 `93e5e95` 缓存计划安排剩余验收。

12 月 9 日用独立文档工作树 `/private/tmp/crabot-docs-initial-module-wait-jj3m6ycq/checkout` 从 `8ce2d45` 仅发布上述首次模块等待草案到文档仓 main：`9cc729f32f51a97def938ced9abf8bc31a77b421`。实际 push 已完成，正式协议未改。原文档仓本地 HEAD、状态及 182 份未提交/未跟踪文件摘要前后相同；原快照为同级 `original-wip.json`。隔离普通文档副本中也保留同 SHA 草案，并补回 `8ce2d45` 的完整 `protocol-module-manager.md` 以便核对相邻启动契约。仍须等该书面方案的明确回复后才编码。

已获确认并实施/验收的系统转换设计包括：升级保护平台交接、旧 system 安装首次保护转换、Linux x64 公开预览版的本人 UID IPC 绑定。需要接手时先按当前文档状态确认，不要仅凭旧对话推定新增设计点已获批准。

## 接手步骤

1. 从 `/private/tmp/crabot-harness-sandbox-admin-20261208` 继续，先运行 `git status --short --branch`，确认分支和工作区；检查 `origin/main` 是否已前进。不要切换到默认语音工作树。
2. 先读 `PROGRESS.md` 第 352 行起的 P117/P119 及最新验证记录、对应证据 JSON，以及上面列出的待确认设计。P117 已通过；不要重复消耗 VM 资源。
3. 开 VM 前重新采样宿主磁盘和内存压力，确认留有足够余量；只在用户已批准的隔离 VM 或合格的原生 x64 环境测试。优先使用原盘的独立副本，保留 donor 和故障现场。
4. 对 P119 的启动协调、早期诊断和旧开机结算三份待确认设计先逐项取得用户确认；获批后再更新独立 `crabot-docs` 仓中的对应协议和设计记录，按协议实现、定向回归、正式包验收。
5. 使用已实测的原生 x64 KVM 载体验收正式包。先核实包外传授权和实际可用的鉴权读取方式，不将载体测试冒充产品验收。
6. 在途响应专项已有一次同封签完整通过和间歇失败的当次保护事实，保留成功与失败的区别，不反复跑健康片段代替待决实现。继续闭合间歇模块启动失败、P119 产品级启动并发/早期诊断、原未结算域恢复及 x64 正式链路，再完成 Linux/macOS/Windows user mode 及资源/管理后台跨平台验收。影响生命周期/恢复语义的修复仍先经过已列出的书面确认门禁。每项保留包摘要、平台和架构、投递及资源账本证据，不重开故障原盘重放业务。
7. **全部正式链路通过之前不要提 PR。** 不要为了“推进”把未确认设计或待验收平台包装成已完成。
