# Crabot 沙盒安全改造交接

日期：2026-12-08；更新：2026-12-09（Asia/Shanghai）

## 当前工作树

- 工作树：`/private/tmp/crabot-harness-sandbox-admin-20261208`
- 分支：`feat/harness-sandbox-admin-20261203`
- 本轮 15 秒修复前 HEAD：`bcd9bf63`；后续以实际 git 日志核对。
- 当前包含已确认首次保护等待的源码修复；继续前读取实际 git 状态。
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

1. 用户 2026-12-09 已确认首次模块 15 秒方案及其它待确认推荐项；八份方案的确认记录和 Module Manager 0.2.12 已由独立文档工作树发布，docs main `f1456e4`。不再重复索取这些确认。
2. 首次派发前等待已实现，只覆盖固定 Agent、Memory。新增 21 项通过，相邻六组共 93 项通过、1 项平台跳过，Core 类型检查和构建通过；尚未做含修复的新正式包 VM 验收。见 `linux-system-initial-module-protection-wait-source-20261209.json`。
3. 已确认的开机自启/管理员互斥已完成源码接入，真实跨进程锁与临时管理员作业验证通过，Core 122 项及 CLI 29 项通过。正式包待复验；早期退出诊断也已完成源码和 61 项定向验证，正式协议为 System 0.1.15 / Control 0.1.74，旧数据格式不变；新包实机待验。共享开机中断续作也已完成源码，见 `linux-system-interrupted-shared-boot-source-20261209.json`；Core 联合 1,281 项、最终定向 43 项及 CLI 137 项通过。先合包本次四项已完成修复取得真实 VM 反馈，旧开机实例显式结算仍待实施。先更新相应正式协议，再补回归和代码；原故障证据与账本保持，不通过删除记录解锁。
4. 原在途响应专项第五轮完整通过，前四轮失败仍保留。第三轮的短暂 BACKEND_UNAVAILABLE 后模块停止是本次等待修复的来源；具体后端子检查仍未知。原 CLI 90 秒健康期限及资源保护不变。
5. P119 独立副本已通过真实有头 Chrome、桌面点击、文件交接及真实资源硬限额；不等于原 SOURCE_UNSETTLED 故障现场已恢复。先合并当前已确认修复，再用新正式 ARM64 包重现原故障与恢复。完整链路前不提产品 PR。

P119 关键证据还包括 `linux-arm64-p119-paired-early-start-diagnostics-20261208.json`、`linux-arm64-p119-structured-controller-exit-20261208.json`、`linux-arm64-p119-real-work-hard-limit-20261208.json`、`linux-arm64-p119-three-instance-elastic-pool-20261208.json` 和 `linux-arm64-p119-scoped-workspace-recovery-20261208.json`。

同封签 P119 已补齐计划脚本五种结果的正式 API 实机复验，包括成功、仅 stderr、非零退出、超时和输出超限。真实 Bash 的 AppArmor、1.5 核／1.25 GiB／零 swap／192 PIDs、原工作区、原来源/trigger/摘要和投递目标均通过。六次真实 Git 持久交付，在线归还及后续复用通过，Root/Core/Agent 原代保持，最终工作资源归零并正常关机。证据为 `linux-arm64-p119-real-scheduled-script-20261208.json`。成功副本为 `/private/tmp/cq-p119-schedules.tbcu_5s3/lima`，已停止；夹具为 evidence 同级 `input/p119-arm64-schedules.3pybwm_3`。第一轮夹具未观察到 Bash 即结束，未记录完整进程时序；后续实测活动标记早于 Bash 启动，改为有界等待实际进程后通过。第二轮把普通聊天账本用于 `system-tasks`，已由只读停机盘证实消息落盘，业务未重放。两轮均已保存原盘和记录。

12 月 9 日同封签 P119 在独立副本通过后台 Bash 的 `setsid`／双重派生和普通 Kill 验收。另一个副本通过父命令自然退出：不用 Kill，实际子进程和原工作域在 Worker 提交完成前已清空。每轮 6 个实际存活进程的归属、任务目录和强制 AppArmor 已核对，另一实例保持同一 Git 进程后取得持久交付，本人新 Git 复用原工作位和相同额度，成果保持。Root/Core/Agent 原代保持，在线及最终工作计数归零，宿主最低分别 48.42／48.27 GiB、无新增 swap。两副本均正常关机，原盘保持。

后台 Bash 副本为 `/private/tmp/cq-p119-bg-shell.ft_dvaem/lima`，夹具为 `input/p119-arm64-bg-shell.48u6ztgh`，证据为 `linux-arm64-p119-real-bg-shell-and-detached-tree-20261209.json`。自然退出副本为 `/private/tmp/cq-p119-natural-shell.n34p9lnj/lima`，夹具为 `input/p119-arm64-natural-shell.kdfznpkj`，证据为 `linux-arm64-p119-real-natural-shell-exit-and-detached-tree-20261209.json`。原报告直接和递归枚举同一 cgroup 的重复 PID 保持，证据各列 6 个去重 PID。自然退出该轮子进程将标准流转到 `/dev/null`，未覆盖后代故意保持输出管道打开；外部 CLI Worker 和其它 P5 分支仍未完成。远端 main 再查仍为 `89f86a83`，封包源码和当前分支均已包含，记录在自然退出夹具的 `main-readback.json`。

在途响应专项的五份副本均已正常停止并保留原盘。首轮 `input/p119-arm64-late-tool.xnwchege` 误用 Manager trace 格式；关机盘只读按原指令及三个调用 ID 核实明确未执行。第二轮 `faor39ra` 因 A 恢复未健康失败；第三轮 `rsimw1wh` 保存了当前保护和模块时间线，重现同一失败。第四轮 `u6dzgyl0` 在模块修复前因夹具未刷新 B 的登录收到 401，已修正。第五轮 `fvlg4vd7` 在 `/private/tmp/cq-p119-late-tool.z4vtxodd/lima` 完整通过，批量恢复作业 `859bdd6a-4cf5-47c4-9bd9-81bb7e9ae33b` 两实例已启动，随后两份实际 Git 有持久投递，旧 Worker 模型请求保持一次、原 Bash 无副作用、在线及最终工作资源归零。BOOT/engine/uplink 原代保持，Root/server 是显式修复的新代；模型响应为合成 loopback，产品门禁、Worker 和 Git 为实际运行。宿主最低 47.54 GiB、内存压力正常、无新增 swap，donor 不变。证据 `linux-arm64-p119-inflight-tool-refusal-and-repair-20261209.json` 保留全部失败并核对 60 份文件摘要。会话 `75406`、`47411`、`33975`、`48566` 均以 1 完成；`68161` 以 0 完成；均不能继续轮询。

随后仅修正已确认修复指引的可见性：system mode 的新鲜 `ready` 观察也显示检查两个模块、只重启 stopped 项和管理员核验的步骤。原后端原因消失时，原诊断内的指引也会消失。前端先红后绿、13 项回归、类型检查及 Vite 构建通过，没有自动启停或新增请求。源入口与构建包摘要保存在 `admin-ready-module-repair-guidance-20261209.json`；不是新正式发行包或 GUI 实机验收。MM 与 Admin 源码仍与 P119 封包完全相同：cutover 消费一次凭据后发起自动启动；保护拒绝后，Admin 的切换重试只对账原标记并等待 Agent，不再创建模块。不能把重放已撤销的 cutover 凭据当修法，自动补启动涉及生命周期语义，需按已列规则确认。

本轮还只读核对了 Engine hooks 的实际装配：Builtin Worker 只注册固定内部 handler，子 Agent 追加固定内部 handler；普通命令 hook 的宿主 spawn 前有 system 拒绝门禁，尚无受管执行资格。不通过给测试额外注册任意命令来声称正式入口已支持，也不把它与外部 Codex/Claude 原生 hooks 混为一项。证据为 `linux-arm64-p119-hook-registration-readonly-review-20261209.json`。

## 12 月 9 日 P120 和旧账来源进展

- P120 的干净输入为 `a3d1b42716c4a4bcfa2acaec92b8a08214e45d55`，包位于 `/Volumes/CrabotP118Fresh/crabot-p120-p66pp73g/`；seal `95b3d762fa3ff2be01630ae76e5cc56c23f13f8a30221b525f256ec657f5c83c`，包 SHA-256 `c0ab6099bd07053c7e5d37201f89cc4472b5ee25a83252a463817f2b663bbe61`，1,737,693,494 字节。32,972 项清单和三个 ARM64 入口已独立核验，不能因包生成而报告实机链路通过。
- 构建客体日志有输出校验、退出 0 和 kernel power down；宿主 launcher 未确认预期关机回调，按失败保存，未篡改原日志。独立验证见 `linux-arm64-p120-source-package-proof-20261209.json`。构建脚本目录 `/private/tmp/crabot-p120-arm64.gm31tk79`，原 VM 系统盘一直只读。
- 两轮正式 VM 输入在 evidence 同级 `input/p120-arm64-formal.m3aek6wy` 和 `input/p120-arm64-formal.qitvt8t3`。首轮夹具早读 status 退出，未升级；第二轮标准暂存触发宿主 pressure=2 后由原保护停止，无新增 swap、正常关机。两份 qcow 写层先按完整原字节重建校验，再释放 RAM 副本；配方和 literals.gz 位于各自 `stopped-cow-recovery/`。basis 是上面的精确 P120 包，已有 evidence 目录同名物理磁盘副本并复核摘要。用 `input/restore-p120-trial-cow-20261209.py <恢复目录> --basis <物理包路径>` 已再次核验两份完整重建；默认只核验，输出须显式指定新物理磁盘文件且保留 40 GiB。原 RAM 包仍保留，新增的 `/Volumes/CrabotP120QA`（16 GiB）已安全卸载；原 P119 donor 不变。
- 当前实机不足以继续标准完整暂存；计入本轮包和恢复材料后物理可用约 42 GiB，建议可用达到约 55 GiB（再腾约 14 GiB），且需先复查 pressure=1、无新增 swap。不要再次用大量 RAM 写层绕过宿主余量，也不要提高原健康期限或撤销保护。
- 资源恢复前继续已获批准的旧实例显式结算。`execution-prior-boot-source.ts` 只核对原 SQL 的身份、资源集合及域/承诺/租约；`execution-managed-core-record.ts` 沿原启动器做纯检查。新增 `execution-prior-boot-objects.ts` 只核原计划/创建收据、当前 boot 库存及两个完整容器 ID 的原归属和停止事实，缺字段或 404 继续拒绝；所有材料在查询后重核。新增 `execution-prior-boot-native-exit.ts` 实际观察原进程、所有 cgroup、临时单元、域挂载及通道，查询前后复核 host boot/namespace 和原路径，健康兄弟的其它挂载可继续变化。源码通过 55 项对象用例、38 项 native 适配器用例和原来源 21 项，执行保护联合 67 组 1,396 项通过，Node 22 类型检查及构建通过。只读适配器的 native 用例使用受控 OS 模拟，不是 Linux 真机退出证明；Root/CLI 尚未接入。仍需 peer 权限和同实例互斥、固定有界删除意图、非强制精确移除、SQLite 原子结算/未知提交读回/内存同步、原设施复验及正式包验收。见 `linux-system-prior-boot-observations-source-20261209.json`。
- docs `81f44e4` 已直接推 main，并同步普通参考副本，定义新 `recover_instance`、`ExecutionInstanceRecovered` 和 `provision.prior_boot_settlement` 的确切字段（System 0.1.18 / Control 0.1.77）。源码帧、Root-only gate、同 UID busy、超时计费、客户端严格回执和 CLI 目标/管理员锁已接；默认正式工厂没有 recover handler，仍返回 NOT_READY，不具备真实结算。`prepared:false` 只在可信已结算回执后给原 user add；unknown 明确原材料保留、额度结果仍需核验，不谎称 SQL 必定回滚。原库存再对齐固定排序和 Server 的 12,672 ID 上限。四项协议类型逐字对齐，Core 68 组 1,441 项、CLI 86 项通过，Node 22 构建通过。见 `linux-system-prior-boot-recovery-interface-source-20261209.json`。下一步实现固定有界意图、精确非强制删除、SQLite 未知提交读回与原子内存同步，再连原设施复验；不新增 SQL kind 或变更 schema 2，不给普通 add/stop 增权。
- 继续复查发现 P120 的 Python `_retained_boot_ids` 仍硬拒绝 v2。已在实际策略代码先复现，再只兼容已批准的 v2 当前库存投影；完整来源和中断资格由原 Node boot journal 验证，本消费者仍核实际 peer、当前 binding/操作/库存摘要/数量和 server 阶段。29 项策略及固定原始上游的 12 项补丁回归通过；新包必须重新从原始上游生成 Server 补丁及其摘要标记，不能复用旧 `.execution-runtime/server` 的标记。真实 VM 两种中断及后续普通开机仍待新包验证。见 `linux-system-boot-v2-python-inventory-source-20261209.json`。固定原始上游可用 `/input/p109-arm64-desktop.HjHfDEVs/upstream-pinned-for-regressions/OpenSandbox-release-1.2.1`（相对于验收根目录），其 11 项补丁输入已 check；官方原归档仍在 `downloads/opensandbox-release-1.2.1-official-20261129.tar.gz`。
- SQLite 结算基础已补 `ExecutionPlatformState.validateChanges`（原行/字节/行数的只读预检）和 `commitAndConfirm`（单次原 CAS 事务，再经独立只读连接、完整目标行、原 DB 身份/profile/data_version、无遗留 journal、文件及父目录同步确认）。普通 `commit` 保持；新方法拒绝只读、空/语义未改及此前已阻断状态，不重试 SQL。真实 SQLite 提交后由受控适配器丢失回执的用例通过；FULL、回滚、部分合成效果、外部写入/替换、所有者和 fsync/journal 负例保持阻断。17 项新增、SQLite 46 项、相邻 79 项、执行保护 68 组 1,458 项及构建通过。没有 Root 结算调用或内存发布接入。见 `linux-system-sql-commit-confirmation-source-20261209.json`。下一步仍是固定本人意图/非强制完整 ID 删除、原 SQL proof 变更集及发布对应内存，再连原设施复验。宿主最新仍约 41.5 GiB、pressure=2、swapouts=7813738；main `5ccf9fb6` 已由 `93650e56` 无冲突合入，Windows 安装门禁 3 项通过。

- 精确删除/原 SQL 变更集/内存发布组件已通过源码回归。`execution-prior-boot-removal.ts` 只移除原两种完整容器 ID，派发前同步保存阶段，只有实际读回消失才记录 absent，丢响应或保存失败可沿原派发续核；`executionPriorBootSettlementChanges` 保留原出生证明并形成一笔 SQL。SQLite registry/ledger 只在完整 after 行和原投影仍吻合后耦合同步内存，没有第二次 SQL；金额只归还本人原 C，兄弟不改。69 组 1,486 项及构建通过，详见 `linux-system-prior-boot-removal-and-settlement-memory-source-20261209.json`；引擎为受控适配器、SQLite 为真实临时库，不是 VM 归还证明。正式 Root 仍未接 handler；继续固定本人意图、完成证明与设施来源桥接，再做正式包。宿主最新可用 43,441,756 KiB，pressure=2，swapouts=7813738。

## Linux x64 原生资格进度

- 当前有 P09 Linux x64 发行包和仿真客机组装证明，但那不是原生 AMD64 实机验收。
- P09 的运行资格函数只认可 ARM64；x64 在保护启动准入和公开预览转换预检均被正确拒绝。因此不能用 P09 宣称 Linux x64 正式链路通过。
- 原生测试载体已取得。临时分支 `test/sandbox-x64-kvm-preflight-20261208` 的 [CI 48074949093](https://github.com/smilefufu/crabot/actions/runs/48074949093) 在 GitHub Ubuntu 24.04 runner 内用 `-accel kvm -cpu host` 启动 4 核、12 GiB 客体，不允许 TCG 回退。固定 Canonical 镜像 SHA-256 为 `d80fe50055e780901549d0dfab203551d79e31cb0fa9ac2b4d45efa1e8a51052`。同一持久盘完成两次不同 boot ID 的启动和正常关机，持久标记保持，cgroup 实际限额与回收通过，AppArmor 内核已启用。该轮未安装 Crabot。
- 载体证明为 `linux-x64-native-kvm-guest-reboot-20261208.json`。临时测试工作树为 `/private/tmp/crabot-x64-kvm-preflight-20261208`，远端测试分支 HEAD 为 `5838cc76`。[CI 48083529168](https://github.com/smilefufu/crabot/actions/runs/48083529168) 已另行核实 9 项系统工具和实际 AppArmor 允许/拒绝，临时策略已移除、客体正常关机。客体启动、官方 apt 准备和关机合计 21.625 秒，外层 runner 准备另计。两轮夹具失败与修复均留在 `linux-x64-native-install-prerequisites-20261208.json`。
- 正式安装原稿 `input/linux-x64-p09-native-install-guest-20261208.py` 与原 SHA 保持。新版 `input/linux-x64-p09-native-install-guest-aligned-20261208.py` 和 `input/linux-x64-p09-native-install-host-20261208.py` 已补齐只读载体准备，精确验证原包后加 477 个零字节对齐扇区，客体核验容量、只读属性、原包摘要和填充。8 项本地合成输入检查通过，坏摘要、大小不符和软链接拒绝，已有文件保持。证据为 `linux-x64-p09-prepared-install-carrier-20261208.json`。仅准备夹具，未复制原包、再上传或启动原生安装；仍需完成已授权输入的下载重组及实际鉴权，不能把脚本存在记成正式安装通过。CI 默认只读凭据首轮未取到草稿元数据，但未留存具体 HTTP 分类。用户已于 2026-12-09 明确批准精确 P09 安装包外传，现已完成。
- 草稿 Release `473825419` 保持未发布；27 个分块和清单已实际上传，远端大小及 SHA-256 全部匹配。凭据仅用于宿主下载步骤，10 项传输/组装检查通过。临时分支 `936bef8e` 的 CI `48177274573` 已完成原生 KVM 正式安装基线：15 步、227.822 秒、五项固定服务实际硬限额、正常关机；产品 x64 资格门禁仍关闭，双实例 MCP/重启/额度验收继续。首轮 `48176365867` 在下载连接断开，未安装；有限 GET 重试修复后 13 项传输检查通过。新证据 `linux-x64-p09-native-formal-install-20261209.json`。证据 `linux-x64-p09-authorized-draft-upload-20261209.json`，不能把上传或 CI 触发当业务验收。
- 原生业务仍须按正式时限运行 Linux system 安装、整机恢复、管理员批量启动、真实双实例 Git、管理后台故障恢复、退出回收及额度复用。不得用 ARM 主机上的 x64 CPU 仿真代替。

相关记录：`PROGRESS.md` 第 382 行起；证据 `linux-x64-p09-p119-package-proof-20261208.json`、`linux-x64-p09-native-host-preflight-targets-20261208.json`。当前宿主最近实测 `/System/Volumes/Data` 可用约 49 GiB，但这是本交接时刻的读数；执行前重新测量。历史试验最低保护线为 40 GiB，并同时检查内存压力。

## 跨平台和 user mode 后续

- Linux user mode：已完成真实 cgroup v2 / systemd 用户管理器限额前置验证，以及 Polkit 原生本人认证挑战验证；正式 Crabot 本机设置服务、管理后台关闭入口和完整 Core→Agent→MCP 仍未接通。方案已于 2026-12-09 确认：`2026-12-06-linux-user-sandbox-integration-design.md`。
- macOS user mode：已完成 Virtualization.framework 私有 Linux 客体、文件协作和资源采样原型；不是正式产品集成。方案已于 2026-12-09 确认：`2026-12-06-macos-user-sandbox-integration-design.md`。
- Windows：现有 UTM 测试 VM 是 ARM64 Windows 11，用于 MXC/Job 的原生 API 和 GUI 验收；不等于 x64。P117 只读介质与验收材料已备好，Guest Agent 不可用，必要时通过 UTM GUI 登录。尚未完成正式包端到端验收。
- Windows 用户已完成 UTM 登录，CUA 实际确认进入桌面。`utmctl exec` 正文仍为 OSStatus -2700、Guest Agent 未运行或未安装，外层 0 不能记作命令成功。无需再次要求登录，继续通过 GUI 与原 P117 只读介质完成本机原生测试；原 `36` 登录前记录保留。
- 外部 Worker 仍未取得完整准入。固定执行器和受管 Codex 会话的分项通过，不等于正式 Worker 可用。`2026-12-05-managed-codex-human-approval-design.md` 已于 2026-12-09 确认，正式接入和验收待完成，不能从 Manager 的 `respond_to_worker_ui` 推定人类授权，也不能据材料齐备开放当前 `EXECUTION_POLICY_UNSUPPORTED` 门禁。
- 开源 OpenSandbox 仍是已选底座；Crabot 自有受限 Root 控制服务负责 system mode 身份、资源总账和准入。保持此前确认的本地管理边界，不把本轮扩大到无关管理网络或存储迁移。

## 文档仓与规格状态

`crabot-docs` 是独立 Git 仓。此次任务使用的隔离副本为 `/private/tmp/crabot-harness-safety-docs-20261203`；其 `protocol-system.md` 与 `protocol-execution-control.md` 已与当时 `origin/main` 对齐。真实嵌套文档仓 `/Users/fufu/codes/playground/crabot/crabot-docs` 有其它本地工作，未经核对不得 reset、rebase 或清理。

此前已只更新真实文档仓的远端引用至 `8ce2d45`，本地分支和 WIP 未改。隔离副本补回该提交的原实施计划和 `protocol-execution-safety.md`，不得再用旧的 `93e5e95` 缓存计划安排剩余验收。

12 月 9 日用独立文档工作树 `/private/tmp/crabot-docs-initial-module-wait-jj3m6ycq/checkout` 从 `8ce2d45` 仅发布上述首次模块等待草案到文档仓 main：`9cc729f32f51a97def938ced9abf8bc31a77b421`。实际 push 已完成，正式协议未改。原文档仓本地 HEAD、状态及 182 份未提交/未跟踪文件摘要前后相同；原快照为同级 `original-wip.json`。隔离普通文档副本中也保留同 SHA 草案，并补回 `8ce2d45` 的完整 `protocol-module-manager.md` 以便核对相邻启动契约。用户 2026-12-09 已明确回复同意，随后以 `f1456e4` 发布八份确认记录、Module Manager 0.2.12 和实施计划；此处原待确认状态已解除。

已获确认并实施/验收的系统转换设计包括：升级保护平台交接、旧 system 安装首次保护转换、Linux x64 公开预览版的本人 UID IPC 绑定。需要接手时先按当前文档状态确认，不要仅凭旧对话推定新增设计点已获批准。

## 接手步骤

1. 从 `/private/tmp/crabot-harness-sandbox-admin-20261208` 继续，先运行 `git status --short --branch`，确认分支和工作区；检查 `origin/main` 是否已前进。不要切换到默认语音工作树。
2. 先读 `PROGRESS.md` 第 352 行起的 P117/P119 及最新验证记录、对应证据 JSON，以及上面列出的已确认实施计划。P117 已通过；不要重复消耗 VM 资源。
3. 开 VM 前重新采样宿主磁盘和内存压力，确认留有足够余量；只在用户已批准的隔离 VM 或合格的原生 x64 环境测试。优先使用原盘的独立副本，保留 donor 和故障现场。
4. 按已确认方案继续启动协调、早期诊断、共享开机续作和旧开机结算；先更新对应正式协议，按协议实现、定向回归、正式包验收。
5. 使用已实测的原生 x64 KVM 载体验收正式包。P09 外传已获明确许可且上传完成，继续验证实际鉴权下载和安装，不将载体测试冒充产品验收。
6. 在途响应专项已有一次同封签完整通过和间歇失败的当次保护事实，保留成功与失败的区别，不反复跑健康片段代替待决实现。继续闭合间歇模块启动失败、P119 产品级启动并发/早期诊断、原未结算域恢复及 x64 正式链路，再完成 Linux/macOS/Windows user mode 及资源/管理后台跨平台验收。以上已有书面方案均已获准，不重复询问；新的独立设计才另行按规则处理。每项保留包摘要、平台和架构、投递及资源账本证据，不重开故障原盘重放业务。
7. **全部正式链路通过之前不要提 PR。** 不要为了“推进”把未确认设计或待验收平台包装成已完成。
