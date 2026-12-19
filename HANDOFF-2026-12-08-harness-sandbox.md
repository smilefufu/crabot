# Crabot 沙盒安全改造交接

日期：2026-12-08；更新：2026-12-09（Asia/Shanghai）

## 当前工作树

- 工作树：`/private/tmp/crabot-harness-sandbox-admin-20261208`
- 分支：`feat/harness-sandbox-admin-20261203`
- 当前正式包源码：`47ae55b2`；执行保护主体检查点 `c6552547`，后续含本地冷加载修复。文档提交不等于产品代码变化或正式包验收。
- 当前 P124 Linux ARM64 正式主链已通过；Linux 独立专项和其它平台仍待验证。下面保留历史依据，以文末最新 P124 结论和待办为准。
- 最近已合入 `origin/main`：`4ca6c11155e8459b6c45a1248bf848df645c6ac3`，合入点 `ac213026` 无冲突；相对于 `c6552547` 仅进度和交接文档变化，继续前重新核对远端。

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

## Linux system mode 历史基线：P119

P119 的大部分 Linux ARM64 验收已通过，包括正式初始化、整机恢复、双实例真实 Git、共享资源池回收复用、实际 CPU/内存/PID 限额、本人文件交接、工作区故障恢复和真实桌面。相关结果均记在 `PROGRESS.md` 第 362–380 行及同一 evidence 目录。

最近一次独立副本实测：在验收夹具临时持有现有维护锁时，自动启动 A 成功；抢先提交的管理员批量启动约 5.52 秒后退出，未创建作业或维护记录，B 保持停止。释放锁后，正式批量入口跳过健康 A 并启动 B。两实例完成两轮真实 Git，第二轮复用原工作位；停止后工作域、承诺、租约和容器均归零。原盘保持不变，宿主磁盘最低 48.01 GiB，未增加 swap。

证据：

- `/Users/fufu/.codex/visualizations/2026/11/20/01a1f977-2cc7-7322-84ce-033a75b60061/sandbox-qualification-20261122/evidence/linux-arm64-p119-real-maintenance-lock-and-git-20261208.json`
- `/Users/fufu/.codex/visualizations/2026/11/20/01a1f977-2cc7-7322-84ce-033a75b60061/sandbox-qualification-20261122/evidence/linux-arm64-p119-real-boot-and-batch-overlap-20261208.json`

尚未完成或不可宣称通过：

1. 用户 2026-12-09 已确认首次模块 15 秒方案及其它待确认推荐项；八份方案的确认记录和 Module Manager 0.2.12 已由独立文档工作树发布，docs main `f1456e4`。不再重复索取这些确认。
2. 首次派发前等待已实现，只覆盖固定 Agent、Memory。新增 21 项通过，相邻六组共 93 项通过、1 项平台跳过，Core 类型检查和构建通过；尚未做含修复的新正式包 VM 验收。见 `linux-system-initial-module-protection-wait-source-20261209.json`。
3. 已确认的开机自启/管理员互斥、早期退出诊断、共享开机中断续作和旧实例显式结算均已接入源码；当前正式协议为 System 0.1.18 / Control 0.1.77。原故障证据与账本保持，不通过删除记录解锁。源码联调及新包前置条件见下方「12 月 9 日 P120 和旧账来源进展」，实机验收仍待新正式包。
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

**资源阻塞已自行解除；P122 升级、冷启动与双 Git 复用通过，新发现的恢复接线缺陷已完成源码修复。** 用户已明确要求自行清理本任务生成的垃圾后继续，不再要求用户腾空间。前几轮实际采样分别保留，不把 RAM 或 APFS 共享块估算当物理回收总量。最新 31 层旧 x64 仿真构建/预览数据完整无损归档并逐字节读回，展开层回收约 7.287 GiB；重复只读探针介质又回收约 71 MiB。续跑前可用约 58.7 GiB，55 GiB 启动线、40 GiB 运行线和内存余量门禁未放宽。业务 Docker、无关工作树、原盘、Windows VM/ISO 未动。见 `owned-x64-emulation-chain-archival-result-20261209.json` 与 `owned-p122-readonly-media-retirement-20261209.json`。

**当前没有运行中的 VM 或 exec。P124 正式主链 `input/p124-arm64-formal.8juvut_y` / `37731` 已以 0 完成，最终只读检查 `69976` 也完成并回收重复介质；不要再轮询这些旧会话。原生组包和所有清理均已结束。** 原会话 `52767` 退出 1，不能再轮询。`input/p123-arm64-formal.35b9u8i1` 的 15 步升级、13 步冷恢复、批量双实例、两轮真实 Git 持久交付和同额度/工作位复用通过；在本版真实 Git 中断后，显式恢复 A 到达 `verify_native_exit` 并返回 `OUTCOME_UNKNOWN`。恢复阶段正常关机，原测试断电仍只有 `arm-crash` 一次。六节点只读诊断 `readonly-recover-refusal.mq9n_l06/readback.json` 确认没有结算意图文件，B 全部原记录、承诺、租约保留，两 Core 仍是原 boot 的出生记录。共享保护和认证 Root 已就绪，此次拒绝是后续 native 退出检查，不是先前缓存认领或运输未发布问题。

两轮独立诊断后，P124 已完成原生组包与正式复验；最终通过记录见文末。诊断使用 P119 → P122 `.g6_4g42b` → P123 故障盘只读基底和唯一新观察写层，未派发恢复或业务，安装代码未改。原因、源码回归与待回收的第二轮小写层见文末。该段历史包为 `841f49a9fc51dd4abb46e8f75cd3006bed590211`；当前 P124 为 47ae55b2，ARM64 主链已通过，其余验收仍未完成，不提产品 PR。

P123 原生组包 `input/p123-arm64-native.ktndksh_` / `63112` 已以 0 完成并正常关机。先实际确认原 A 健康、正式停双 Core/C归零及固定平台，再在 1 核/3 GiB 单元重建 Work；三项对应编译产物完整覆盖，原后端及缓存、公共声明和 Web 逐字节保持。33,007 项库存、三份 ARM64 ELF、实际冷加载（含修复后的 Recovery 模块）、版本入口和宿主独立逐项导出核验通过。包位于 `input/p123-native-archives/p123-ktndksh_/crabot-0.0.0-sandbox-arm64-20261209p123-system-linux-arm64.tar.gz`，1,737,817,512 字节，SHA `a7121a651a511938ce6ecaac0371ed0ef015e5c10fbaa55f9a6d1ce9c1e0b2c9`，seal `172e55675ee73eb9f613af0e2c2fde8bd8cbf63b7749d7313e57c1a93c242707`。Work `sha256:5251cc3896c6c25ebcd1395fc32e0e827a6cc2656a5c3da11039439d8a24b12d`，2,218,014,720 字节，SHA `660782708e8599b0e245c2ff7d41998655bc36d521ba512ef16fdaa79935c863`。该成功 builder.qcow2 在重核成品、无句柄/进程/后继及原盘不变后已回收，实测释放 8,526,589,952 字节（约 7.94 GiB），可用约 56.38 GiB；成品/输入/日志保留。`66314` 清理会话也已完成 0。证据 `linux-arm64-p123-native-package-20261209.json` 和 `owned-p123-successful-builder-retirement-20261209.json`；没有对业务链预先写通过。

`p122-arm64-settlement-recheck.edh0ty8w` / `69756` 已退出 1 并正常关机。更早 `.n0y2y2vq` / `56444`、`.6o5bjzcc` / `98129`、`.g6_4g42b` / `24233` 均已结束，不再轮询；原故障盘与日志保持。

P122 的已通过证据：15 步正式升级、原登记保持及目标冷启动；第一次续跑 `.6o5bjzcc` 的两轮双实例真实 Git 持久投递、父组 B+C/角色内核限额、原工作位与额度回收再复用通过。随后只有一次实际测试断电，A/B 当时都是运行 Core，因此新 boot 两者正确 SOURCE_UNSETTLED，B 原承诺/租约保持。夹具的 B+C 比较、整体 CLI exit 1 误抹掉其它实例状态、A 自动健康的错误前提都已修正并保留失败。`.n0y2y2vq` 过早在 Root 发布前请求，读取日志与 SQLite 证明没有结算意图或改账。所有只读诊断均无网络、不回放 ext4、不启动产品服务；重复启动介质读取后自动回收。

`.edh0ty8w` 加入最多 95 秒、每秒一项、原生 peer/代际核验的 get_core 只读等待后，Root 已有可信应答，正式 recover A 仍报 NOT_READY。完整原日志在该 case 的 `readonly-recover-refusal.r1v901ei`；Root 明确记录 `[crabot-execution-recovery] uid=62178 stage=verify_target code=NOT_READY`，没有本人结算文件。实际 Root 工厂只先认领 control/anchor；engine/server/uplink 的缓存由后端核验认领。恢复入口却先执行依赖缓存的可用性门禁，随后才核验后端；全部 Core 受阻时没有其它调用打破这个循环。

本次仅修上述已确认恢复契约内的顺序：先核所有者、请求和原目标，再执行原固定后端只读核验，随后所有原网络、维护、原退出和改账前检查保持。源码 `execution-prior-boot-recovery.ts` 和两项回归已改，21 项先红后绿、15 组共 407 项及 Core 类型/构建通过。公共 `.d.ts` 未变。源码证明 `linux-system-prior-boot-fresh-backend-qualification-order-source-20261209.json`；`input/p122-priorboot-qualification-order-20261209` 保留 red/green 与完整相关回归日志。Core 重编译还刷新两份无关模块的四个 sourcemap，新包不带入；只覆盖 recovery.js、recovery.js.map、recovery.d.ts.map 三项，保留其它原字节。

此前 P123 使用 P122 `.g6_4g42b` 已核实正常关闭、Core idle、C/租约归零的位置作为只读基底。组包时先等待共享服务完整结束、按原管理入口停两个实例，再停该丢弃客机的固定平台服务，避免与组包竞争；正式构建器重建匹配 Work，完整库存/后端缓存/原生入口/正常关机及独立核验必须通过。随后从干净同源位置走正式升级，在 P123 自己的真实 Git 中形成中断并验证 A 的显式结算、A 健康时 B 结算、额度复用及普通下一次开机。P122 的旧未知工作不跨发行升级。现有 P122 故障不热写代码。后续共享 uplink/server 中断、早期 90/91、首次模块 15 秒及其它平台仍按原验收项推进；完整链路通过前不提产品 PR。

历史基底包 `/Volumes/CrabotP118Fresh/p122-nwmbagza/crabot-0.0.0-sandbox-arm64-20261209p122-system-linux-arm64.tar.gz`，1,737,819,911 字节，SHA `bd691b4386a255cf68268c7289032d1c85f96728d6ecb4e588fde5efffe7165a`，seal `c9119f6720cbcb8e463bb253ee48b422292208626a964b48685b24c3ec2f845b`，源码 `6a627bf78b6ba6798efd2ad6dd0a338f3c968b3e`。构建 `input/p122-arm64-native.nwmbagza` 已正常关机，正式构建器重建 Work，原生冷加载先红后绿，原后端及缓存逐字节保持；33,007 项库存、三份 ARM64 程序及版本入口通过。成功 builder.qcow2 已回收，输入、日志和成品保留。原生证据与正式业务证据区分，不提产品 PR。

P122 用例仅修正一处验收准备顺序：在进入 90 秒 held-work 单元和 45 秒真实 Git 持有观察前，先按原 240 秒共享恢复及 95 秒 A 健康窗口等待；生产超时与 held-Git 窗口不变。实际 native proof 通过，15 组坏记录被拒绝；见 `linux-arm64-p122-formal-case-prepared-20261209.json`。P121 原故障盘及三个只读原底上的诊断写层已用 gzip 完整保留，分别附有 `.archive.json` 恢复清单，原展开 qcow 已回收。原 `vm-state/trial.qcow2` 不存在不等于故障数据丢失；先看 `owned-p121-failed-disk-archival-result-20261209.json`，恢复必须保留原 P119 基础盘。历史 P122 case 独立使用 P119 原盘，不依赖这些已归档写层。

历史 P121 第二轮：`/Volumes/CrabotP118Fresh/crabot-p121-9cgsvmeh/crabot-0.0.0-sandbox-arm64-20261209p121-system-linux-arm64.tar.gz`，1,737,760,960 字节，SHA `7fa619e873084905841add040112660654c9fab8d35fe19370fd623a99772be2`，seal `50347c254b80ad66b2bb13a149542168b029b8a4f830546e1a056f33b75780c3`，源码 `ac213026`。原生构建目录 `/private/tmp/crabot-p121-arm64-input-r2-ny_dci7k`，完整核验及正常关机通过，33,007 项清单。正式 case `input/p121-arm64-formal.axkc3y5x` 的会话 `45603` 已退出 1 并正常关机：15 步升级通过，原登记保持、A 恢复、B 停止；随后新开机恢复未就绪，真实双 Git 等阶段尚未运行。原 P119 donor 只读，故障 COW 完整保留。证据 `linux-arm64-p121-formal-upgrade-and-baseline-rejection-20261209.json`，不能重放已通过的升级冒充进展。

冷启动已找到具体加载错误。四轮无网络只读探针确认原 SQLite、升级代及来源摘要、固定配置和单元一致。独立小增量层里的正式开机仍退出；前置检查的热读探针通过。保持原 512 MiB/1 核/64 进程、原干净环境和原模块加载顺序的冷读探针捕获 `ERR_INTERNAL_ASSERTION`：编译后 Core 正在 `require(execution-images.mjs)`，同时准备脚本还在并行加载该 ESM。独立 Node 22.22.3 子进程执行实际 boot 入口的加载语句同样复现。源码只将两组依赖顺序加载；回归先红后绿，安装/诊断相关共 53 项通过，原 Root 冷依赖加载通过。四平台既有 startup-control CI 已加该回归。`input/p121-boot-import-fix-20261209/{red,green}.tap` 保留；首个热读探针自身 `randomUUID` 引用错误也原样保留，不算产品错误。该修复已由 P122 及后续包带入并实机核验，P121 自身不算完整通过。

第一原生候选的启动/正常关机通过，完整性门禁正确拒绝 Python 缓存漂移。证据 `linux-arm64-p121-first-native-bytecode-rejection-20261209.json`：全是 `.pyc`，新增 1,438、改写 189、无缺项；CPython 3.12 新目录最小复现通过，Apple 系统 Python 默认禁写的首次探针不匹配保持。第二轮只修改私有构建脚本的导入 `-B`、现场标志断言和导入后原读取器复核，产品代码和所有校验门禁保持。第一轮完整被拒包在 `/Volumes/CrabotP118Fresh/crabot-p121-xdp70_j1/` 的 `.partial`，重复 4 GiB 传输盘已按「完整候选前缀+全零尾部」逐字节核验回收，全部日志保留。

清理后的历史存档：P117 的原只读整卷暂存文件由 `input/p117-ssd-rehome-20261208/CrabotP117Fresh2.img.gz` 完整保留，原 `/Volumes/CrabotP117Fresh2` 已正常卸载，原字节 SHA 不变；故障 part-02 仍在该整卷里。旧 P112 RAM 客体的所有 40 GiB 字节可从 `input/retired-p112-ram-build-20261209/disk-archive.json` 恢复，**基础是当前保护中的 `/private/tmp/cq-p115-accept-ft2kbtke/lima/qualification/disk`，须保持其原 SHA 和身份**，差异只 26,384,532 字节。P112 原包保存在 `/Volumes/CrabotP108Build/retained-p112-20261209/`；fault part-01 等 18 份材料的逐文件新位置见 `owned-p112-ram-volume-retirement-verified-20261209.json`。不要按已卸载的旧路径认定材料丢失。恢复工具 `input/restore-owned-qualification-image-20261209.py <manifest>` 默认只完整核验；`--output` 只创建新文件，保护已有文件和 40 GiB 余量，不自动挂载/启动。Gzip/差异恢复、已有文件保持、基础变化拒绝的微型检查通过；实际大镜像已由归档作业全部重建核 SHA。

- P120 的干净输入为 `a3d1b42716c4a4bcfa2acaec92b8a08214e45d55`，包位于 `/Volumes/CrabotP118Fresh/crabot-p120-p66pp73g/`；seal `95b3d762fa3ff2be01630ae76e5cc56c23f13f8a30221b525f256ec657f5c83c`，包 SHA-256 `c0ab6099bd07053c7e5d37201f89cc4472b5ee25a83252a463817f2b663bbe61`，1,737,693,494 字节。32,972 项清单和三个 ARM64 入口已独立核验，不能因包生成而报告实机链路通过。
- 构建客体日志有输出校验、退出 0 和 kernel power down；宿主 launcher 未确认预期关机回调，按失败保存，未篡改原日志。独立验证见 `linux-arm64-p120-source-package-proof-20261209.json`。构建脚本目录 `/private/tmp/crabot-p120-arm64.gm31tk79`，原 VM 系统盘一直只读。
- 两轮正式 VM 输入在 evidence 同级 `input/p120-arm64-formal.m3aek6wy` 和 `input/p120-arm64-formal.qitvt8t3`。首轮夹具早读 status 退出，未升级；第二轮标准暂存触发宿主 pressure=2 后由原保护停止，无新增 swap、正常关机。两份 qcow 写层先按完整原字节重建校验，再释放 RAM 副本；配方和 literals.gz 位于各自 `stopped-cow-recovery/`。basis 是上面的精确 P120 包，已有 evidence 目录同名物理磁盘副本并复核摘要。用 `input/restore-p120-trial-cow-20261209.py <恢复目录> --basis <物理包路径>` 已再次核验两份完整重建；默认只核验，输出须显式指定新物理磁盘文件且保留 40 GiB。原 RAM 包仍保留，新增的 `/Volumes/CrabotP120QA`（16 GiB）已安全卸载；原 P119 donor 不变。
- 历史空间阻塞已由本任务自行清理解除；此处 42 GiB 旧采样不再是当前阻塞。当前空间以文末实测及继续前复查为准，不让用户清本任务垃圾，不用大量 RAM 写层绕过保护，不提高健康期限。
- 旧实例显式恢复已完整接入源码工厂：`ExecutionPriorBootInstanceRecovery` 与原 Startup Root-only、同 UID busy 和维护检查组合；所有旧对象只按原完整 ID、非强制精确移除。固定 `/var/lib/crabot-execution/prior-boot-instances/u<uid>.json` 上限 1 MiB，current/previous 有界，保存原完整 SQL/对象/native 来源；对象逐一派发/消失，SQL committing 后只核原提交。清理跨 boot 时保留原目标与进度、重新核同一发行/profile/原账/原私有计划与当前库存，当前 native 退出重验，最终完成证明绑定实际提交 boot。原 SQL 及内存账本/域耦合发布后才唤醒容量；同一完成证明桥接旧来源进入原设施复验，普通 add/stop 不增权，修复不启动 Core/旧业务。重复请求保持后来的 Core 与新 C。71 组 1,548 项、CLI 50 项、Node 22 构建及编译后加载通过；原 Core 空闲/保留出生、部分删除/丢响应、连续两次 boot 续作、已派发 SQL 未证不得重写、完成后的下一次正常恢复等均为源码联调。真实 SQLite/文件，受控引擎/native，模拟 boot；正式 VM/真实 Git/硬限额仍待新包验收。见 `linux-system-prior-boot-installed-root-recovery-source-20261209.json`。上一个本地组件检查点 `f59e9754`。
- 继续复查发现 P120 的 Python `_retained_boot_ids` 仍硬拒绝 v2。已在实际策略代码先复现，再只兼容已批准的 v2 当前库存投影；完整来源和中断资格由原 Node boot journal 验证，本消费者仍核实际 peer、当前 binding/操作/库存摘要/数量和 server 阶段。29 项策略及固定原始上游的 12 项补丁回归通过；新包必须重新从原始上游生成 Server 补丁及其摘要标记，不能复用旧 `.execution-runtime/server` 的标记。真实 VM 两种中断及后续普通开机仍待新包验证。见 `linux-system-boot-v2-python-inventory-source-20261209.json`。固定原始上游可用 `/input/p109-arm64-desktop.HjHfDEVs/upstream-pinned-for-regressions/OpenSandbox-release-1.2.1`（相对于验收根目录），其 11 项补丁输入已 check；官方原归档仍在 `downloads/opensandbox-release-1.2.1-official-20261129.tar.gz`。
- 已从官方原归档（SHA `8fa82c0b…ead2`）独立提取 155 份、1,521,593 字节 Server 源码，原始检查后应用当前补丁，再核完整 11 项标记和原源码未变。新输入在 `/private/tmp/crabot-p121-backend-input-ja2pccx6`，`opensandbox-fresh-patched-server.tar.gz` 为 339,038 字节，SHA `de70aee710fde30db6746738489e3d38c857375baa7b4599f37782e51620dae3`，全部归档成员已读回。adapter SHA `c137931cd6ad489e3755f3f35de8b4592d191344de92baf8771a1fb087b3f653`、policy SHA `49cd74de02095d9ed1a61c86c9593b7faa690f144c99a4f93a020a57d4d55f15`，来源为干净执行源码检查点 `c6552547`。该包仅是下一 ARM64 发行的 Server 源输入；原生 `.execution-runtime` 重建、完整封包和 VM 仍未验收，不手填旧 runtime 的 ready 指纹。证据 `linux-arm64-p121-fresh-backend-source-input-20261209.json`。
- P121 完整构建输入位于 `/private/tmp/crabot-p121-arm64-input-t8gwuwhc`，源码 `ac21302683ce344416ae432a7772eda6e256e717`，版本 `0.0.0-sandbox-arm64-20261209p121`。10 份输入共 2,398,821,176 字节全部重核，实际 `p121-delta-r2.tar` 的 98 份文件逐项核对（SHA `9830e74ffb12e442396f83e27e1ef7cf24be3e46834ea05a9f32f9263780843c`）。50 份源码覆盖、Node 22 Core 构建及 JS/Python 语法通过，实际执行生成配方的覆盖阶段，18 份原前端文件和旧元数据保持。第一份漏掉 vendor 测试的 delta 和首次元数据路径错误已保留，仅 r2 是当前输入。新配方在客体重取 155 份原始 Server、执行真实策略/补丁回归，再生成 161 份 Server 运行清单；缓存只复用已完整核验的固定二进制、Python、许可证与 requirements，不复用旧 Server。独立验收器会核对新 runtime 完整清单、指纹、缓存和原前端。
- 构建载体保持原盘只读、1 核/16 GiB、无网络/共享。launcher 改为同时等待 stopped 和正常回调，Swift 类型检查通过；原 P120 回调未确认记录被当前正常验收器实际拒绝，未写候选包。只读 `run-ram.py --check-host` 已实测退出 75，未创建介质或 VM；正式调用仍需传已核验 assets 和 limactl，不能用宿主原生保护拒绝或语法检查替代新 ARM64 运行时/完整包/正常关机验收。原输出最大 1,871,864,807 字节，输入+输出+256 MiB 启动余量低于 5,418,540,007 字节介质预算。证据 `linux-arm64-p121-native-build-inputs-20261209.json` 封存当前脚本和清单摘要；原生执行全部仍为 false。
- 正式 VM 验收准备在 evidence 同级 `input/p121-arm64-formal-preparation-20261209`；源码工作副本 `/private/tmp/crabot-p121-formal-preparation-4_abdmt5`。`prepare.py` 必须取得真正的 P121 `native-package-proof.json`，核正常关机、新 Server/完整库存及原包摘要后才生成 `p121-arm64-formal.*` case。当时尚无正式 case 或新包；现以本节顶部 P122 记录为准。原 P120 九份模板经摘要核验保持；8 项资源门禁、18 项坏包字段、合成配方生成、本人/兄弟记录筛选和真实临时 trace 变化检查通过，均只证明脚本。新脚本用物理磁盘私有 COW、4 核/12 GiB、55 GiB 启动余量、40 GiB 运行底线及内存/新增 swap 保护，不新建 RAM 设备。覆盖正式升级→普通双实例真实 Git/归还复用→B 真实 Git 在途的明确测试断电→新 boot 原账保持及普通 stop/add 拒绝→管理员本人结算同时 A 真实 Git 保持→B 新 Git/重复恢复保持新 Core 和 C→下一次普通开机。唯一预定断电与其余正常关机分别记录，不能将其算作正常退出。尚未实机执行，共享 uplink/server 中断、早期诊断及 15 秒时序仍在后续用例。证据 `linux-arm64-p121-formal-recovery-preparation-20261209.json`。
- Windows 原生实测后已请求正常关机，CUA 启动按钮和 CLI `stopped` 均确认停止，原 QEMULauncher 已退出。宿主采样 43,078,932 KiB（约 41.1 GiB）可用，pressure=2、swapouts=7813738；距约 55 GiB 目标约差 14 GiB。未启新 Linux VM。继续正式组装前复查正常压力与余量，不能用 RAM 大写层绕过保护。见 `windows-utm/36-native-qualification-handoff-20261209.json`。
- 本轮末次只读采样为 40.943 GiB、缺 14.057 GiB，pressure=2、swapouts 仍为 7813738；两块原盘 inode/mtime 保持。见 `linux-arm64-p121-current-host-readiness-20261209.json`。原构建 VM 已由实际 Lima 查询核实 `Stopped`；构建目录的 `verified-resume-invocation.json` 保存准确 assets 和 Lima 路径、内核/busybox/工具摘要及未执行的参数，不再询问用户 VM 路径。资源条件恢复前不要启动；恢复后先重跑 `run-ram.py --check-host`。

## Linux x64 原生资格进度

- 当前有 P09 Linux x64 发行包和仿真客机组装证明，但那不是原生 AMD64 实机验收。
- P09 的运行资格函数只认可 ARM64；x64 在保护启动准入和公开预览转换预检均被正确拒绝。因此不能用 P09 宣称 Linux x64 正式链路通过。
- 原生测试载体已取得。临时分支 `test/sandbox-x64-kvm-preflight-20261208` 的 [CI 48074949093](https://github.com/smilefufu/crabot/actions/runs/48074949093) 在 GitHub Ubuntu 24.04 runner 内用 `-accel kvm -cpu host` 启动 4 核、12 GiB 客体，不允许 TCG 回退。固定 Canonical 镜像 SHA-256 为 `d80fe50055e780901549d0dfab203551d79e31cb0fa9ac2b4d45efa1e8a51052`。同一持久盘完成两次不同 boot ID 的启动和正常关机，持久标记保持，cgroup 实际限额与回收通过，AppArmor 内核已启用。该轮未安装 Crabot。
- 载体证明为 `linux-x64-native-kvm-guest-reboot-20261208.json`。临时测试工作树为 `/private/tmp/crabot-x64-kvm-preflight-20261208`，远端测试分支 HEAD 为 `5838cc76`。[CI 48083529168](https://github.com/smilefufu/crabot/actions/runs/48083529168) 已另行核实 9 项系统工具和实际 AppArmor 允许/拒绝，临时策略已移除、客体正常关机。客体启动、官方 apt 准备和关机合计 21.625 秒，外层 runner 准备另计。两轮夹具失败与修复均留在 `linux-x64-native-install-prerequisites-20261208.json`。
- 正式安装原稿 `input/linux-x64-p09-native-install-guest-20261208.py` 与原 SHA 保持。新版 `input/linux-x64-p09-native-install-guest-aligned-20261208.py` 和 `input/linux-x64-p09-native-install-host-20261208.py` 已补齐只读载体准备，精确验证原包后加 477 个零字节对齐扇区，客体核验容量、只读属性、原包摘要和填充。8 项本地合成输入检查通过，坏摘要、大小不符和软链接拒绝，已有文件保持。证据为 `linux-x64-p09-prepared-install-carrier-20261208.json`。仅准备夹具，未复制原包、再上传或启动原生安装；仍需完成已授权输入的下载重组及实际鉴权，不能把脚本存在记成正式安装通过。CI 默认只读凭据首轮未取到草稿元数据，但未留存具体 HTTP 分类。用户已于 2026-12-09 明确批准精确 P09 安装包外传，现已完成。
- 草稿 Release `473825419` 保持未发布；27 个分块和清单已实际上传，远端大小及 SHA-256 全部匹配。凭据仅用于宿主下载步骤，10 项传输/组装检查通过。临时分支 `936bef8e` 的 CI `48177274573` 已完成原生 KVM 正式安装基线：15 步、227.822 秒、五项固定服务实际硬限额、正常关机；产品 x64 资格门禁仍关闭，双实例 MCP/重启/额度验收继续。首轮 `48176365867` 在下载连接断开，未安装；有限 GET 重试修复后 13 项传输检查通过。新证据 `linux-x64-p09-native-formal-install-20261209.json`。证据 `linux-x64-p09-authorized-draft-upload-20261209.json`，不能把上传或 CI 触发当业务验收。
- 原生业务仍须按正式时限运行 Linux system 安装、整机恢复、管理员批量启动、真实双实例 Git、管理后台故障恢复、退出回收及额度复用。不得用 ARM 主机上的 x64 CPU 仿真代替。

相关记录：`PROGRESS.md`；证据 `linux-x64-p09-p119-package-proof-20261208.json`、`linux-x64-p09-native-host-preflight-targets-20261208.json`。最新宿主资源见上方，执行前重新测量。历史试验最低保护线为 40 GiB，并同时检查内存压力。

## 跨平台和 user mode 后续

- Linux user mode：已完成真实 cgroup v2 / systemd 用户管理器限额前置验证，以及 Polkit 原生本人认证挑战验证；正式 Crabot 本机设置服务、管理后台关闭入口和完整 Core→Agent→MCP 仍未接通。方案已于 2026-12-09 确认：`2026-12-06-linux-user-sandbox-integration-design.md`。
- macOS user mode：已完成 Virtualization.framework 私有 Linux 客体、文件协作和资源采样原型；不是正式产品集成。方案已于 2026-12-09 确认：`2026-12-06-macos-user-sandbox-integration-design.md`。
- Windows：指定 ARM64 Windows 11 Home 26H2 / 26300.9974 的原生 Job 首轮实测通过。原桌面 UAC=0，管理员令牌被测试拒绝；通过系统自带 Basic User 子进程运行原夹具，管理员成员和 SYSTEM 均 false。限制组 512 MiB 拒绝额外 512 MiB 提交、2 进程拒绝第三进程，CPU 1250 在 4 vCPU 下约 0.46 个核；768 MiB/3 进程/CPU 10000 对照约 0.99 核且两正例通过。两组限额读回一致、Job 活动进程 0、原进程退出。报告原件在 `C:\CrabotQualification\job-limits-arm64-20261206\job-limits-result.json`，SHA `5f79fb2b0302a189856abcb2567842476286662a0213918281e22fa78fe544c1`。证据 `windows-utm/34-job-effective-limits-native-20261209.json`，不等于 MXC 或产品 user mode 通过。
- MXC 实际 Node 进程树失败：probe 为 base-container，真实 Node 弹出 `0xc0000142`，未达到 ready/取消，原清理报告 rootProcessExited=false 保持，不能拿 Job active=0 抵消。后续 `Get-Process -Id 3512`、Node 和 MXC CLI 查询均不存在；同一基本用户令牌直接运行光盘固定 Node 返回 v22.22.3。SessionId=1，上游 #1465 的非交互同码报告不构成同因证明。原 UI、网络、文件、DACL 策略不变，未重跑或放宽。原件在 `C:\CrabotQualification\g3-node-tree-arm64-20261206-p02\Control`：g3-result SHA `b98d4a88fc12c391f9ce5c2411ef368d3bef75b15286c218c18357f080f4dd38`，workload-process SHA `cad3fa45609d030d3c3d3a61b1b1fd98e72f5d54c36854f9fa32b81f0724950f`。证据 `windows-utm/35-mxc-node-tree-native-failure-20261209.json`；正式业务/GUI/x64 继续未资格。
- Windows 测试机已正常关机并实读 `stopped`；原磁盘、快照、介质和失败原件保留，Guest Agent 仍不可用。下次需要开机时由测试安排决定，不能把此前登录状态或本次关机前数据写成当前仍在登录/等待登录。证据 `windows-utm/36-native-qualification-handoff-20261209.json`。
- 外部 Worker 仍未取得完整准入。固定执行器和受管 Codex 会话的分项通过，不等于正式 Worker 可用。`2026-12-05-managed-codex-human-approval-design.md` 已于 2026-12-09 确认，正式接入和验收待完成，不能从 Manager 的 `respond_to_worker_ui` 推定人类授权，也不能据材料齐备开放当前 `EXECUTION_POLICY_UNSUPPORTED` 门禁。
- 开源 OpenSandbox 仍是已选底座；Crabot 自有受限 Root 控制服务负责 system mode 身份、资源总账和准入。保持此前确认的本地管理边界，不把本轮扩大到无关管理网络或存储迁移。

## 文档仓与规格状态

`crabot-docs` 是独立 Git 仓。普通参考副本为 `/private/tmp/crabot-harness-safety-docs-20261203`；实际提交使用 `/private/tmp/crabot-docs-initial-module-wait-jj3m6ycq/checkout`，最新 docs main `fa40ea3` 已推送并同步本次 spec。其前代 `5a1de73` 仅新增 Windows 10 支持说明，Control 0.1.77 / System 0.1.18 未变。真实嵌套文档仓 `/Users/fufu/codes/playground/crabot/crabot-docs` 有其它本地工作，未经核对不得 reset、rebase 或清理。

此前已只更新真实文档仓的远端引用至 `8ce2d45`，本地分支和 WIP 未改。隔离副本补回该提交的原实施计划和 `protocol-execution-safety.md`，不得再用旧的 `93e5e95` 缓存计划安排剩余验收。

12 月 9 日用独立文档工作树 `/private/tmp/crabot-docs-initial-module-wait-jj3m6ycq/checkout` 从 `8ce2d45` 仅发布上述首次模块等待草案到文档仓 main：`9cc729f32f51a97def938ced9abf8bc31a77b421`。实际 push 已完成，正式协议未改。原文档仓本地 HEAD、状态及 182 份未提交/未跟踪文件摘要前后相同；原快照为同级 `original-wip.json`。隔离普通文档副本中也保留同 SHA 草案，并补回 `8ce2d45` 的完整 `protocol-module-manager.md` 以便核对相邻启动契约。用户 2026-12-09 已明确回复同意，随后以 `f1456e4` 发布八份确认记录、Module Manager 0.2.12 和实施计划；此处原待确认状态已解除。

已获确认并实施/验收的系统转换设计包括：升级保护平台交接、旧 system 安装首次保护转换、Linux x64 公开预览版的本人 UID IPC 绑定。需要接手时先按当前文档状态确认，不要仅凭旧对话推定新增设计点已获批准。

## 接手步骤

1. 从 `/private/tmp/crabot-harness-sandbox-admin-20261208` 继续，先运行 `git status --short --branch`，确认分支和工作区；检查 `origin/main` 是否已前进。不要切换到默认语音工作树。
2. 先读 `PROGRESS.md` 第 352 行起的 P117/P119 及最新验证记录、对应证据 JSON，以及上面列出的已确认实施计划。P117 已通过；不要重复消耗 VM 资源。
3. 开 VM 前重新采样宿主磁盘和内存压力，确认留有足够余量；只在用户已批准的隔离 VM 或合格的原生 x64 环境测试。优先使用原盘的独立副本，保留 donor 和故障现场。
4. P124 的旧开机结算和再次开机已通过，不重跑。继续已确认的 shared boot v2 uplink/server 中断、early 90/91 和首次模块 15 秒实机专项；正式协议保持对应已发布版本，只有新增契约才走新的设计流程。
5. 使用已实测的原生 x64 KVM 载体验收正式包。P09 外传已获明确许可且上传完成，继续验证实际鉴权下载和安装，不将载体测试冒充产品验收。
6. 在途响应专项已有一次同封签完整通过和间歇失败的当次保护事实，保留成功与失败的区别，不反复跑健康片段代替待决实现。继续闭合间歇模块启动失败、P119 产品级启动并发/早期诊断、原未结算域恢复及 x64 正式链路，再完成 Linux/macOS/Windows user mode 及资源/管理后台跨平台验收。以上已有书面方案均已获准，不重复询问；新的独立设计才另行按规则处理。每项保留包摘要、平台和架构、投递及资源账本证据，不重开故障原盘重放业务。
7. **全部正式链路通过之前不要提 PR。** 不要为了“推进”把未确认设计或待验收平台包装成已完成。

第二轮自行清理收据：`evidence/owned-artifact-cleanup-second-pass-and-resume-20261209.json`。原 VM 基底、P123 故障盘和日志保留。P104/P105 归档新依赖 `input/p106-arm64-worker-diagnostics-ykQa1BKI/pre-p106-p105-disk.apfs-clone`，三份 P119 归档依赖原 P119 raw；保留不变。不得将并发执行的多份回收收据增量相加。

最新 native 原因和源码：`input/p123-native-exit-diagnostic.nvx087u1` / 原会话 `4810` 与 `input/p123-native-exit-diagnostic.r_xeomul` / 原会话 `63879` 均正常完成并关机。前者失败行精确为 mountProof 的非路径根；后者保留实际挂载行 `net:[4026531840] /var/lib/crabot-execution/host-netns ... - nsfs nsfs rw`，三个原 slice 是 `loaded/inactive` 且所有资源字段为空，原 Core service 为 `not-found/inactive`。只修 nsfs 格式的内存候选进一步到达 unitProof 后被拒；其输出不算产品验收。两轮 state records 与安装 reader 均原样，Root、观察者、PID1 同一挂载 namespace。两轮小诊断写层均已回收，原脚本、日志、观察结果和恢复指引保持。

现有本地修复是 native reader 正确接受已观测的 nsfs 网络 namespace 根；只有无任何资源、作业、invocation、fragment 的 inactive slice 可保留真实 `loaded` 元数据，service 仍须 not-found。本人意图的 decoder 同步同一条件，原记录/字段/摘要真实保留，不能伪造 not-found。三项复现先失败；目标 81 与相关 15 文件 422 通过，类型检查/构建通过，五份对应编译文件变化，公共声明不变。源码和报告在 `input/p123-native-exit-source-20261209`；首次广泛 Vitest native GC 崩溃未产测试结果，已保留 `.ips` 并以单 fork worker 完整重跑通过。最终源 diff 已通读，生产仅局部条件，无需额外简化。下一 P124 可沿 P123 组包 recipe 复用 P122 基底，带入先前 Recovery 三份和本次五份产物，共 8 项；不要把源通过称为正式恢复通过。不要热改故障盘或提前提 PR。

当前源冻结为 `47ae55b2a6ac9a923c9778b041b7f6abba5776bc` / tree `fda2a813a5d4ed8950c8e113e7e22f71b15c4d53`；其后仅进度/交接文档变化。原生 recipe `input/p124-repack-20261209` 从 P122 干净基底复用原材料，精确带入旧 Recovery 3 项及本次 5 项产物，额外逐一冷加载 native reader 和 settlement journal。SOURCE 仍固定 47ae55b2，不因文档变化重打源码。

P123 故障层已按原字节无损归档并完整解码核验：`input/p123-arm64-formal.35b9u8i1/vm-state/trial.qcow2.gz` 5,410,247,472 字节，原展开 11,235,885,056 字节；原路径旁 `.archive.json` 提供完整 SHA 和恢复方法。原 P122 `.g6_4g42b` 与原 P119 backing 均保持，不可清理。归档收据 `owned-p123-failed-disk-archival-result-20261209.json`；可用约 61.44 GiB 后启动新组包。

首次 P124 原生组包 `input/p124-arm64-native.srf9wm2b` / `23771` 已退出 1、正常关机，源码不是失败原因：原宿主保护捕获新增 244 页换出，内存 51%、压力 1、物理余量仍约 57.5 GiB。没有合格包。此试验真实完成旧 A 健康确认、正常停止双 Core 与 C/租约/容器归零及固定平台停机；构建刚开始即中止。保留 `native-run.json`、原日志和约 4.31 GiB 小写层，待当前运行结束后无损归档回收，勿永久积累。`host-quiescence.json` 记录后续 12 次采样换出值恒定 7813986，未启动 VM、未放宽门禁；据此同源码重新开一份独立组包 `1fw57rq6` / `8531`，当前正在准备。

当前候选若通过，用 `/private/tmp/prepare-p124-formal-20261209.py` 生成正式用例；该准备器已静态编译但尚未运行，固定消费 `1fw57rq6` 的实际合格成品，增加 native 冷加载标志的负面门禁。先独立导出核验、正常关机和成功 builder 回收，再在 P122 干净基底正式升级到 P124，完成同版真实 Git、全实例受阻后的 A/B 显式恢复、精确额度复用和下一次开机。若当前候选失败，不能把未合格 Native 记录交给正式准备器。完整链路通过前不提产品 PR。

P124 原生组包第二次已以 0 完成（`8531` 已关闭）。33,007 项完整库存、三个 ARM64 ELF、原后端/cache/Web、公有声明、8 项精确增量、实际冷加载三模块及最终 CLI 版本、Work 重建、宿主独立读回通过，正常关机。源码 47ae55b2，seal `e307b76bbd24145b9e29741807a30254f80e976a76b42943e53c3a0d68941b3a`，包 `input/p124-native-archives/p124-1fw57rq6/crabot-0.0.0-sandbox-arm64-20261209p124-system-linux-arm64.tar.gz`，1,737,791,553 字节，SHA `63eda14ce1ac77f305c7cafed146814c5930bedb12c278894725f94b454a4c9b`。Work `sha256:3d4b05047c20f73c968df0c306cbcc2bd669c47daf41996b08cf40e4d166cf12`，2,218,014,720 字节，SHA `499145b44f18e2bc495d9d17c267bbe69fe7995def96a24ba316e447c1c687ba`。host min 51,596,771,328 B、memory 51%、pressure 1、new swapouts 0。证据 `linux-arm64-p124-native-package-20261209.json`，仍不算业务通过。

两份新构建写层均及时处理：成功层核验后回收 7,976,505,344 B；首个保护中止层 4,623,958,016 B 完整归档为 1,875,107,950 B，独立回读后回收，收据 `owned-p124-first-builder-refusal-archival-result-20261209.json`，原路径旁 `.archive.json` 可恢复。原 P119、P122 基底及所有日志保持。清理后约 58.03 GiB，再按原 55/40 GiB 和内存门禁启动正式链路。

当前正式 case `input/p124-arm64-formal.8juvut_y` / `37731` 已启动，预备器对 15 项坏 native 记录拒绝。先查当前会话及实际阶段日志，不重放在途升级。固定 P122 干净基底→P124 正式升级、同版双 Git/回收复用、一次真实 Git 在途测试断电、旧 A 显式结算后 A 健康时结算旧 B、精确额度复用、重复请求及下一次普通开机。源码与限额不再变，恢复的外层观察仍 127 秒覆盖原 120 秒运输。首次 Native 保护退出不算成品，第二次通过也不替代当前正式链路。完整链路通过前不提 PR。

本轮 P124 Linux ARM64 正式主链已全部通过，详见 `evidence/linux-arm64-p124-full-chain-and-prior-boot-recovery-20261209.json`。五个不同 boot、同 Source47/e307：升级 `4565a827-9569-4c13-80f8-3e7872f7ad9e`，baseline `6dd5f563-d75f-4890-968f-a7058abe14c1`，真实 Git 测试断电 `7da71d41-8b4b-4ad1-80e2-f9193922976c`，旧实例结算 `1ae1e2c3-ad21-475b-924c-212975eb0a67`，再次普通开机 `83d4b6b0-ff0d-4607-9a21-4ee9ed87b3fb`。只有 arm-crash 是明确测试断电，其余阶段和最终 probe 均正常关机。15 步正式升级、管理员批量、两轮双 Git、资源限额/AppArmor、额度回收复用通过；A 原 Core 显式结算后 B 原账原额度不动，A 真实 Git 运行时 B 结算、旧 C/租约只归还一次，新 B 复用同槽同预算。恢复动作未启动 Core 或改旧 trace，重复恢复保持新 Core 和新工作。再次普通启动成功消费持久证明并继续双 Git/额度复用。

最终六节点只读记录 `input/p124-arm64-formal.8juvut_y/readonly-final-state.t4qh0f0_/readback.json`：两 Core idle、工作承诺和租约 0、所有域 stopped；两份 prior-boot settlement committed，保留真实 loaded/inactive slice 值，原三层盘身份不变、不回放日志、不起产品服务，正常退出。重复 kernel/initrd 自动回收，仅唯一附加内容和精确重建说明保留。最新合格可复用盘 `input/p124-arm64-formal.8juvut_y/vm-state/trial.qcow2` 应保留；其 backing 仍是原 P122 `.g6_4g42b` → 原 P119 raw。source 47ae55b2；后续文档更新不属于包代码。不要为后续独立专项重放这条已验收链。

本轮宿主 min physical 48,290,594,816 B（约 44.97 GiB）、memory 50%、pressure 1、new swapouts 0；目前可用约 47.68 GiB。上一次清理的 61.44 GiB 是打包/新验收盘形成前的值，不当作当前空间。成功与中止构建层均已按上文即时回收/无损归档，新保留占用是当前正式包、最新可复用验收盘和必要日志证据。后续环境预算不足时自行处理本任务旧产物，不能再让用户清垃圾；不得误清原 P100/P101/P115/P119、Windows/ISO、当前验收 backing 或业务 Docker。不要把重叠的空间收据增量求和。

当前目标仍 active，整个 Crabot 沙盒任务未完、没有 PR。下一顺序：先 Linux shared boot v2 的 uplink/server 两类中断，以及 early 90/91 与模块 15 秒真实分支；随后当前源码原生 x64 产品业务链、管理后台故障 UX 和 Linux/macOS/Windows user mode。保留真实性边界：本轮模型是本地夹具，实际 harness/MCP/Git/内核/Admin 投递；不等于真实模型、x64、外部 Worker 或全部平台验收。Windows MXC 真 Node 仍失败，user mode 默认/长期关闭警告及修复重试等仍须产品接线。另做 200 实例/大规模弹性覆盖审查：当前 99 绑定、固定 1 GiB Core 基线不得暗称支持 200。磁盘限额和迁移仍不做。已有书面批准继续执行，不重复征求；完整要求通过前不提产品 PR。
