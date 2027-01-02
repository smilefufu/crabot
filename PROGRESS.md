# Crabot 项目进度

### 异常掉电耐受存储与损坏收敛（2027-01-01，PR #323 已合并）

- PR [#323](https://github.com/smilefufu/crabot/pull/323)（squash merge `5b19add4`，`@claude` Approve/`merge-gate` [run `53113206262`](https://github.com/smilefufu/crabot/actions/runs/53113206262)、`i18n Check` [run `53113206263`](https://github.com/smilefufu/crabot/actions/runs/53113206263) 均 `success`）：依据 `crabot-docs` `b8f484d`（Spec `2027-01-01-power-loss-durable-storage-design.md` D1–D5、`protocol-admin.md` `v0.5.33` §3.5.1），全面消除 NTFS 异常掉电零填充（`0x00`）导致的单文件损坏崩溃循环：
  - **D1–D4（共享落盘原语、启动隔离与 A/B 损坏分级）**：`crabot-shared/src/durable-storage.ts` 统一 `open('wx', mode) -> write -> fchmod -> fsync -> close -> renameWithRetry -> syncDirectory` 与 `readJsonDurable`/`Sync` 损坏分类，迁移 `crabot-core`、`crabot-admin`（21 模块及入口）与 `crabot-agent`（~35 处存储，保留既有 Windows ACL 与只读迁移边界）；在 `AgentHandler.releaseRecoveredWorkerEntityExits` 与 `UnifiedAgent.startManagerStackReconciliation` 隔离启动恢复异常，B 类可重建状态（`port-allocations.json`、`bg-entities/registry.json`、`managers/*/running.json`、`workers/*/native-activity.json`、`trace-cursors/*.json`）自动隔离至 `<file>.corrupt.<ts>` 并回退空态，A 类核心配置与账本严格 fail-closed 保留损坏现场，三端均补齐静态反回归守卫。
  - **D5（脱敏健康告警与 `/modules` 展示）**：新增 `StorageWarningCollector`（相对路径脱敏、上限 50 条去重）通过 `HealthResult.details.storage_warnings` 透传至 `get_system_health`、`GET /api/modules`（1 秒 fail-open 探测）及 Admin Web `/modules` 双语告警横幅。
- **非阻塞后续记录（`@claude` 审校及合并跟踪）**：`conversation-request` 路径新建 `ManagerSessionStore` 尚未接 `onWarning`；Admin `collectStorageWarnings` 当前探测全部运行中模块，后续可按协议收窄至声明 `storage_warnings` 的模块；`tests/core/workspace-background-processes.test.ts` 第 60/131 行既有 `(registry as any).readFile.bind` 失败由 `main` 既有重命名遗留导致，留待单独修复。

### v2026.12.29.1 / 0.9.0-rc.7 全 5 平台预览版（2026-12-29，已公开发包）

- [发布页](https://github.com/smilefufu/crabot/releases/tag/v2026.12.29.1)（标题：`Crabot v2026.12.29.1 (0.9.0-rc.7)`，`Latest`，`candidate_only=true`，`release_signed=false`），源码锁定 `75384d6f5fc1aec4d71c66a0e07ae35ad522ff04`（收录双语 i18n #314/#315、官方渠道拆仓及 SDK 0.1.1 / Slack Win11 ARM64 / 微信文件句柄 #312/#313/#316/#321/`0210912bc`、Provider 并发闸门与重连聚拢 #318、单次 JSON 兼容 #320、LLM 流式 TTFB 对齐与 15 分钟连接恢复收敛 #322、实例存活锁恢复 #317 及渠道落盘/状态修复 `139bb85e2`/`3647f4a55`），共 21 个公开附件（5 平台桌面候选包 + 5 份 `.sha256` + [0.9.0-rc.7-verification.json](https://github.com/smilefufu/crabot/releases/download/v2026.12.29.1/0.9.0-rc.7-verification.json) + 5 平台 CLI 归档 + 5 份 `.sha256`）：
  - `darwin-arm64` Desktop（`Crabot-0.9.0-rc.7-mac-arm64-candidate.dmg`，`534,691,930` B，sha256 `a8a82551bed71003c533f50d0d7dd21d78cedfba55082e9037955f3ec549259d`）→ 原生 CI [52464506278](https://github.com/smilefufu/crabot/actions/runs/52464506278) 通过；
  - `darwin-x64` Desktop（`Crabot-0.9.0-rc.7-mac-x64-candidate.dmg`，`561,065,203` B，sha256 `c45e87a153980363e7d1cc675ec83711b52256017bd2d0ebd5b968cc9b3be645`）→ 原生 CI [52464512197](https://github.com/smilefufu/crabot/actions/runs/52464512197) 通过；
  - `win32-x64` Desktop（`Crabot-0.9.0-rc.7-win-x64-offline-candidate.exe`，`558,363,753` B，sha256 `df293bef9c62d2d01240b2723d8b300d072703de2521c0b06aa2619dd81f29f3`）→ 原生 CI [52464518334](https://github.com/smilefufu/crabot/actions/runs/52464518334) 通过；
  - `win32-arm64` Desktop（`Crabot-0.9.0-rc.7-win-arm64-offline-candidate.exe`，`536,962,524` B，sha256 `fb180709831141827f9f02bd1aa6ec80a92a28a19abe1d774d013f817b7a0cb5`）→ 原生 CI [52464524875](https://github.com/smilefufu/crabot/actions/runs/52464524875) 通过；
  - `linux-x64` Desktop（`Crabot-0.9.0-rc.7-linux-amd64-candidate.deb`，`910,277,560` B，sha256 `16484927c1e833ea6da69cbc80a11087c9130c5f0b377471cad3de1befac690a`）→ 原生 CI [52464533757](https://github.com/smilefufu/crabot/actions/runs/52464533757) 通过；
  - 5 平台 CLI 归档（`crabot-v2026.12.29.1-{darwin-arm64,darwin-x64,linux-x64,windows-x64,windows-arm64}`）→ 原生 CI [52464498564](https://github.com/smilefufu/crabot/actions/runs/52464498564) 通过。
- 汇总校验 run [52488604529](https://github.com/smilefufu/crabot/actions/runs/52488604529) 通过；发布编排保留在 `origin/release/verify-v2026.12.29.1`（`77333c7e3`）；tag 触发的冗余 `release.yml`（[52489803441](https://github.com/smilefufu/crabot/actions/runs/52489803441)）已取消，其中先行覆盖的 `linux-x64` CLI 压缩包已通过 [52652327989](https://github.com/smilefufu/crabot/actions/runs/52652327989) 还原为 `52464498564` 验收通过的精确包（`399,868,245` B，sha256 `e5a24cd4fa6c83c9b3a76ed6e7d11002a4c88ec0c5e1a7a671d0308c7fbc42d7`）；`/releases/latest` 及全 11 项主资产匿名 HTTP `HEAD` 实测 `200 OK` 且 `Content-Length` 完全一致。
- **国内镜像与官网同步完成（2026-12-30）**：5 个桌面安装包已上传 `cdn.wowpy.cn`（`mac-arm`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261230/4a4d135529908c7e.dmg`、`mac-intel`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261230/b6e160e54a6bbf0f.dmg`、`win`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261230/4262851b7fa4e70c.exe`、`win-arm`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261230/9a62c8a99b9f7798.exe`、`linux`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261230/260722c819a563b1.deb`）并通过完整字节 SHA-256 校验；`https://crab.vongcloud.com/` 与 `https://crab.vongcloud.com/download/`（release `20261230-0.9.0-rc.7-cdn`，保留 9 条既有历史 CDN 绑定与回退目录 `20261230-0.9.0-rc.7` / `20261221-0.9.0-rc.6`）原子切流上线，`verify.cjs` 17/17、`verify-root.py`、7 个线上静态端点与全 10 条 GitHub / CDN 链接均实测 HTTP `200` 且 SHA-256 / `Content-Length` 完全一致。

### LLM 流式等待阶段对齐、超时/连接恢复收敛与单次 JSON 输出兼容（2026-12-27 至 12-28，PR #320 / #322 已合并）

- **流式等待阶段对齐与超时/连接恢复分层（PR [#322](https://github.com/smilefufu/crabot/pull/322)）**：squash merge `6a461763`（`@claude` Approve [run `52268685069`](https://github.com/smilefufu/crabot/actions/runs/52268685069) 后自动合并），依据 `crabot-docs` `a4959c1`（Spec `2026-12-28-llm-stream-timeout-and-retry-convergence-design.md`、`protocol-agent-v3.md` `v3.23.34` §11）：① `withStreamTimeout` 在 `message_start` 等纯握手元事件下保持 `600s` `ttfb` 阶段（直至首个实质进展 chunk 才切入 `120s` `idle`），对齐 `AnthropicAdapter` SDK `timeout = STREAM_TTFB_MS` 并补齐 Anthropic thinking、OpenAI Responses reasoning 与 Gemini 有效帧的 `heartbeat` 保活（排除空 `ping`/`keepalive`），修复本地模型慢 prefill 误触发 `idle` 超时；② 将 `StreamTimeoutError`（`ttfb`/`idle`）、`UND_ERR_HEADERS_TIMEOUT`、`UND_ERR_BODY_TIMEOUT` 与 `APIConnectionTimeoutError` 移出 `isConnectionRecoveryError`（不再误报 `"模型连接暂时不稳定，正在自动重试。"`；未换配时首响应超时 0 次重试直败、`idle` 超时最多 `bounded_retry` 1 次，换配仍即时热切重试）；③ 主链路真实断流 `connection_recovery` 增加单代配置 `15 分钟` 累计窗口上限，其余 7 处旁路单次调用统一收紧为 `maxRetries: 1, disableConnectionRecovery: true`（连同 `delegation-review` 共 8 处）。非阻塞观察项（`@claude` 提示）：`UND_ERR_BODY_TIMEOUT` 当前按协议归入首响应超时 0 次重试；观测指标 `firstChunkMs` 记在首个 `message_start` 握手帧。
- **单次 LLM JSON 输出两层兼容方案（PR [#320](https://github.com/smilefufu/crabot/pull/320)）**：squash merge `74ebd477`（`@claude` Approve [run `52075587002`](https://github.com/smilefufu/crabot/actions/runs/52075587002) 后自动合并），依据 `crabot-docs` `d092616`（Spec `2026-12-27-llm-json-output-compatibility-design.md`），统一在 `crabot-agent`（6 处单次 JSON 请求）与 `crabot-memory`（`LLMClient.chat(json_mode=True)` + `json_utils.py`）落地「Layer 1 原生 `response_format` / `responseMimeType` JSON 约束（不支持时单次无状态回退）+ Layer 2 `jsonrepair` 本地确定性语法容错修复（零额外 LLM 修复调用）」。

### 国际化 Phase 2：动态元数据、后端错误文案与双语 IM Slash 指令（2026-12-22 至 12-23，PR #315 已合并）

- PR [#315](https://github.com/smilefufu/crabot/pull/315)（squash merge `1a142c5a`，`@claude` Approve [run `51243806118`](https://github.com/smilefufu/crabot/actions/runs/51243806118) 后自动合并）：依据 `crabot-docs` `a429e63`（Spec `2026-12-22-i18n-phase2-design.md`、`protocol-admin.md` v0.5.31、`crabot-module-spec.md` v0.2.2、`protocol-channel.md` v0.1.16），完成 D1–D7（D2/D3/D6 选项 A）：
  - **请求语言与只读投影（D1/D4）**：新增 `crabot-admin/src/i18n.ts`（`Accept-Language` → `GlobalModelConfig.locale` → `detectSystemLocale()` → `'zh-CN'`），对 Core Agent `model_roles`/`extra_schema`、内置 Skills（3）、内置 Subagents（7）、系统权限模板（5）及内置 Schedules（`daily_reflection` / `memory_maintenance`）执行纯只读投影（不改写内部 LLM Prompt）；按两轮 `@claude` review 意见补齐内置 Subagent / Skill / Schedule 更新入口的反投影守卫（`restoreBuiltinSubAgentDescription`、`restoreBuiltinSkillDescription`、`restoreBuiltinScheduleFields`），防止英文投影在编辑保存时回写落盘。
  - **厂商/渠道元数据与后端错误（D2/D3/D5）**：`PresetVendor`（含 `vendor.yaml`）与 `@crabot/channel-registry` / `crabot-module.yaml` 扩展纯增量可选 `i18n`（保持厂商顺序与既有错误码不变），`ChannelManager` 按语言隔离 `checkPluginUpdates` 冷却缓存，HTTP 层按请求语言投影 `/api/config/status`（保留英文 `LLM` 关键词）、`onboarding-params`、渠道插件及认证高频文案。
  - **双语 IM Slash 指令（D6）**：`crabot-shared/src/slash-commands.ts` 与 `crabot-admin/src/goal-slash.ts` 在完整保留中文指令前提下新增 `/claim`、`/add-friend`、`/goal`、`/clear-goal`、`/goals` 及 `[System Response <cmd>]` 前缀，兼容中英文 `isSlashSystemResponse` / `isClaimSystemHint` 与旧版裸提示（`/pair`、`/apply` 仍保持退役）。
- **合并处理与后续**：已合并 `origin/main`（PR #316 拆仓清理）并将 `i18n.test.ts` 改为基于旧格式夹具与结构化 manifest 夹具验证；**待办**：在 `smilefufu/crabot-official-channels` 仓为 6 个官方渠道 `crabot-module.yaml` 及 `@crabot/channel-registry` 补齐 `i18n.en`（另记非阻塞跟进：并发 `refreshCatalog` 失败错误语言、英文 Web UI `/认主` 引导文案）。

### 官方渠道独立仓库拆分（2026-12-22 至 12-23，PR #313 / #316 已合并，`crabot-official-channels` 上线）

- **Phase 1（SDK 抽离与发包）**：PR [#313](https://github.com/smilefufu/crabot/pull/313)（squash merge `ed1ca20a`，`@claude` Approve [run `50973723196`](https://github.com/smilefufu/crabot/actions/runs/50973723196) 后自动合并）依据 `crabot-docs` `09b378a`（Spec `2026-12-22-official-channels-repo-split-design.md`）抽离 `crabot-channel-sdk`（`@crabot/channel-sdk@0.1.0` 已发布 `npmjs.org` 并同步 `npmmirror.com`），解耦主仓 `voice-transport.test.mjs` 与 `public-channel-packages.test.mjs`。
- **Phase 2A（独立公开仓库）**：创建公开 monorepo [`smilefufu/crabot-official-channels`](https://github.com/smilefufu/crabot-official-channels)（`3bacd9f8`），保留提交历史迁入 6 个原主仓渠道、`crabot-channel-matrix` 及签名目录 `@crabot/channel-registry`（统一根目录 `pnpm-workspace.yaml` 与发布/验真脚本）；首次 CI [run `51220612893`](https://github.com/smilefufu/crabot-official-channels/actions/runs/51220612893) 6/6 job 全部 `success`（含 `windows-arm64` / `darwin-arm64`）。
- **Phase 2B（主仓清理）**：PR [#316](https://github.com/smilefufu/crabot/pull/316)（squash merge `2f0616fa`，`Channel SDK` [run `51222988095`](https://github.com/smilefufu/crabot/actions/runs/51222988095) 与 `@claude` Approve/`merge-gate` [run `51222988140`](https://github.com/smilefufu/crabot/actions/runs/51222988140) 均 `success`）移除已迁出的 6 个 `crabot-channel-*` 目录、`registry/` 与旧打包/冒烟脚本，保留 `crabot-channel-sdk`、宿主机/运行时测试与 `.github/workflows/channel-sdk.yml`，并更新 `README.md`。
- **非阻塞后续（`@claude` 建议）**：`channel-sdk.yml` 的 `paths` 过滤后续可补齐 `crabot-shared` 中被 SDK 重导出的相邻源码；`crabot-agent/tests/inbound/handle-message-received.test.ts:58-61` 旧源码路径注释可顺手改指新仓库。

### 国际化 Phase 1：Admin Web / Desktop / Admin 后端 / Agent 中英双语支持（2026-12-22，PR #314 已合并）

- PR [#314](https://github.com/smilefufu/crabot/pull/314)（squash merge `03fa84cc`，`@claude` Approve [run `50974464688`](https://github.com/smilefufu/crabot/actions/runs/50974464688) 后自动合并）：依据 `crabot-docs` `d9ee409` / `6245370`（Spec `2026-12-22-i18n-phase1-design.md`、`protocol-admin.md` v0.5.30、`protocol-desktop.md` v1.17.2、`protocol-agent-v3.md` v3.23.32），落地 `crabot-shared` / `crabot-client` 共享 locale 契约、`GlobalModelConfig.locale`（`GET/PATCH /api/model-config/global`，纳入 `readCoreAgentSemanticSnapshot().global` 与 `'behavior'` 域修订）、Agent 语言跟随策略（保留单份核心中文 System Prompt）及双语 fail-loud/通知主语、`crabot-desktop` 零依赖词典（165 keys）+ `desktop-profile/locale.json` + `desktop:get-locale/set-locale` IPC 实时刷新托盘菜单、`crabot-admin/web` `i18next` + 13 个 namespace（3,224 keys）+ `utils/format.ts` + `Accept-Language` + 欢迎/登录/设密页切换器与全局设置语言卡片，以及 `scripts/check-i18n.mjs` / `.github/workflows/i18n-check.yml` 门禁（`50974464816` 通过）。
- **Review 修复与发布提醒**：两轮 `@claude` review 捕获并修复了语义快照漏掉 `locale`、Desktop 先写后同步导致回滚漂移（`fd8c3fc50`）以及前端全局配置路由误写 `/config/global`（`16d049c1c`）。**发版提示**：`auto` 在 Admin/Agent 侧按宿主机 `LANG`/`LC_*` 解析，常见 Linux 服务器/容器为 `C`/`en_US` 时默认主动消息与 fail-loud 会输出英文，存量中文部署可在全局设置页显式选「简体中文」。
- **后续 Phase**：Phase 2 已合并（PR #315）；剩余 Phase 3（NSIS 安装器、安装脚本/CLI、README 与官网）、Phase 4（`crabot-voice-android`）。

### Windows 11 ARM64 Slack 本地一键授权支持与 `crabot-channel-slack@0.1.6` 发布（2026-12-21，PR #312 已合并并双源发包）

- PR [#312](https://github.com/smilefufu/crabot/pull/312)（squash merge `30bbe51c`，`@claude` Approve [run `50734741977`](https://github.com/smilefufu/crabot/actions/runs/50734741977) 后自动合并）：依据 `crabot-docs` `f7ef312`（Spec `2026-12-21-windows-arm64-slack-cli-onboarding-design.md`、协议 `protocol-desktop.md` `v1.17.1` §1，修订前序 D5b），在 `crabot-channel-slack` 启用 `win32-arm64` 复用官方 `win32-x64` `slack_cli_4.11.0_windows_64-bit.zip`（原 SHA-256 校验、独立缓存 `tools/slack-cli/4.11.0/win32-arm64` 与 Win11 Build `22000+` 门禁），透传不支持平台/系统的 `method_not_supported`（HTTP 400）及手动 Token 指引，同步修复 `channel-packages/` 热升级目录经 IPC 解析宿主机 `crabot-hidden-console.exe` 与 ARM64 遗留进程核验优先 `pwsh.exe`/放宽超时，并将版本升至 `0.1.6`（`registry/channel-registry.json` 兼容范围 `>=0.1.3 <0.2.0` 已覆盖，不重打桌面 `.exe`）。
- 测试与工作流收口提交 `9c93bbaf`、`c3baa9e9`（小改动直推）：修复 ARM64 PowerShell 5.1 测试轮询/ACL 超时、`channel.test.ts` `.toFixed(3)` 时间戳精度偶发失败，并将 `slack-ci.yml` 的 `darwin-arm64` 由 `macos-14` 切至 `macos-15`。托管 5 平台 `Slack CI` [50744660768](https://github.com/smilefufu/crabot/actions/runs/50744660768) 全部 `success`：其中 `windows-11-arm`（job `156587604921`）实测通过 `crabot-channel-slack` 15/15（171/171）、`smoke-slack-onboarding.mjs`（真实 `slack.exe 4.11.0` + ConPTY + PowerShell Hooks Prism 冒烟）、`crabot-admin` 5/5（32 passed / 2 POSIX skipped）及 `web` 1/1（10 passed）。
- **发包与真机待办**：`crabot-channel-slack@0.1.6` 已发布至 `npmjs.org` 并同步 `npmmirror`（`latest: 0.1.6`，`host_api: 1`，`235,983` B，shasum `c4483c1915ba37701f42e83882043e73cd797953`，sha256 `47195d26809d54d08f1f85218e8a0204729a8bba6f9f17b692b7d003bde3e7e4`，`cdn.npmmirror.com` tarball `HEAD 200`）；仅余 Windows 11 ARM64 真机热升级插件并实测端到端 Slack 授权待验收。

### v2026.12.21.1 / 0.9.0-rc.6 全 5 平台预览版（2026-12-21，已公开发包）

- [发布页](https://github.com/smilefufu/crabot/releases/tag/v2026.12.21.1)（标题：`Crabot v2026.12.21.1 (0.9.0-rc.6)`，`Latest`，`candidate_only=true`，`release_signed=false`），源码锁定 `d812c2a062dbdf7a7fda71f524d14f0c4bfb60c1`（含 `scripts/scrapling/linux-resources.json` 将 10 个已从 Ubuntu 官方主仓轮替下线的 Jammy `.deb` 切换至同 SHA-256 `snapshot.ubuntu.com/ubuntu/20261001T000000Z` 固定快照），首次完整覆盖包含 **Windows 11 ARM64** 在内的全 5 平台，共 21 个公开附件（5 平台桌面候选包 + 5 份 `.sha256` + [0.9.0-rc.6-verification.json](https://github.com/smilefufu/crabot/releases/download/v2026.12.21.1/0.9.0-rc.6-verification.json) + 5 平台 CLI 归档 + 5 份 `.sha256`）：
  - `darwin-arm64` Desktop（`Crabot-0.9.0-rc.6-mac-arm64-candidate.dmg`，`534,467,437` B，sha256 `50ddbfa2624afda93cc0112d570c8cd8e969362de62534b4b7f64baeb1a07019`）→ 原生 CI [50694598169](https://github.com/smilefufu/crabot/actions/runs/50694598169) 通过；
  - `darwin-x64` Desktop（`Crabot-0.9.0-rc.6-mac-x64-candidate.dmg`，`560,786,610` B，sha256 `5136db2bb913279ae7ec9d5840065cb8f97055954f45f25c3ad29159143dcf40`）→ 原生 CI [50694603097](https://github.com/smilefufu/crabot/actions/runs/50694603097) 通过；
  - `win32-x64` Desktop（`Crabot-0.9.0-rc.6-win-x64-offline-candidate.exe`，`558,102,889` B，sha256 `b3570f8929391a1eaa14c4791a777c1612eb61a6d47efac361dffc1a89dfcf45`）→ 原生 CI [50694607704](https://github.com/smilefufu/crabot/actions/runs/50694607704) 通过；
  - `win32-arm64` Desktop（`Crabot-0.9.0-rc.6-win-arm64-offline-candidate.exe`，`536,715,695` B，sha256 `9f46854662f8ae6f3ffab8d5691dec4e9d9ea3a06e7746bfc8cf5ca7b86dd547`）→ 原生 CI [50694612072](https://github.com/smilefufu/crabot/actions/runs/50694612072) 通过；
  - `linux-x64` Desktop（`Crabot-0.9.0-rc.6-linux-amd64-candidate.deb`，`909,736,210` B，sha256 `78add9bcd728db7d91785584ee70fc4147668dc712f8ce15c75c2f9e9824d0be`）→ 原生 CI [50696172221](https://github.com/smilefufu/crabot/actions/runs/50696172221) 通过；
  - 5 平台 CLI 归档（`crabot-v2026.12.21.1-{darwin-arm64,darwin-x64,windows-x64,windows-arm64}` → [50694593295](https://github.com/smilefufu/crabot/actions/runs/50694593295)；`linux-x64` `ubuntu-22.04` → [50695424447](https://github.com/smilefufu/crabot/actions/runs/50695424447)）通过。
- 汇总校验 run [50731309505](https://github.com/smilefufu/crabot/actions/runs/50731309505) 通过；tag 自动触发的冗余 `release.yml`（[50731827649](https://github.com/smilefufu/crabot/actions/runs/50731827649)）已即时取消；发布编排与验收修复保留在 `origin/release/verify-v2026.12.21.1`（`2ee77284b`），全 11 项主资产与 `/releases/latest` 匿名 HTTP `HEAD` 实测 `200 OK` 且 `Content-Length` 一致。
- 国内镜像与官网下载页同步完成（2026-12-21）：5 个桌面安装包均已上传 `cdn.wowpy.cn` 并通过全量流式 SHA-256 校验（`mac-arm`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261221/8dc6d525b609c968.dmg`、`mac-intel`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261221/c40997d1c594eb67.dmg`、`win`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261221/b22a356f4eacad9b.exe`、`win-arm`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261221/2a824eab8e11a2ee.exe`、`linux`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261221/e1246fa4f91e9c4a.deb`）；`crab.vongcloud.com`（`releases/20261221-0.9.0-rc.6`，回退目标 `releases/20261213-0.9.0-rc.5`）新增第 5 平台 `win-arm`（Windows 11 ARM64，`verify.cjs` 17/17 通过）并原子切流上线，7/7 静态路径 SHA-256 一致、10/10 GitHub/CDN 链接均实测 HTTP 200 且 `Content-Length` 一致。
- **后续待办**：将发布验证分支 `origin/release/verify-v2026.12.21.1`（`2ee77284b`）中的测试/编排适配（`.github/scripts/{smoke-installer,verify-ubuntu-deb}.mjs` 的 IPC 探测、`DATA_DIR` 透传、`win32-arm64` 跳过旧包以及 `desktop-release-assembly.yml` `linux-x64` 使用 `ubuntu-22.04`）回流合入 `main`。

### 发版前收口：Windows ARM64 发布流水线、个人历史源码部署兼容与超 512 MiB Trace 归档流式清理（2026-12-20，PR #311 已合并并升版验证）

- 历史源码个人部署执行就绪修复 `9f49c2f66`（小改动直推）：修复 `crabot-core/src/index.ts` `resolvePersonalExecutionReadyCheck` 在 `selectedHostInstallation(...) === null`（合法历史 Git 源码个人部署及 `desktop.yml` Step 73 `full-host.test.mjs` 夹具）时误判 `execution_protection_blocked` 的回归，并为 `.github/workflows/{managed-mcp,project-workspaces}.yml` 补齐 `crabot-core` 构建步骤。
- PR [#311](https://github.com/smilefufu/crabot/pull/311)（squash merge `f2416299`，`@claude` Approve [run `50604498054`](https://github.com/smilefufu/crabot/actions/runs/50604498054) 后自动合并）：① 完成 Windows 11 ARM64 D7a 收尾，将 `windows-11-arm` 接入 `.github/workflows/release.yml`（`$DirName = crabot-${Version}-windows-${{ matrix.arch }}`、`python-version: '3.12'`），并在 `release.yml` 与 `desktop-manual-installers.yml` `source` 作业补齐源码构建前 Windows checkout ACL 保护步骤；② `crabot-agent/src/core/trace-store.ts` 新增 1 MiB 原始 `Buffer` 流式行扫描器（`forEachJsonlLineSync` / `forEachJsonlLineAsync`），替换 `buildHistoricalIndex`、`rebuildIndex`、`cleanupTracesBeforeDate`（含逐文件异常隔离）与 `readManagerArchive` 的整文件字符串读取，消除单日 `.jsonl` 超过 `buffer.constants.MAX_STRING_LENGTH`（~512 MiB）时的 `ERR_STRING_TOO_LONG` 泄漏与读取失败。

### 沙盒主线（Linux system 容器隔离与个人版轻量执行保护，2026-12-19，PR #308 已合并）

- PR [#308](https://github.com/smilefufu/crabot/pull/308)（squash merge `adeaa328`，`@claude` Approve [run `50409538602`](https://github.com/smilefufu/crabot/actions/runs/50409538602) 后 `merge-gate` 自动合并；分支收口提交 `086fe813d`）：依据 `crabot-docs` `db001a6`（Spec `2026-12-17-{system-sandbox-personal-resource,sandbox-simplification-and-request-workspace,linux-system-request-workspace,protected-workspace-git-observation,personal-worker-application}-design.md` 及 `research/2026-12-14-harness-remaining-deliveries.md`），主仓合入 Linux `--system` 容器隔离与预算执行（cgroup 硬限额、重启恢复、`default_task` `w-request-<64 hex>` 请求工作区绑定、`inspect_workspace_git` 只读 Git 检查，Stage 3B 移除 system 外部终端容器链路）以及个人版轻量保护（Stage 3A 移除个人 OS 沙盒/MXC，保留内存压力准入、3 名额外部 Worker 上限与进程树收尾，并恢复私聊/群聊入站合批与 `SessionLane` / `AttentionScheduler`）。
- 跨平台实测与 CI 全绿回执（同源 `cece89300` → `086fe813d`）：`core-cli-integration.yml` 四平台矩阵（[`50356536698`](https://github.com/smilefufu/crabot/actions/runs/50356536698)）、`darwin-arm64` `.dmg` 候选包（[`50356546459`](https://github.com/smilefufu/crabot/actions/runs/50356546459)）、`win32-x64` `.exe` 候选包与真实 EXE UI/容量/ACL 验收（[`50356555883`](https://github.com/smilefufu/crabot/actions/runs/50356555883)）全部 `success`，并具备 Mac ARM64 个人 CLI 包、Linux ARM64 一次性 system/个人 VM 及 Linux x64 原生构建/双 KVM 转换全链实测。
- **后续（`@claude` 非阻塞记录 / 发布待办）**：确认 dispatch 阶段 `execution_protection_blocked` 已入站消息保留历史且不按原 `request_id` 重投的 UX 预期；正式发布标签时由 `release.yml` 完成 `.dmg` Apple Developer 签名与公证（根目录 `HANDOFF-2026-12-08-harness-sandbox.md` 已清理）。

### 受管 worktree 自动清理与 system-tasks 上下文同步（2026-12-18，PR #307 已合并）

- PR [#307](https://github.com/smilefufu/crabot/pull/307)（squash merge `412efff6`，`@claude` Approve 后自动合并）：依据 `crabot-docs` `e079584`（Spec `2026-12-18-managed-worktree-cleanup-and-system-chat-sync-design.md`、`protocol-agent-v3` `v3.23.31`、`protocol-crab-messaging` `v0.3.15`），实现 builtin Worker 及其直属子代理 `git worktree add` 命令边界双写归属（`<commonDir>/worktrees/<entry>/crabot-owner.json` 与 `LedgerWorker.managed_worktrees`）、停止/第 4 候选淘汰与超 48h 闲置巡检的三条件安全清理及非安全目录去重询问（`admin-web::system-tasks`）。
- 同步打通 `admin-web::system-tasks` 人类可见外发（每日反思摘要、`send_message`、失败直报、`memory_maintenance` 巡检询问）向 `admin-web::admin-chat` 上下文的镜像同步（`ManagerLoop` 互斥锁内按 `system-delivery:<messageId>` 幂等写入 `user` 轮次且不唤醒 LLM）；`crabot-agent` `tsc`（0 错误）与 12 组 `vitest`（693/693）及 CI 自动审校通过。

### Windows 11 ARM64 支持与收尾（2026-12-18 至 12-20，PR #306/#309/#310 已合并）

- PR [#306](https://github.com/smilefufu/crabot/pull/306)（squash merge `49facc55`，`@claude` Approve 后自动合并）：依据 `crabot-docs` `8d654dd`（Spec `2026-12-18-windows-arm64-support-design.md`、协议 `protocol-desktop.md` `v1.17.0` §1/§7.1）及 PR review 修订 `11cbfdb`（D7a 延后 `release.yml`），补齐 `win32-arm64` / `windows-arm64` 原生编译、运行时清单（`node`/`uv`/`rg`/按 target 分键 `portable_git`/`cua-driver-rs 0.34.1`）、单架构 NSIS Win11 ARM64 门禁（`IsNativeARM64` + Build `22000`）、发布契约与更新白名单、`install.ps1`、`httptools` `0.7.1 -> 0.9.0`（`uv.lock`）、`cryptography` `50.0.2 -> 51.0.1`（`darwin x86_64` 保持 `48.0.1`），以及 `desktop-manual-installers.yml` / `desktop.yml` 的 `windows-11-arm` 入口（本轮不含 `crabot-channel-slack` 改动与公开增量发版）。
- PR [#309](https://github.com/smilefufu/crabot/pull/309)（squash merge `e73a495d`，`@claude` Approve [run `50453158086`](https://github.com/smilefufu/crabot/actions/runs/50453158086) 后自动合并）：完成托管 `windows-11-arm` 验收修复（`native-build.cjs` / `legacy-module-records.mjs` ARM64 优先 `pwsh`、`program-references.h` 诊断与预算、`schedule-script-runner.ts` 原生进程身份、`desktop-manual-installers.yml` D5b Slack 校验及卸载/回归夹具），核验 Spec §5 四项（`PortableGit`、`crabot-native` 5 个二进制、`patchright`/`playwright` 共享 ARM64 Node + Prism Chromium、`electron-builder@26.15.3` 单层包与标准卸载 6/6）。托管 CI：`desktop-manual-installers.yml` [50282845376](https://github.com/smilefufu/crabot/actions/runs/50282845376)（`success`）、`desktop.yml` `suite=product` PR #308 前 [50404695081](https://github.com/smilefufu/crabot/actions/runs/50404695081)（全绿）与 PR #308 后 [50428861321](https://github.com/smilefufu/crabot/actions/runs/50428861321)（第 1–72 步全绿，留存候选包 [17286523801](https://github.com/smilefufu/crabot/actions/runs/50428861321/artifacts/17286523801) `Crabot-0.1.0-desktop.1-win-arm64-offline-candidate.exe`，压缩包 `536,714,821` B / `sha256:2ae9720d8e03bb60ffe01360745b1f07fbbd875be60cde7f6a11c0645a72033b`，未签名 `release_signed: false`，内含 `SHA256SUMS`）、`suite=regression` [50442326883](https://github.com/smilefufu/crabot/actions/runs/50442326883)（第 1–30 步及本 PR 全部 25 个改动文件对应测试通过）。
- PR [#310](https://github.com/smilefufu/crabot/pull/310)（squash merge `9376b654`，`@claude` Approve [run `50474104916`](https://github.com/smilefufu/crabot/actions/runs/50474104916) 后自动合并）与真机初步反馈（2026-12-20）：顺带收口 `managed-worktrees.ts` `runGit` 透传 `process.env` 的脱敏缺口（改用 `buildChildEnv` 并显式清除 `CRABOT_TOKEN`/`CRABOT_TASK_FRIEND_ID`）及 `request-spawn.test.ts` 7 项 Windows 夹具假设（[50473467922](https://github.com/smilefufu/crabot/actions/runs/50473467922) 四端含 `windows-2022` 通过）；外部 Windows 11 ARM64 真机初步反馈“目前未发现明显问题”。
- **后续可选（按需推进）**：① 按需切正式发布 tag 触发 5 平台发布、上传 `cdn.wowpy.cn` 并更新 `crab.vongcloud.com`；② 独立 follow-up 跟进 `crabot-agent` 在 Windows runner 上剩余 6 个旧测试夹具/超时项，以及未来若 `windows-arm64` 出现旧版目录迁移需求时一并扩展 `install.ps1` 旧目录匹配模式。

### Windows Job 证明排除 console host 子进程（2026-12-17，已部署）

- 事故：12-17 桌面启动报 `CRABOT_PREFLIGHT_FAILED`。直接诱因是 D: 仅剩 0.48GB 时 admin-web 运行 2.5 天后 Zone OOM，MM 以 `0xC0000409` 异常退出。根因是 12-10 Job 证明条件 `listChildProcessIds(root_pid) === []` 在 Windows 恒不成立（控制台子进程必带 `conhost.exe`），所有记录都拿不到证明，非交互预检无法自动收口。
- 修复 `069d132a`（小改动直推）：证明判定只忽略 `conhost.exe`（大小写不敏感），其他子进程或身份读取失败仍 fail-closed；单测矩阵 + Windows 真实 IPC 记录断言。Spec `2026-12-17-windows-job-proof-console-host-design.md`、`protocol-module-manager` v0.2.16（`crabot-docs` `2baa1d3`）。
- 部署：从 `069d132a` 构建 `0.1.0-desktop.53-local` 未签名候选（EXE 564,987,161 B，sha256 `3d334ff10e14d49314e269a04a39cfcd2421fda1b8ba794dff3d23e6cf775339`，位于 `.desktop-build/manual-53/installer-dist/distribution/`），停止实例与 GUI 后静默安装。
- 验收：安装后 4 条记录均带完整证明；`taskkill /F` 杀 MM 留下 4 条带证明残留，`crabot start -d` 非交互自动清除全部记录并启动成功，四模块 running、Admin 200。
- 已知既有失败：`module-manager-ipc` 的 “pins local control calls…” 在主干的当前环境同样失败（pinned control 复核），与本次无关。

### 通用 Channel Onboarding 与官方签名 Registry 归档（2026-12-13 至 12-15，PR #300 / #303 已合并）

- **通用 Channel Onboarding 与渠道收敛（PR [#303](https://github.com/smilefufu/crabot/pull/303)，`ad72a86f`）**：依据 `crabot-docs` `702dd71`，落地 `onboarding_methods[].params_schema`、`finishResult.authorized_identity` 自动认主与 fail-closed 冲突保护，迁移 `crabot-channel-feishu@0.1.4` 并同步收口官方目录刷新（`8b002fb8`）、`CordisChannelHost` 退出超时（`eb9e97b4`）与直接回复跳过 `group_attention` 120s 延迟（`0092f143`）。
- **官方签名 Channel Registry（PR [#300](https://github.com/smilefufu/crabot/pull/300)，`26680457`）**：依据 `crabot-docs` `77c3203`，上线 Ed25519 双公钥签名目录 `@crabot/channel-registry@0.1.0` 与 `ChannelRegistryClient`/`ChannelPackageStore`、`x-runtime-path` 配置回写及宿主 env 白名单，并完成 `feishu@0.1.3` / `slack@0.1.5` / `matrix@0.1.0` 双源发包与实网安装验签（相关源码目录随后已由 PR #316 迁至 `crabot-official-channels`）。

### v2026.12.13.1 / 0.9.0-rc.5 Windows 增量发包（2026-12-13，已公开发包与下载页上线）

- [发布页](https://github.com/smilefufu/crabot/releases/tag/v2026.12.13.1)（标题：`Crabot v2026.12.13.1 (Desktop 0.9.0-rc.5 · Windows)`，`make_latest: false`；`Latest` 保持 rc.4 供 Mac/Linux），源码固定 `201cf7a8584229968f3ca7d8fef26005dc2b0f89`，收录 Windows 卸载重做（#292/#293/#297/#298：标准卸载程序、只许完成不许失败、可选删除数据、超 260 字符路径修复、被拒后菜单恢复）。
- 附件 3 个（Windows x64 安装包 `553300011` B / sha256 `a7c6ead776fe057966ad892604d8cc5b9861f25c6264cb8fd00172394383dcfa` + `.sha256` + [0.9.0-rc.5-verification.json](https://github.com/smilefufu/crabot/releases/download/v2026.12.13.1/0.9.0-rc.5-verification.json)）→ 发布构建 [49057886260](https://github.com/smilefufu/crabot/actions/runs/49057886260)：安装器构建与单层实机验收通过；末位 EXE 实机 UI 验收作业在收尾阶段撞 30 分钟作业限时被标记取消，UI 全程日志（制品 `windows-wrapper-ui-acceptance-*`）显示安装向导各页正常，未重跑（用户指示特殊情况不拦发版）。
- 下载站 `crab.vongcloud.com` 已原子切流至 `releases/20261213-0.9.0-rc.5`：releases.json 置顶 rc.5、verify.cjs 16 项全过、首页/下载页/GitHub 直链实测 200（安装包抽验 PE 头一致）。构建前修复主干 5 处发布链路测试漂移（windows-offline-update / instance-runtime stale-creator / legacy-desktop 复制清单 / 单层验收快捷方式比较与 ASCII 目标目录）；站点侧 refresh-releases.py 兼容 python3.8、source 页面文件同步 rc.4、verify.cjs 五处旧数据假设改动态推导（服务器 PROGRESS.md 有记录）。
- **未完成**：国内 CDN（cdn.wowpy.cn）上传在用户手里，传完核验补 `domestic_url`；真机 Win10/11 人工验收；PR 2（删除旧方案代码）。
### 桌面卸载简化与 Windows 实装实卸验收（2026-12-11 至 12-13，PR #292/#293/#297/#298，已合并）

- 卸载简化 PR 1 [#292](https://github.com/smilefufu/crabot/pull/292) + [#293](https://github.com/smilefufu/crabot/pull/293)：Windows 用随包生成的标准卸载程序（`uninstall.exe`），应用停止服务后写下待删清单，再由卸载程序删除；删不掉的列为残留逐项报告，唯一不开始删除的情形是服务未能确认停止；新增“同时删除应用数据”（默认不勾，工作成果保留）。协议 `protocol-desktop` §7.3 v1.16.1（删除范围与 v1.15.0 相同），spec `2026-10-24-desktop-retained-data-uninstall-design.md`。
- 实装实卸验收（`desktop.yml` 的 “Standard Windows removal program acceptance”）此前从未运行到；逐轮修正验收脚本与主干既有问题后，[run 49015104013](https://github.com/smilefufu/crabot/actions/runs/49015104013) 首次整轮通过（失败 0、跳过 0）：应用菜单卸载→保留数据原地重装、系统入口卸载（含中文路径）、删除应用数据、中断后续办、服务未确认停止与文件被占用、深安装路径，六个场景全部通过。
- [#295](https://github.com/smilefufu/crabot/pull/295)（卸载时整目录删除运行时文件夹）依据的根因说明未经验证且是错的，已由 [#297](https://github.com/smilefufu/crabot/pull/297) 撤销。真因是那些文件的完整路径超过 Windows 的 260 字符上限，卸载程序够不着。
- [#298](https://github.com/smilefufu/crabot/pull/298) 修复验收暴露的两个产品问题：①路径超过 260 字符的文件既不删也不报告——存在性检查与删除加 `\\?\` 前缀（`ManifestLongPathAware` 声明因构建所用 NSIS 3.0.4 没有该指令而未加；数据目录自身超长时子文件夹的递归删除未覆盖）；②卸载被拒后菜单项变灰点不了——请求结束后重建菜单。
- 期间直推 main 的主干既有修复：原生目录权限预检误判、以及它拒绝托管 runner 工作目录（`861ae7dd`）；CLI 冒烟与模块健康检查改走进程间通道（`7da24736`、`2da44b27`）；移除已被取代的旧卸载验收步骤（`ba429493`）。
- **未做**：用户本人在普通账号 Windows 10/11 上的一次人工验收；PR 2（只删除旧方案代码与测试，不改行为）。已知边界：应用若在启动检查的一两秒内被强行结束会留下检查记录，之后停机与卸载被拒，再正常启动一次即恢复。详见 [crabot-docs 实施计划](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/plans/2026-12-11-desktop-uninstall-simplification-implementation.md)。

### Manager 无错误 activity 冷场监督（2026-12-12，PR #296，已合并）

- 协议 `protocol-agent-v3` **3.23.20** + spec `2026-12-12-manager-activity-wake-policy-design.md`（`crabot-docs` `f94a268`）：无错误 `activity_available` 不实时伴读；per-worker 连续 15 分钟无新进度且仍有未读时至多一次冷场监督；`has_error=true` 与 `turn_completed` 等立刻唤醒不变。
- 实现：`NativeActivityStore` 用 `retry_after_at` 武装/刷新冷场；投递打 `quiet_supervision`；终态丢弃未到期 pending；`turn_completed` 后 `consumeQuietPendingForIncarnation` 避免完成回合后再监督同段进度（Claude review 真实风险已修）。
- 合并：`c81fcea4`（squash #296）；Claude Approve 后自动合并。

### v2026.12.10.1 / 0.9.0-rc.4 桌面与 CLI 全平台预览版（2026-12-10，已公开发包与官网同步）

- [发布页](https://github.com/smilefufu/crabot/releases/tag/v2026.12.10.1)（标题：`Crabot v2026.12.10.1 (0.9.0-rc.4)`，`Latest`），源码固定 `caceb5e4bbf2951a6c42f945a440a412053784a3`，收录上下文分层压缩 v2 与超窗恢复闭环（PR #286 / #287 / #288）及 Windows 安装目录权限与文件系统加固（PR #289）。
- 附件齐备共 17 个（4 平台桌面 `candidate` 安装包 + 4 平台 CLI 归档 + 8 份 `.sha256` 校验文件 + [0.9.0-rc.4-verification.json](https://github.com/smilefufu/crabot/releases/download/v2026.12.10.1/0.9.0-rc.4-verification.json)）：
  - `mac-arm`（`Crabot-0.9.0-rc.4-mac-arm64-candidate.dmg`，`528853654` B，sha256 `ea4745325d1900d569c7bb85fe7602944c07a5b37358ccfbcd1f3692d67b869d`）→ 原生 CI [48485140500](https://github.com/smilefufu/crabot/actions/runs/48485140500) 通过；
  - `mac-intel`（`Crabot-0.9.0-rc.4-mac-x64-candidate.dmg`，`555207007` B，sha256 `5774d788413537c055df41ab09734fc78c978e7bd8e0efc2bbbd5228e76b24db`）→ 原生 CI [48485153254](https://github.com/smilefufu/crabot/actions/runs/48485153254) 通过；
  - `win`（`Crabot-0.9.0-rc.4-win-x64-offline-candidate.exe`，`553242695` B，sha256 `31676738133b9c9cf2036c02a3de80200976be3df5711d580e6e077ec424c9ad`）→ 原生 CI [48485160720](https://github.com/smilefufu/crabot/actions/runs/48485160720)（打包/冷启/`wrapper-capacity` 通过；因前置用例在 `%LOCALAPPDATA%\Crabot\desktop-integration\installation.json` 留存测试定位符，修复 [verify-windows-install-dir-ui.ps1](.github/scripts/verify-windows-install-dir-ui.ps1) `239af2b1` 后复用同一精确 `.exe` 复测 [48491215874](https://github.com/smilefufu/crabot/actions/runs/48491215874) 全部通过）；
  - `linux`（`Crabot-0.9.0-rc.4-linux-amd64-candidate.deb`，`901684488` B，sha256 `6eec4e683f623d6bf93d76b9107471078d716b55517d0399a385102d80926dd6`）→ 原生 CI [48485168319](https://github.com/smilefufu/crabot/actions/runs/48485168319) 通过；
  - 4 平台 CLI 归档（`darwin-arm64`、`darwin-x64`、`linux-x64`、`windows-x64`）→ 原生 CI [48485127349](https://github.com/smilefufu/crabot/actions/runs/48485127349) 通过；
  - 归档校验 run [48492741121](https://github.com/smilefufu/crabot/actions/runs/48492741121) 通过；tag 触发的冗余 `release.yml`（[48493567213](https://github.com/smilefufu/crabot/actions/runs/48493567213)）已即时取消，发布编排保留在 `origin/release/verify-v2026.12.10.1`。
- 国内镜像与官网下载页同步完成：4 个桌面安装包均已上传 `cdn.wowpy.cn`（`mac-arm`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261210/1e98711a46c2d25c.dmg`、`mac-intel`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261210/57e6215dd5e0c19a.dmg`、`win`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261210/e20d61cdb6237a4e.exe`、`linux`: `https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261210/d3ec3a1d23e5cd22.deb`）并通过回源流式全量 SHA-256 校验；`https://crab.vongcloud.com/download-assets/releases.json`（release `20261210-0.9.0-rc.4`，`updated: 2026-12-10`）原子切流上线，首页、下载页、脚本及全部 8 条 GitHub/CDN 链接均实测 HTTP 200 且 `Content-Length` 一致。仍为未签名预览版（`release_signed: false`）。

### Windows 安装目录 ACL 与文件系统校验加固（2026-12-10，PR #289，已合并并随 v2026.12.10.1 发布）

- 对应 `0.9.0-rc.3` 实机安装到 `D:\Crabot` 启动即报 `CRABOT_DATA_NOT_PRIVATE` 且误入“保留原数据”恢复引导的事故（merge `93e03bd5`、`a7e223c3`、`62ad0c66`；spec `crabot-docs/superpowers/specs/2026-12-10-windows-install-directory-acl-hardening-design.md`、`protocol-desktop.md` v1.14.4，`crabot-docs` `0de3f0b`）：
  1. **D1 安装目录卷与 ACL 前置加固**（`existing-directory-access.h`、`windows-install-directory.cc`）：校验本地固定非只读 NTFS/ReFS 卷，新建目录后复核私有 ACL；先判空后验权（`Administrators`/当前用户空目录可直接私有化重建）；拒绝未知非空目录（退出码 `13`）并消除 `EqualSid` 跳过缺陷，所有非空目录均强制执行完整 `DiagnoseExistingDataAccess`；
  2. **D2 NSIS 选目录页只读预检与延迟写注册表**（`windows-offline-installer.nsi`）：`MUI_PAGE_DIRECTORY` `DirectoryLeave` 调用只读 `--check-target`，异常退出码 `10..15` 弹窗明确指导并停留在选目录页，`/S` 静默安装保留同套校验；`InstallLocation` 写入延后至 `finish-fixed-install.mjs` 完成后；
  3. **D3 诊断原因、路径角色与启动审计落盘**（`private-file.h`、`desktop-management.cjs`、`desktop-first-launch.mjs`、`finish-fixed-install.mjs`、`desktop-data-import.mjs`、`crabot-desktop/src/{main,bootstrap-log,windows-first-launch,mac-first-launch,ubuntu-first-launch}.ts`）：新增只读 N-API `inspectDirectoryAccess` 暴露具体主体/卷原因，区分目录角色与规范路径提示并保持 `DesktopDiagnostics` 脱敏；`fixedWindows` 启动先验 `windowsRoot` 再建 `data/desktop-profile`，`dataLocationError` 及 Ubuntu/macOS 首启失败写入 `bootstrap.log`（Windows 在拒绝 symlink 后放行非规范盘符大小写）；
  4. **D4 路由纠偏**（`controller.ts`）：`CRABOT_DATA_NOT_PRIVATE` 归入 `error` 态而非 `migration_required`，保留脱敏引导与重试入口；
  5. **D5 兼容 `CREATOR OWNER`**（`existing-directory-access.h`）：允许 Windows 标准仅继承 `CREATOR OWNER`（`WinCreatorOwnerSid` + `INHERIT_ONLY_ACE`）条目，其余普通用户/组写权限继续拒绝。
- **PR #289 Review 对齐与 CI 补齐**（`a7e223c3`、`62ad0c66`、`ef99ca76`、`f2fd30d3`、`f02f3569`）：
  - 采纳 `@claude` Approve（run [48461661921](https://github.com/smilefufu/crabot/actions/runs/48461661921)）意见将 `InspectDirectoryAccess` 卷支持检查改为在 ACL 未通过或 `GetSecurityInfo` 失败时补充诊断原因以对齐 spec §3 原有语义；为 `desktop-installer-profile-probe.yml` 补齐 `Protect the Windows test checkout before source builds`、修复 PR #238 遗留 `probe-windows-single-layer-installer.mjs` `core-files.json` fixture 漂移并将 5 项桌面单测纳入 `directory_only` 回归；
  - 补强 `windows-install-directory.cc` 对裸 2 字符盘符参数（如 `D:`）直接返回退出码 `10`（`drive_root`），并在 `desktop-manual-installers.yml` `installer` 作业补齐 Windows checkout ACL 保护、`windows-ui` 作业接入 [.github/scripts/verify-windows-install-dir-ui.ps1](.github/scripts/verify-windows-install-dir-ui.ps1)。
- **验证**：
  - macOS 定向回归 238 + 41 通过（0 失败，8 项 `win32` 跳过）；实机 `windows-latest` CI `desktop-installer-profile-probe.yml`（`directory_only=true`，run [48464657423](https://github.com/smilefufu/crabot/actions/runs/48464657423)）完整通过——MSVC `win32-x64` 全量编译、`probe-windows-install-directory.mjs` 16/16、`private-file-paths` 7/7、`process-identity` 17 通过 / 2 条件跳过、`probe-windows-single-layer-installer.mjs` 4/4、9 项 `crabot-desktop` 回归 115/115、`removal-frame.test.mjs` `publish-source-remove-public` 5/5 通过（前一轮 [48463685359](https://github.com/smilefufu/crabot/actions/runs/48463685359) 曾见 `publish-source-remove-public-entry` 自清理偶发 10s 留存 `['cleanup.exe', 'gui', 'profile']`，已单记 follow-up）。
  - **实机真 EXE 全链路端到端验收通过**：[Run 48471858064](https://github.com/smilefufu/crabot/actions/runs/48471858064) 在 `windows-latest` 成功编译并冷启冒烟完整离线候选安装包（制品 `crabot-win32-x64-offline-test-2c4386b263f38d5bb3f8f98d2cf04f3cf57a13db`，`Crabot-0.1.0-desktop.19-win-x64-offline-candidate.exe`，`553,247,630` B，SHA-256 `0b10b3b3d5f37b975742ceb615206b4c91321848045b42836db4ca3eead8cdb4`，保留 7 天）；复用该精确 EXE 的实机 UI + 打包 `Crabot.exe` 验收 [Run 48477457610](https://github.com/smilefufu/crabot/actions/runs/48477457610) 全部通过——覆盖：⑴ 脏目录/宽 ACL/FAT32 静默 `/S /D=` 拒绝（`dirty_exit=1 broad_exit=1 fat32_exit=1`，文件/ACL/注册表未改且不回退 `%USERPROFILE%\Crabot`；注：NSIS 默认 `AllowRootDirInstall false` 对 `/S /D=D:\` 由 exehead 忽略并在 UI 灰置 `安装(&I)`）与 UI 禁用 `D:\`；⑵ `12 GiB` FAT32 VHD 弹窗拒绝（`unsupported_filesystem detail=FAT32`）；⑶ 非空未知目录弹窗拒绝并保原文件；⑷ 已存在但含 `Authenticated Users / Users` 写权限目录弹窗拒绝并保数据与 ACL；⑸ 1:1 复现预建空 `D:\Crabot`（继承 `Authenticated Users:(OI)(CI)(M)`）UI 一次安装成功、收口私有受保护 ACL、Finish 拉起真 `Crabot.exe`、绑定 `desktop-installation.json`、落盘 `app-ready` 并拉起全部 3 个核心模块（`admin-web`、`crabot-agent`、`memory-default`）；⑹ 宽 ACL 下的真 `Crabot.exe` 启动前即在 `%APPDATA%\Crabot\bootstrap\desktop-profile\bootstrap.log` 写入 `phase=data-preparation-failed` / `code=CRABOT_DATA_NOT_PRIVATE`（不建 `data/`、不改原 ACL），修正 ACL 后 `/S` 覆盖重装保留 `data\sentinel.txt`；已在 `v2026.12.10.1 / 0.9.0-rc.4` 全平台版本随包发布并同步验收（[48491215874](https://github.com/smilefufu/crabot/actions/runs/48491215874)）。
  - **历史遗留 follow-up（非本次范围）**：在 [Run 48470113199](https://github.com/smilefufu/crabot/actions/runs/48470113199) 观察到 `main` 上 `desktop-manual-installers.yml` 原有漂移：`source` 作业缺少 Windows checkout ACL 保护步骤；`scripts/lib/__tests__/instance-runtime.test.mjs:219` 因 PR #253 改为优先读 `listChildProcessIds` 而单测仅 mock `listProcessIds` 在 Windows 失败。

### v2026.12.9.1 / 0.9.0-rc.3 桌面预览版（2026-12-09，Windows 10 2004+ 增量发包与官网同步）

- [发布页](https://github.com/smilefufu/crabot/releases/tag/v2026.12.9.1)（标题：`Crabot v2026.12.9.1 (Desktop 0.9.0-rc.3 · Windows)`，`make_latest: false`；`Latest` 仍保持为 [v2026.12.4.1](https://github.com/smilefufu/crabot/releases/tag/v2026.12.4.1)），源码固定 `5ccf9fb6a9b6c0f898492a7e7e3aff399b81b902`（PR #285 放宽 Windows 安装器系统版本门禁至 Win10 2004 / Build 19041+；macOS/Linux 继续沿用 `v2026.12.7.1` / `v2026.12.4.1`）。
- 附件共 3 个（Windows x64 安装包 + `.sha256` + [0.9.0-rc.3-verification.json](https://github.com/smilefufu/crabot/releases/download/v2026.12.9.1/0.9.0-rc.3-verification.json)）：
  - `win`（`Crabot-0.9.0-rc.3-win-x64-offline-candidate.exe`，`553196732` B，sha256 `5f9d08215fa7d71f693fd3e15661a05701551d8ccd5ddddf102a4b296e81be52`）→ 原生 CI [48203417240](https://github.com/smilefufu/crabot/actions/runs/48203417240)（含实机 EXE 安装验证）通过；
  - 归档校验 run [48206641806](https://github.com/smilefufu/crabot/actions/runs/48206641806) 通过；tag 触发的冗余 `release.yml`（[48206816124](https://github.com/smilefufu/crabot/actions/runs/48206816124)）已即时取消，发布编排保留在 `origin/release/verify-v2026.12.9.1`。
- 国内镜像与官网下载页同步完成：安装包已上传 `cdn.wowpy.cn`（`https://cdn.wowpy.cn/teachFile/agents/tools/vong/20261209/3091990513ef4a4d.exe`）并完成全量 `553196732` B SHA-256 校验；`crab.vongcloud.com`（release `20261209-0.9.0-rc.3`）原子切流上线，更新 `index.html` / `install.html` 文案与 `site.js` 首页按平台选最新包（Win→`0.9.0-rc.3`、Mac→`0.9.0-rc.2`、Linux→`0.9.0-rc.1`）及 UA-CH `platformVersion >= 10` 自动识别；首页、下载页及全部 8 条 GitHub/CDN 链接均实测 HTTP 200 且 `Content-Length` 一致。仍为未签名预览版（`release_signed: false`），Windows 10 真机业务验收单列；未来 MXC 原生沙盒仍需 Win11 24H2+，Win10 不启用该原生沙盒且不影响主程序运行。

### Windows 10 (2004 / Build 19041+) 桌面版支持（2026-12-09，PR #285，已合并并随 v2026.12.9.1 发布）

- Spec：`crabot-docs/superpowers/specs/2026-12-09-windows-10-support-design.md`，协议 `protocol-desktop.md` v1.14.3 §1（`crabot-docs` `5a1de73`）。
- 审计确认全仓仅 `scripts/desktop/windows-offline-installer.nsi` `.onInit` 硬编码 `CurrentBuildNumber >= 22000` 门禁，代码实际最高系统依赖为 `robocopy /SJ`（Win10 2004 / Build 19041）。将该门禁放宽至 `19041` 并更新提示文案，同时在 `crabot-desktop/tests/windows-installer-layout.test.mjs` 补充双向断言（3/3 通过）。PR #285 获 `@claude` Approve（run [48203100992](https://github.com/smilefufu/crabot/actions/runs/48203100992)）并自动 squash 合并。

### v2026.12.7.1 / 0.9.0-rc.2 桌面预览版（2026-12-07，Windows + macOS 已公开发包与 CDN 同步）

- [发布页](https://github.com/smilefufu/crabot/releases/tag/v2026.12.7.1)（标题：`Crabot v2026.12.7.1 (Desktop 0.9.0-rc.2)`，`make_latest: false`；`Latest` 仍保持为 [v2026.12.4.1](https://github.com/smilefufu/crabot/releases/tag/v2026.12.4.1) 供 Linux/CLI 入口），源码固定 `542ff3a51cb4800cebfa5271ebb342f8f4a91470`，收录 PR #283（`wowpy`）与 PR #284（桌面端端口回退与启动诊断）。
- 附件共 7 个（3 平台桌面安装包 + 3 份 `.sha256` 校验文件 + [0.9.0-rc.2-verification.json](https://github.com/smilefufu/crabot/releases/download/v2026.12.7.1/0.9.0-rc.2-verification.json)）：
  - `mac-arm`（`Crabot-0.9.0-rc.2-mac-arm64-candidate.dmg`，`528875250` B，sha256 `42241f0761cbd6af5b72b595f90039666946903cab1fefa65ec33ab553b17d00`）→ 原生 CI [47820439702](https://github.com/smilefufu/crabot/actions/runs/47820439702) 通过；
  - `mac-intel`（`Crabot-0.9.0-rc.2-mac-x64-candidate.dmg`，`555184627` B，sha256 `a7cf30e8e34f72c97a6937317f4e4e51910be194d6afc242dac82bcaa7d540cf`）→ 原生 CI [47820450128](https://github.com/smilefufu/crabot/actions/runs/47820450128) 通过；
  - `win`（`Crabot-0.9.0-rc.2-win-x64-offline-candidate.exe`，`553196723` B，sha256 `69bf80a4445b72179700bc16448cc43388b73a03489a2defcefb31611e611b7b`）→ 原生 CI [47820461954](https://github.com/smilefufu/crabot/actions/runs/47820461954)（含实机 EXE 安装验证）通过；
  - 归档校验 run [47826572169](https://github.com/smilefufu/crabot/actions/runs/47826572169) 通过；tag 发布触发的冗余 `release.yml`（[47827436409](https://github.com/smilefufu/crabot/actions/runs/47827436409)）已即时取消，发布编排保留在 `origin/release/verify-v2026.12.7.1`。
- 国内镜像与官网下载页同步完成：3 个安装包均已上传 `cdn.wowpy.cn` 并通过回源流式全量 SHA-256 校验；`https://crab.vongcloud.com/download-assets/releases.json`（release `20261207-0.9.0-rc.2`）原子切流上线，首页、下载页及全部 6 条 GitHub / CDN 链接均实测 HTTP 200 且 `Content-Length` 一致。仍为未签名预览版（`release_signed: false`）。

### 桌面端受管回环 Web 端口回退、启动失败收口与访问地址展示（2026-12-07，PR #284，已合并并随 v2026.12.7.1 发布）

- 对应 Windows 11 `0.9.0-rc.1` 首次启动时 `admin-web` 监听 `127.0.0.1:3000` 遇到 `listen EACCES` 退出、MM 滞留后台并导致 GUI 陷入 `DESKTOP_UNAVAILABLE` 循环的问题（merge `542ff3a5`，spec `2026-12-07-desktop-web-port-fallback-design.md`，`protocol-desktop.md` v1.14.2 §3.1 / §3.3）：
  1. 新增 `scripts/lib/web-port.mjs`，仅当 `desktop-managed.json` 存在、回环地址、未显式指定 `CRABOT_ADMIN_WEB_PORT`、`OFFSET === 0`、非 `dev` 且非 `system` 时按 `3000 → 18300..18309 → 0` 自动避让，并移除 `start-core.mjs` 过时的 `19000` TCP 探测，纳入 `verify-release-payload.mjs` 校验清单；
  2. 运行期 `instance-runtime.json` 新增可选 `web_port`（不写回配置），供 `status.mjs` / `check.mjs` 展示与探活当前端口（对齐运行期 `mm_port` 并修复 `check.mjs` 无 `CRABOT_PORT_OFFSET` 时缺 `{ homeDir }` 异常）；
  3. `launchBackgroundCore` 在 `admin-web` 进入终态 `error` / `schema_mismatch` 时快速失败并经同代际校验调用 `stopInstance` 精确收口，`DesktopController` 区分 `CRABOT_PORT_BUSY`（含 `EACCES` 提示）、`CRABOT_PORT_INVALID` 与 `CRABOT_START_FAILED`；
  4. `crabot-admin` 与 `desktop-session-client.mjs` 对 `DESKTOP_UNAVAILABLE` 记录脱敏错误码；`ChangePasswordDialog.tsx` 在桌面就绪态展示当前 `admin_url` 及复制/打开按钮。
- 验证：Node 定向 54 通过 / 1 Windows 跳过，`crabot-admin`、`crabot-admin/web`（3/3 + build）及 `crabot-desktop`（57/57 + build）通过；PR #284 获 `@claude` Approve（含 `REACHEDRUNNING` 瞬间崩溃遇 MM 退避窗口与 TOCTOU 两条非阻塞理论项记 follow-up）；完整的「桌面端默认关闭 WebUI 与设置页显式开关」留待独立 follow-up spec。

### 小栖科技（`wowpy`）预设供应商与默认上下文支持（2026-12-07，PR #283，已合并并随 v2026.12.7.1 发布）

- 新增内置 `wowpy`（小栖科技）预设供应商（merge `5f4c32c7`，spec `2026-12-07-wowpy-preset-vendor-design.md`）：OpenAI 格式、`https://token.wowpy.cn/v1`、`/models` 自动拉取、`500K` 默认上下文回退（允许被 API / 目录 / 用户配置覆盖）、DeepSeek 及主流多模态模型 vision 提示、与 128×128 品牌 Logo；不设 `default_models`，无效 key 明确报错。

### Builtin Worker `Bash` 后台卫生治理与 Windows MSYS2 精确回收（2026-12-06，PR #282，已合并，未部署）

- 对应 `192.168.28.250` 实测残留上百个 `bash.exe`/`tail.exe`/`grep.exe`/`find.exe` 与全盘扫描问题（merge `8f0d08be`，spec `2026-12-06-builtin-bash-bg-governance-design.md`，protocol v3.23.13 §7.2，与 Execution Safety / Sandbox 职责正交）：
  1. **B1 保留 10s 自动转后台**：保留 `FOREGROUND_GRACE_PERIOD_MS = 10_000` 语义；
  2. **B2 后台卫生控制**：`BgShellWatchdog` 强制 30m 硬墙钟 TTL；转后台返回附带活跃列表；拦截同 owner 重复 `sleep` 轮询；10 个活跃后台 shell 宽松熔断（10s 内短命令不受阻，试图转第 11 个时强杀并返回活跃列表）；
  3. **B3 整盘扫描硬拦截**：`Bash` 入口硬拦截整盘/根目录/家目录级无界 `find` / 递归 `grep`（放行管道 `grep` 与窄子目录），增补 `BUILTIN_WORKER_TOOL_HYGIENE` 与工作区扫描转后台点名提示 `Kill` + `Grep`/`Glob`；
  4. **B3.5/B4 旁路判定**：跑满 3m 触发一次 `cost_effective` 判定（15s 超时、不可信数据分隔；故障/超时按扫描类 `fail-closed` 终止、普通命令 `fail-open` 延至 30m TTL），终止写入 `.log` 与 `terminated_reason` 退出通知；
  5. **B5 Windows MSYS2 进程树回收**：记录 MSYS2 `PGID`/`WINPID`，`killShellTree` 经 `/usr/bin/ps -a` 核对 root `WINPID` 后执行 `kill -9` + `taskkill /F /T` 清理 `fork+exec` 脱链孙进程（无元数据或核验失败安全退回 root `taskkill /F /T`）。
- 验证：`crabot-agent` `tsc --noEmit` 0 errors；12 套件 177/177 通过（含 `bg-shell-governance` 38/38、`msys-process-tree` 6/6、`bash-tool` 22/22、`bg-shell` 30/30、`bg-tools` 22/22、`builtin-bg-delivery` 15/15、`workspace-relocation-process-rpc` 22/22），`role-prompts` builtin 4/4 通过，`workspace-background-processes` 非 spy 14/14 通过；Windows 实机端到端 `Kill` 待部署验收。
- Review：PR #282 获 `@claude` Approve 并自动 squash 合并，3 条非阻塞项（`resource_scope` 竞态漏写原因、根 bash 先退出时孤儿孙进程安全降级待实测、`Kill` `resource_scope` 未调用 `onShellKilled`）留 follow-up。

### `inspect_project_docs` 有界扫描与 `.gitignore` 策略（2026-12-06，PR #281，已合并，未部署）

- 对应 `192.168.28.250` 主控线程调用 `inspect_project_docs(search, path="build_tmp")` 遍历大量产物阻塞 33.4 分钟事故（merge `2337ee17`，spec `2026-12-06-inspect-project-docs-bounded-scan-design.md`，protocol v3.23.13 §4.3）：
  1. 扩充 `EXCLUDED_DIRECTORIES`（`.worktree`/`.worktrees`/`.venv`/`venv`/`__pycache__`/`.pytest_cache`/`.ruff_cache`/`.mypy_cache`/`.cache`/`target`），隔离项目根以上 `.gitignore`（`--no-ignore-parent --no-ignore-global`），允许显式 `path` 穿透被 ignore 的目录；
  2. `search` 改受控 `rg`（`--type-add`/`--type`、`1 MiB` 单文件上限、早停 `stoppedEarly`、`resolveExisting` 复核）；`list` 仅对分页切片做 `stat`；
  3. 增加 15s 硬超时、5,000 `list` 候选上限、`abortSignal` 传播与 `truncated_reason`/`hint`。
- 验证：`crabot-agent` `tsc --noEmit` 0 errors；`ripgrep-helper`（15/15）、`project-doc-tools`（33/33）等共 8 个相关测试文件 240/240 通过。
- Review：PR #281 获 `@claude` Approve 并自动 squash 合并，4 条非阻塞理论风险（中间层带 `/` ignore 规则基准偏差、5k 上限多线程顺序、复核剔除后偶发漏标 `truncated`、含换行 query 行为）留 follow-up。

### 分层上下文压缩优化与入口限流（2026-12-06，PR #280，已合并，未部署）

- 对应真实生产长任务压缩膨胀与 72KB 大工具回包问题（merge `c99b5b43`，spec `2026-12-06-layered-context-compaction-design.md`，protocol v3 §4.2 / §4.3）：
  1. **第 1 层入口限流（`worker-tools.ts`）**：`boundWorkerActivityPayload` 将 Manager `get_worker_activity` 返回序列化 JSON 限制在 32 KB，超限时保留 `runtime`、`next_cursor` 与最新活动（标 `truncated` / `omitted_earlier_count`），单条超大时降级剥离 `detail` 并按 UTF-8 / UTF-16 代理对安全裁剪；Admin `get_worker_trace` 不受影响。
  2. **第 2 层零 LLM Prune 与短路（`context-manager.ts` / `loop.ts`）**：`fit_hard_cap` 边界先对保护窗口 `min(30K, 15% 窗口)` 之外 `>2000` 字已消化旧 `tool_result` 留 ~800 字头尾片段（严守 `assistant`/思考签名/`tool_use.input`/受保护输入与未消化结果不变）；降至 `<= 85% hardCap`（`force` 且本机低估时另要求降幅 `>=30%`）即原子提交短路跳过 LLM 摘要；回落第 3 层若首批即失败恢复原始未清理状态，`context_assembly` span 记录 `pruned_tool_results`。
  3. **第 3 层序列化保底与滚动收敛（`context-manager.ts`）**：Manager `tool_result` 限 4000 字头尾保留（`tool_use.input` 仍全文保留），builtin 改 2000 字头尾保留；`DEFAULT_COMPACT_SYSTEM_PROMPT` 增约 2000~4000 字软预算与退场规则，且 `previousSummary > 6000` 字时追加显式瘦身指令；继续不传硬 `maxTokens` 与 `thinking`。
- 验证：`crabot-shared` 与 `crabot-agent`（`tsc --noEmit` + `tsc`）构建通过；6 个核心套件 272/272 通过（含 `context-manager.test.ts` 55/55、`loop.test.ts` 165/165），`worker-tools.test.ts` 中 `get_worker_activity` 新旧用例通过（仅 line 277 文案断言属 `origin/main` 既有差异）；使用 `192.168.28.250` 配置的 `token.vongcloud.com` `deepseek-flash` 完成合成样本 A/B 重放（4 轮 21.9K 胖摘要滚动输入 token `-79%`、输出 token `-37%`、耗时 `-40%`、摘要由 `21906 → 3534` 字收敛、下游 6 题 QA `6/6`；C1 大 `tool_result` 场景 0 LLM 调用短路替代原 39.7s / 455K inTok 调用）。
- Review：PR #280 获 `@claude` 无阻塞 Approve 并自动 squash 合并，3 条非阻塞建议中 #1（`before<=hardCap && force` 的 `0.7` 保守短路条件）与 #2 后续建议已补入 spec。

### v2026.12.4.1 / 0.9.0-rc.1 最终预览版（2026-12-04，已公开发包）

- [发布页](https://github.com/smilefufu/crabot/releases/tag/v2026.12.4.1)（标题：`Crabot v2026.12.4.1 · 最终预览版 (0.9.0-rc.1)`，`Latest`），源码固定 `c6e04de8543032e5e0d84355fee6ea481887b762`。定位为接入完整沙盒隔离前的公开最终预览版，已收录 `6c4a21d6..c6e04de8` 全部改动（含 `#277` 自省与 MCP/Skill 自管理 Phase 1、`#278` GUI 启动关键路径 Tier 1 优化、`a686f094` 托管 IPC 句柄释放、`c6e04de8` compaction 重试阶段配置热更及此前已合并的 `#263`–`#276`）。
- 附件齐备共 17 个：Mac ARM64 / Mac Intel / Windows x64 / Ubuntu x64 桌面 `candidate` 安装包与 4 平台 CLI 归档（8 个主包 + 8 个 `.sha256` 校验文件 + [0.9.0-rc.1-verification.json](https://github.com/smilefufu/crabot/releases/download/v2026.12.4.1/0.9.0-rc.1-verification.json)）。
- 原生 CI 验收通过：
  - 桌面包：[Mac ARM](https://github.com/smilefufu/crabot/actions/runs/47268784756)（首轮 [47261710881](https://github.com/smilefufu/crabot/actions/runs/47261710881) 在 `macos-15` 队列未取得执行机即被取消后重试通过）、[Mac Intel](https://github.com/smilefufu/crabot/actions/runs/47261716969)、[Windows](https://github.com/smilefufu/crabot/actions/runs/47268790112)（对齐 `native-foundation.yml` checkout ACL 后通过）、[Ubuntu](https://github.com/smilefufu/crabot/actions/runs/47261728123)。
  - CLI：[Mac ARM / Mac Intel / Linux 三路通过](https://github.com/smilefufu/crabot/actions/runs/47261732972)、[Windows 单独重跑通过](https://github.com/smilefufu/crabot/actions/runs/47268795534)（对齐 checkout ACL 后通过，未改产品源码字节）。
  - 实际公开 `0.1.0-desktop.32 → 0.9.0-rc.1` 四平台真实升级验收：[全部 4 平台一次通过](https://github.com/smilefufu/crabot/actions/runs/47273702588)。
- 发布链路校验：[桌面包 Stage](https://github.com/smilefufu/crabot/actions/runs/47275983518)、[草稿 17 附件全量校验](https://github.com/smilefufu/crabot/actions/runs/47276671092)与[公开匿名下载校验](https://github.com/smilefufu/crabot/actions/runs/47277242286)均通过；tag 推送自动触发的冗余 `release.yml`（[47277109127](https://github.com/smilefufu/crabot/actions/runs/47277109127)）已立即取消，未覆盖已验收附件；发版编排保留在远端审计分支 `origin/release/verify-v2026.12.4.1`，未合入 `main`。
- 边界与说明：尚无完整产品级沙盒隔离；桌面安装包仍未签名、未公证（`candidate`），自动更新关闭，需手动下载安装升级；CI 验证与用户现场环境（OS 信任弹窗、GNOME/Wayland 手动交互、真实模型长期业务运行）分开记账。

### Slack Socket 生命周期脱敏日志与代理断连/卡死恢复（2026-12-02，PR #276，已合并，未部署）

- 修复 Slack Socket Mode 在代理环境与断连/卡死场景下的状态残留与日志泄露（`crabot-channel-slack/src/slack-client.ts`，merge `0b95c00d`）：新增脱敏 `socketLogger`（`LogLevel.WARN`）、仅记录 origin 的生命周期日志，并在 `close` 事件时重置 `connected`。
- 新增 upgrade-only `Proxy` socket/abort 跟踪、`connectTimeoutMs`/`reconnectTimeoutMs` 握手看门狗，以及 `stop()` clean-first 500ms 兜底终止逻辑。
- 验证：`crabot-channel-slack` `tsc` 构建通过；`tests/client.test.ts`（16/16）、`tests/proxy-socket.test.ts`（4/4）、`tests/sdk-reconnect.test.ts`（4/4）及全部可运行文件 14/14（145/145）通过（仅限 Windows 用例 1 文件/5 用例跳过；未改动的 `tests/proxy-https.test.ts:42` 存在 Node v24.10.0 基线既有 `ERR_STREAM_WRITE_AFTER_END`）。

### 派工复核后台异步化、失败直放行与 Manager 流式/待回复修复（2026-12-02，PR #275，已合并，未部署）

- `delegation_review` 改为后台异步复核与失败直放行（merge `b63c153d`）：`spawn_worker`/`send_to_worker` 立即返回 `review_pending`，后台复核按 `retryPolicy`（`maxRetries: 1`、`disableConnectionRecovery: true`）执行；技术故障直放行后显式唤醒 Manager 并附报错状态，语义拒绝保持不派发并沿用会话级熔断。
- 新增 `cancel_pending_delegation` 核心工具与两阶段 `pending-delegations.json`（`reviewing`/`dispatching`），`recoverInterruptedDelegations()` 通过 `inFlight`/`ownedReviewIds`/`recentSettled` 跳过本进程在途或刚结算任务防误扫；写入独立 `delegation-review-<reviewId>` 后台 trace，Admin Web 保留展示 `failed_open`；同步包含 Manager 流式心跳与待回复（`pending-reply`）边界修复。
- 协议：Agent v3.23.6；spec `2026-12-02-delegation-review-async-fail-open-design.md`（`crabot-docs` `3e8670e`）及 `2026-12-01-manager-pending-reply-edge-gaps-design.md`。
- 验证：合并 `origin/main` 与 `c6a7ad60` 后 `tsc --noEmit` 通过、`delegation-review.test.ts` 15/15 通过；合并前已通过 Web build / `ManagerActivity.test.tsx`（5/5）、`tool-face.test.ts`（90/90）、agent 16 套 Vitest（431/431）及 `registry.test.ts`/`call-non-streaming.test.ts` 定向用例。

### 桌面包 desktop.41-local 构建并部署本机（2026-12-02，main `536d1f5e`，已安装）

- 内容：包含 PR #274（脚本计划 `deliver_condition` 条件投递）与 PR #273（工作看板日常清洁与空闲复盘聚焦）。
- 构建：`0.1.0-desktop.41-local` 未签名单层候选，EXE 564,694,380 字节，SHA-256 `debff8d225ac1356a8aeb928522ef942c8760119cb971b82b6fd8d40bbee4b41`，位于 `.desktop-build/manual-41/installer-dist/distribution/`；stage-core 记录 commit `536d1f5e`、`source_dirty=false`。
- 安装验证：`crabot stop` 后按精确 PID 结束 4 个残留 GUI，`/S` 静默安装成功；`program/core/core-release.json` 为 41；GUI 启动后 admin/agent/memory/slack 四模块 running/healthy、PID 稳定，Admin UI HTTP 200；安装后的 agent dist 含 `work_item_ids`/`buildIdleReviewSummary`，admin dist、web bundle 与 CLI `schedule.js` 含 `deliver_condition`；无新增 `promoted-exit registry update failed`（历史计数保持 284，最后一条仍为 11-29）。

### 脚本计划任务条件投递（2026-12-02，PR #274，已合并，已部署 desktop.41-local）

- `deliver_condition?: 'always' | 'non_empty' | 'on_error'`：`deliver_result=false` 时禁止非 `always`；缺省按 `always` 归一化。`non_empty` 在成功且 stdout 仅空白时跳过投递；`on_error` 仅在 failed/interrupted 投递。跳过时 trace 记 `delivery_skipped`，不生成 `schedule_result_delivery` span、不唤醒 Manager。
- 覆盖 Admin 校验、Agent `handleTriggerSchedule`、Manager `create_schedule`/`update_schedule`、CLI `--deliver-condition`、Web「结果投递」下拉。
- 协议：Admin v0.5.13、Agent v3.23.7；spec `2026-12-02-schedule-script-deliver-condition-design.md`（`crabot-docs` `745c3dc`）。
- 验证：`schedule-script-runner.test.ts`、`rpc-handlers.test.ts`、`crabot-info.test.ts`、CLI `schedule.test.ts`、`ScheduleList.test.tsx` 及 Web build 通过。

### 工作看板日常清洁与空闲复盘聚焦（2026-12-02，PR #273，已合并，已部署 desktop.41-local）

- `workboard_idle_review` transient prompt 注入客观计数与 Top-10 超期（≥1h）只读索引，明确静默收口；`inspect_workboard` 新增 active-only `detail=full|summary`、`sort=oldest_updated`、`work_item_ids`（1..20 UUID，互斥 query/page/page_size/summary）；`acknowledgeWorkItemReads` 只清匹配项的 read fence；active 条目 ≥30 时 `create_work_item` 附 `system_reminder`。
- 协议：Agent v3.23.5；spec `2026-12-02-workboard-daily-hygiene-and-idle-review-design.md`（`crabot-docs` `7a821f9`）。
- 验证：`workboard-tools.test.ts`、`idle-review.test.ts`、`registry.test.ts`、`loop.test.ts`、`loop-trace.test.ts`、`restart-resume.test.ts`、`guidance/catalog.test.ts` 通过；7 案例 `deepseek-flash` A/B 重放通过。

### 桌面包 desktop.40-local 构建并部署本机（2026-12-02，main `8d50a9af`，已安装）

- 内容：包含 PR #272（每日反思有界确定性取证与 72h 周期切片 CAS）、`11ec8717`（反思 WORKER_ACTION_TOOLS 补 `respond_to_worker_ui`/`resolve_worker_turn`）、`71aebf51`（`inspect_project_docs` 请求与历史 O(N²) 扫描消除）、`b9e5b611`（trace/receipt/registry 事件循环卡顿与 Windows 孤儿 tail.exe）、`8d50a9af`（重试阶段 LLM 配置热更丢失）。
- 构建：`0.1.0-desktop.40-local` 未签名单层候选，EXE 564,685,747 字节，SHA-256 `b3c1358ed2b0a13541d4c7117816fe43be60d1a626eef40b9cbd0918d812c96c`，位于 `.desktop-build/manual-40/installer-dist/distribution/`；stage-core 记录 commit `8d50a9af`、`source_dirty=false`。
- 安装验证：`crabot stop` 后按精确 PID 结束 4 个残留 GUI，`/S` 静默安装成功；`program/core/core-release.json` 为 40；GUI 启动后 admin/agent/memory/slack 四模块 running/healthy、PID 稳定，Admin UI HTTP 200；安装后的 agent dist 含 `compactOversizedManifest`/`expected_watermark`/`spanIndices`/`interruptibleSleep`/`hasWorkspaceHistory`，admin dist 含 `expected_watermark`；无新增 `promoted-exit registry update failed`（历史计数保持 284，最后一条仍为 11-29）。

### 每日反思有界确定性取证与周期切片封顶（2026-12-01，PR #272，已合并，已部署 desktop.40-local）

- 现象与根因：`192.168.28.250` 实例长期积压形成 `11/02–11/29` 共 27 天、11,083 条记录的超大冻结反思目录；`list_reflection_records` 受 100 条 / 80 KiB 单页上限限制需 110+ 轮翻完，叠加 `validateFinish`「目录未翻完即拒绝 `completed`/`partial` 退出」守卫与 200 turns 上限导致反复 `completion_not_submitted`、水位无法推进；单条详情同样缺少 128 KiB 封顶保护。
- 改动：
  - 目录源头过滤与 300 条分桶封顶（`episode-projection.ts`、`daily-reflection-types.ts`、`daily-reflection-evidence.ts`）：`manager_episode` 仅保留报错/缺口/running/failed、含直接人类输入（含 `requires_reply` 与群 `@`/引用回退识别）、或有对外回复/Worker 操作工具调用者，其余纯静默正常后台唤醒在 `readSource()` 前即过滤并计入 `filtered_record_count`；活跃 `worker` 与未关联 `human_input` 全部保留；目录上限 **300 条**，超限按 `error(100) / human(100) / other(100)` 桶保底、桶内最新优先及 `error → human → other` 顺延回填，裁掉数记入 `truncated_record_count`。
  - 单条 128 KiB 头尾截断与存量超大目录瘦身（`daily-reflection.ts`）：`read()` 先对原文校验冻结 `digest`（不削弱 `frozen_evidence_changed` 与 `cleanupConfirmed()`），再通过 `boundReflectionDetailContent` 沿 UTF-8 字符边界截取头尾 + 省略提示封顶 128 KiB 并附 `truncated: true`；加载 `records.length > 300` 的未完成旧 manifest 时执行 `compactOversizedManifest` 保留已读/在读 `read_records` 后按同规则裁剪至 `<= 300` 条并从头重置目录游标。
  - Admin 周期切片与 `expected_watermark` CAS（`crabot-admin/src/index.ts`、`crabot-admin/src/types.ts`、`unified-agent.ts`）：`buildDailyReflectionWindow` 封顶单次跨度 72h、最大回溯 7d，超长积压截断时附 `expected_watermark`；`handleCompleteDailyReflection` 与 Agent `admit()`/`trigger_schedule` 校验 `expected_watermark < window_start` 并按 `expected_watermark ?? window_start` 执行 CAS 推进与幂等/冲突拒绝。
- 协议与文档：`protocol-agent-v3.md` v3.23.4、`protocol-admin.md` v0.5.12、spec `2026-12-01-daily-reflection-bounded-deterministic-design.md`（`crabot-docs` `d4a8924`）。
- 验证：`crabot-agent` `tsc --noEmit` 0 错，`daily-reflection.test.ts` 75/75、`daily-reflection-evidence.test.ts` 39/39、`daily-reflection-pagination.test.ts` 15/15 全通过；`crabot-admin` `tsc --noEmit` 0 错，`daily-reflection-completion.test.ts` 11/11、`task-schedule.test.ts` 45/45 全通过。已合并 #272 并部署 desktop.40-local。

### 桌面包 desktop.39-local 构建并部署本机（2026-12-01，main `02aa87e8`，已安装）

- 内容：包含 #271（Manager 连续时间流、未回复标记、静默唤醒折叠）、#270（派工复核范围澄清与分层熔断）及 2026-11-30「待回复义务补齐群聊直接交互与 silent end_turn」修复。
- 构建：`0.1.0-desktop.39-local` 未签名单层候选，EXE 564,667,866 字节，SHA-256 `634b19385cae0d9bb434edd98f69e459ffa5746c873c4fd19e539af024e7ced0`，位于 `.desktop-build/manual-39/installer-dist/distribution/`；stage-core 记录 commit `02aa87e8`、`source_dirty=false`。
- 安装验证：`crabot stop` 后按精确 PID 结束 4 个残留 GUI，`/S` 静默安装成功；`program/core/core-release.json` 为 39；GUI 启动后 admin/agent/memory/slack 四模块 running/healthy、PID 稳定，Admin UI HTTP 200；安装后的 agent dist 含 `closed_reason`/`target_stalled`/`replies`，web bundle 含「显示静默后台唤醒」等新文案；无新增 `promoted-exit registry update failed`（现存记录均为 11-29 历史）。
- 观察（非本次改动）：`rea` MCP 因随包 Node 22.22.3 低于其要求的 22.23.4 连接失败。

### Manager 对话与操作连续时间流、精确未回复标记与静默唤醒折叠（2026-12-01，PR #271，已合并，已部署 desktop.39-local）

- 现象与目标：原「对话与操作」页面把技术分段的 `episode` 当主视觉容器并以 `groupEpisodes`/`WorkerProgress` 按 `spawn` 因果树多层折叠，长任务跨多个 `episode` 时割裂难读，无法区分需回复消息是否已确认送达回复，且大量静默后台巡检挤占首屏。
- 改动：
  - 服务端投影与追踪：`trace-types.ts`、`trace-store.ts`、`loop.ts` 为 `ManagerEpisodeHumanInput` 新增可选 `requires_reply`（复用 `isDirectHumanMessage` 对私聊和群 `@`/引用置 `true`，旁观群消息置 `false`）；`episode-projection.ts` 新增按 `sent_at` 升序收集已核实回复的 `replies[]`（兼容保留 `reply_excerpt`/`latest_reply_excerpt`/`latest_reply_at` 并在 `withCausalParent` 同步透传）。
  - 前端连续时间流：`agent-observability.ts`、`ManagerDetail.tsx`、`ManagerDetail.css` 移除 `groupEpisodes`/`WorkerProgress`/`EpisodeActivity` 因果套娃，用 `buildContinuousTimeline` 将人类消息、在途排队/处理中消息、已确认/历史回复、主控操作、运行中进度和失败展开为最新在上的连续事件流（`episode` 降级为 `ep · <shortId>` + 「查看技术详情」）；新增 `computeUnrepliedHumanIds` 在 `requires_reply` 已结束且本回合及下条需回复消息前无已核实回复时标出「未回复」（运行中、旁观、旧 `attention_flush` 及第 2 页顶部无更晚同页边界时保守不标）；连续静默 `completed` 后台唤醒（`schedule`/`system`/`worker_event` 且无人类输入/回复/操作）默认合并为可局部展开的摘要行，流标题栏提供「显示静默后台唤醒（N）」开关，非静默 `worker_event` 绝不折叠。
- 协议与文档：`protocol-agent-v3.md` v3.23.3、`protocol-admin.md` v0.5.11、spec `2026-12-01-manager-continuous-timeline-ui-design.md`（`crabot-docs` `9e38cfb`）。
- 验证：Agent `tsc --noEmit` 0 错，`episode-projection.test.ts` 15/15、`manager-trace.test.ts` 14/14、`loop.test.ts` 160/160、`manager-integration.test.ts` 7/7 全部通过，`loop-trace.test.ts` 22/24 通过（含新增 `requires_reply` 持久化回归，其余 2 项为 `origin/main` 既有 `first.next_cursor` 旧失败）；Admin Web `ManagerActivity.test.tsx` 4/4、`ManagersView.test.tsx` 27/27 全通过，Web `pnpm build` 通过。已合并 #271 并部署 desktop.39-local。

### 派工语义复核范围澄清与分层熔断门（2026-12-01，PR #270，已合并，已部署 desktop.39-local）

- 现象与根因：192.168.28.250 3 天生产数据（338 episodes / 644 次复核）中 11/17 次 `gate_closed:budget` 属无辜连坐（其中 4 次 5/5 全 `allow`）；94.4% 派工为纯串行单调用，`2026-11-10` 复核提示词易把“未同批列出其它独立任务”误判为遗漏并触发乒乓拒绝，300K 上下文下 `originalSource` 前置还导致前缀缓存击穿与高延迟。
- 改动：按已确认 Spec（1–10）实施——`delegation-review-prompt.ts` 明确兼容纯串行单调用、先停后派交接与先查后改，保留任务内缺漏/主动缩窄/多任务漏项/事实基线错/重叠写入冲突拦截（JSON schema 不变）；`delegation-review.ts` 移除 5 次总配额，改为 `repeat_batch(2)` / `target_stalled(3)` / `episode_reject_limit(8)` / `interface_unavailable(3)` 分层熔断与独立技术失败计数，修复 `technical_error` 污染 `batchRejects` 与输入失效后泄漏过期 `verdict`，重排 `buildSnapshot` 键序保 300K 前缀缓存，回执新增 `closed_reason` 并禁用“额度/配额”措辞；`loop.ts` 跨主 attempt 与 post-send continuation 共享同一复核门；保留 `2026-11-10` 冻结基线并新增 `2026-12-01` prompt 基线。
- 协议与文档：`protocol-agent-v3.md` v3.23.2（`crabot-docs` `ff3b6ad`）、spec `2026-12-01-delegation-review-scope-and-gate-design.md`（`crabot-docs` `213c301`）。
- 验证：本地 5 套件 254 项全过（`delegation-review` 20、`loop` 160、`evaluated-workflows` 3、`manager-integration` 7、`rpc-handlers` 64），`p5-integration.test.ts` 21/22（1 项为 `main` `9a04e91a` 既有失败），`2026-11-10/verify.mjs` 通过（mean `85.41`），Agent `tsc --noEmit` 0 错；真实生产 `deepseek-flash` 6 案例 A/B 定向重放验证单发/乒乓/第 6 项解除误杀且保留缩窄、0-1/3-1 混用、基线错误、BUG-0505 双实现拦截。已合并 #270 并部署 desktop.39-local。

### Manager 待回复义务补齐群聊直接交互与 silent end_turn（2026-11-30，main `0960d852`，已部署 desktop.39-local）

- 现象：本机实例连续两个 episode 收到人类消息后只产出 reasoning 并 `end_turn`，没有任何外发；私聊和群聊 @ 均可能复现。
- 根因：Manager 的待回复义务只识别 `human_messages`；P7 后群聊 @/引用全部走 `attention_flush`，不建义务。silent `end_turn` 又被 `suppressForcedSummary: () => true` 当作正常完成，文字交付复核只覆盖非空 assistant text。
- 修复：按消息语义识别直接人类输入（`human_messages`；群聊 `attention_flush` 中 @ Manager 或引用/回复 Manager 消息）。本 episode 含直接输入且义务未清除时，恢复 Engine forced-summary 追问（最多 3 次）；语音会话和缺少 `send_message` 的工具面保持静默完成。纯后台补齐、Worker 事件、Schedule、自省仍可静默收口。
- 验证：loop 159 项、registry 97 项（其中 2 项为 main 同机基线失败）、bootstrap 55 项、manager-integration/restart-resume/unified-agent 定向套件通过；Agent `tsc --noEmit` 通过。新增私聊 reasoning-only、群聊 @/引用、后台补齐、运行中注入、成功发送清除义务、语音/无工具边界测试；bootstrap 生产装配用例补当前会话确认并同步请求计数。
- 协议：protocol-agent-v3 3.23.1；2026-09-08 spec 增加 2026-11-30 修订（文档仓 `875774d`）。已随 desktop.39-local 部署。

### 非交互子进程静默执行（2026-11-29，main `fef756a6`，已部署 desktop.38-local）

- 现象：本机实例运行期间黑窗口连续闪烁，影响正常使用。
- 根因：crabot 以 `CREATE_NO_WINDOW` 方式运行（桌面/模块链路均隐藏），其派生的控制台程序若未带 `windowsHide`，Windows 会为每个子进程新建可见控制台。缺失点包括 agent 的 workspace-git 检查、bg-shell 判活 `ps`、git MCP、LSP、命令 hooks、CLI 安装/校验，admin 的运行时管理/升级/模块安装/tmp-page，core 的启动 helper 与 agent-venv，memory 启动，以及 scripts 的网络探测/原生 ACL 检查/migration 等 33 处。
- 修复：所有非交互 spawn/exec 统一补 `windowsHide: true`；GUI 启动、非 Windows 分支与测试 fixture 不动。实测 `windowsHide: true` + `stdio: 'inherit'` 仍输出到终端，CLI 安装/升级进度不受影响。
- 验证：crabot-agent/admin/core/mcp-tools `tsc --noEmit` 通过；8 个 scripts 文件 `node --check`、`scoped_upgrade.py` `py_compile` 通过；定向测试失败项与 origin/main 同机基线一致（Windows 路径/环境噪声）。
- 部署：按小改动流程直推 main（`fef756a6`）；从该提交构建 `0.1.0-desktop.38-local` 未签名单层候选（EXE 564,658,278 字节，SHA-256 `e085c884c313aff41328cb4d6586a1339d23026c60f9496f0e4c8e4e763f0312`，位于 `.desktop-build/manual-38/installer-dist/distribution/`）。`crabot stop` 后按精确 PID 结束残留 GUI，`/S` 静默安装成功；安装后 core-release 为 38、含 `windowsHide` 修复，四模块 running，agent health 351ms，新实例无 `promoted-exit` 失败、tmp 不增长。

### BG Registry 读放大与死 shell 收口（2026-11-29，PR #269，已部署 desktop.37-local）

- 现象：本机 desktop.36 实例卡死，运行记录页面请求 20s~117s 不返回、agent 约 1.5 核空转；当场 71 个 `running` shell 的 PID 全部已死、registry 4.15MB 无缓存、当日 281 次 `promoted-exit registry update failed` / 1678 次 rename EPERM。隔离复现 300/300：进程内读句柄未关时 Windows rename 覆盖必 EPERM。
- 修复：registry 按文件版本缓存解析结果，读正文/解析与写文件统一走既有 mutex；原子写最终失败清理 tmp；退出结算与 register 带 30s 退避重试，register 失败不再让 `registeredPromise` 永挂；新增 300s `ShellLivenessSweep` 收口运行期死 shell；判活无法核实启动时间（Windows Cygwin ps / 无 procps）时按存活处理（review 修正）。Worker 台账 7.6MB 重解析维持 2026-09-26 spec 的既有边界，不在本次范围。
- 验证：新增 16 项回归先红后绿；bg-entities + agent-handler + subagent/child 共 180 项中 7 项失败，与 origin/main 同机基线失败集合完全一致（Windows Git Bash inline 捕获/mkfifo、EBUSY 噪声）；Agent `tsc --noEmit` 通过。
- 部署：从 main `29946741` 构建 `0.1.0-desktop.37-local` 未签名单层候选（EXE 564,658,099 字节，SHA-256 `0e61898e4bc592725f0317603abf482d756d0ec201bd84b3570f9ad712e042a3`，位于 `.desktop-build/manual-37/installer-dist/distribution/`）；`crabot stop` 后进程全部退出，`/S` 静默安装成功，安装后 core-release 为 37、source_dirty=false，四模块 running。启动索引 320s；新实例无 `promoted-exit` 失败、tmp 不增长；索引完成后实测 `list_managers_admin` 3.6s、`list_workers_admin` 5.4s。构建沿用 manual-36 的 ICO shim（`ELECTRON_BUILDER_ICONS_TOOLSET_DIR`），stage/package/installer 一次通过。

### 内置反思权限主体修复（2026-11-28，PR #268）

- 现象：部署实例自 2026-11-04 起每日反思的 Memory 调用与摘要投递均被 `CAPABILITY_UNKNOWN: 缺少可信主体授权` 拒绝；现有 3 条长期记忆全部在 trash。
- 根因：#204 (`7ebf64ed`) 给 Manager memory/messaging 工具加了 `entryAuthorization`；#205 (`c5592354`) 的 `builtin_reflection` 只覆盖 memory 数据侧；builtin schedule 唤醒时 `onScheduleWake` 返回 null，工具面在 RPC 之前拒绝。协议 §4.4.4 要求 daily 直接使用 Memory catalog。
- 修复：新增内置工作流最小主体——daily 开 `memory+messaging`，graph 仅开 `memory`；其余 tool_access/CLI/storage 全关；普通 Manager 与未知主体仍 fail-closed；worker 权限仍按 `narrowWorkerPermissions` 收窄。无协议变更。
- 验证：新增 bootstrap 真实 stack 回归（daily `list_entries` + 摘要投递、graph `list_entries`），修复前失败、修复后通过；bootstrap 55 + tool-face 89 + daily-pagination 15 = 159 项通过，Agent `tsc --noEmit` 通过。
- 本机已从 `36718ee2` 构建并静默安装 `0.1.0-desktop.36-local` 未签名单层候选（EXE 564,651,676 字节，SHA-256 `c78a09c148bd17e1b28d9a1f40c94dd80b3b656112142ce1017ff3a0566a4329`，位于 `.desktop-build/manual-36/installer-dist-4/distribution/`）；安装后 `core-release.json` 为 36、`crabot-agent/dist/manager/bootstrap.js` 含本次修复，实例启动后 admin/agent/memory/slack 四模块 running，1 分钟后 PID 未变。停实例时 `crabot stop` 只停了 core，4 个 `D:\Crabot\program\gui\Crabot.exe` 仍在；确认路径后按精确 PID 结束后静默安装成功。
- 构建说明：最终 NSIS 的 electron-builder `icon-tool.js` 在本机再次因堆内存不足崩溃；沿用 manual-35 的本地 ICO shim（`.desktop-build/manual-36/icons-toolset`）完成打包，未改仓库或全局缓存。

### Agent 启动历史 trace 索引阻塞健康检查（2026-11-27，已合并并部署本机 desktop.35）

- 现象：本机 release 实例（desktop.33-local）crabot-agent 每 ~3 分钟被 MM 健康检查连续 3 次 5 秒超时杀掉重启，GUI 聊天/任务不可用；日志为 `history index built ... ms=138k~182k`。根因：v4 append-only 后 `foldHistoricalTraceLogs` 对整个 `traces-v4` 逐文件同步 `readFileSync`+fold、不让出事件循环；全量 2.4GB 历史数据下连续阻塞约 40 秒（抽样 167 文件/20.8MB=1.02s 外推）。
- 修复：新增 `TraceLog.foldFileChunked`（按 50ms 预算分片让出事件循环），历史索引改用该入口并保留文件间让出；`foldFile` 与原调用方语义不变。新增“两次 fold 之间必须发生事件循环让出”回归测试与分片/同步结果等价测试。
- 验证：trace-store / trace-log / append-outcome 70 项通过，Agent 类型检查通过；临时副本全量 2.4GB 数据离线构建 `maxGap=317ms`（修复前 5.6s），索引总耗时 114s 不变。
- 本地现场：11:06 起进入重启循环；先用桌面停止路径停实例，将 2.4GB 历史 trace 暂存至 `data/agent/traces-hold-20261127/`（现场只留 11-27 当天），重启后索引 1.1s、agent 稳定。随后从 main `fb805080` 构建并静默安装 `0.1.0-desktop.35-local` 未签名单层候选（EXE 564,652,271 字节，SHA-256 `bd3b3e15c12c0f5f06efb1f0625d8317ba8221e66ac4371925b36112a7d23f3f`，位于 `.desktop-build/manual-35/installer/distribution/`）；确认安装后的 core 含 `foldFileChunked` 后将历史 trace 全部移回。全量 2.4GB 启动索引 `files=15 lines=7304 traces=1086 episodes=8577 ms=209994`，agent 全程 healthy、无重启，已超过旧循环的 3 分钟必杀周期。
- 构建说明：源码为 main `fb805080`（含本修复 `b4fe8578` 与 #267）；stage-core 一次通过。`package-application` 的 electron-builder `icon-tool` 子进程在本机因提交内存紧张（系统 commit 仅余 ~9GB）两次失败，最终仅以进程级 `ELECTRON_BUILDER_ICONS_TOOLSET_DIR` 指向预生成合法 ICO 的包装工具完成构建，未改仓库或全局缓存；正式发版仍应让原 icon-tool 正常执行。
- Follow-up：构造函数 `recoverTraceLog` 仍同步扫描全部 v4 文件（实测 8.4s，发生在注册前，不影响健康检查）；`mergeHistoricalIndex` 单次 606ms；MM 重启限流窗口与 ~3 分钟重启周期叠加导致无限循环，属重启策略问题另议。

### inspect_project_docs 增加 summarize（2026-11-27，已合并 #267）

- Manager 可按需读取项目规则入口：小于 4000 字符返回原文，达到阈值用 cost_effective 槽生成带原文行号引用的结构化摘要；摘要最多 2000 字符/80 行、quotes 最多 8，行号校验失败标 `uncertain`，模型不可用/超时/解析失败回退原文。内存 LRU 按 digest+focus 缓存。
- 协议先行：protocol-agent-v3 3.23.0；spec `2026-11-27-inspect-project-docs-summarize-design.md`。
- 验证：project-doc-tools 26 项（含 6 项 summarize）、project-doc-summarizer 3 项通过；Agent `tsc --noEmit` 通过。
- 边界：只提供工具，未自动在项目任务前强制读文档；Manager onboarding、Worker `PROCESS_CONFLICT` 回执与部署门禁仍属另一条设计线。
- 已合并 #267，自动 review 通过。非阻塞 follow-up：request-scoped 回合的摘要调用尚无 trace（observe 为 no-op）；max_tokens 等非 end_turn 失败的 span 不含 usage（usage 赋值在 stopReason 检查后）。均不影响本次行为。

### builtin worker 降槽 cost_effective + 恢复 plan-and-execute 委派约束（2026-11-25，已合并 #266）

- 24h 用量统计显示 powerful 槽承载 98.6% token（worker 执行量占 77%），v2 §11.8.2 委派约束在 2026-11-10 prompt 基线中丢失、code_planner→code_writer 链路零调用。按已确认 [spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-25-worker-cost-effective-slot-design.md) 实施：worker 四处解析点（初始化/配置热更/builtin 起化身/updateLlmClients）与 builtin 就绪判据改读 cost_effective，不做槽位间回退；digest 回退维持现状；委派硬约束只注入 builtin worker prompt（共享 WORKER_WORKFLOW_GUIDANCE 不动，CLI worker 零涉及）；不加强制门。
- 协议先行：base-protocol §5.16 + protocol-agent-v3 §11（3.22.2）已推送文档仓。
- 新增 worker-slot-resolution 5 项测试与 prompt 契约断言通过；回归对比组与 main 逐项一致。builtin-production-runtime 在 main 的 36 个既有失败系 #247 三项 required skill 与本文件 fixture 脱节，已随 `40f98b3f` 补齐 fixture（36→9~10，余下为本机 Windows/Git Bash 路径表示与 builtin adapter meta rename 偶发 EPERM，属环境问题）。
- 部署状态：本机运行实例 core 为 `0.1.0-desktop.33-local`（源 `e220ee45`，本改动前一提交），尚未部署。生效后观察项：trace 中 worker 模型切到 cost_effective 槽、delegate_task 出现 planner→writer 串联、直改用户项目代码比例下降。

### bg-entities task 终态清理接线（2026-11-23）

- 补上既有设计漏接线：worker task 进入 `closed` 时调用 `removeTerminalShellsByTask`，清该 task 名下终态 shell；7d GC 仍作兜底。
- 定向验证：`workerBecameClosed` + `cleanupTerminalBackgroundForTask` 相关测试通过。未部署到本机 release 实例（实例此前已手工压库恢复）。

### Harness 安全执行与资源治理（独立分支验证中）

- [第一轮验证](crabot-docs/superpowers/research/2026-11-22-sandbox-qualification-phase1-results.md)后已确认[产品设计](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-24-harness-sandbox-product-design.md)。Linux system 模式采用 OpenSandbox、专用引擎和 cgroup v2，macOS 采用受管 Linux VM。保留 CPU、内存和进程数限制，暂缓持久磁盘配额及存储迁移。
- 11 月 29 日定位到 8 次整包扫描占冷启动耗时的 99.4%。11 月 30 日在独立分支修复新实例误走升级流程和重复核验，ARM64 实测冷启动 22.113 秒，未延长超时。详见[实测记录 §75–79](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/research/2026-11-25-harness-sandbox-integration-progress.md)。完整链路验收通过后再提产品 PR。

### 源码升级原生依赖修复（2026-11-22，PR #264 已合并）

- 按已确认 [spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-22-source-upgrade-native-bootstrap-design.md) 修复缺 addon 时升级入口无法加载、目标准备未编译 native、切换清单遗漏三处缺口；升级 helper 隔离构建，普通运行命令只消费已验证产物。
- Mac ARM 已通过真实编译和加载、并发及失败清理、目标切换和 native 回退定向验证。升级器全量 124 项通过、1 项 CI-only 跳过。system 源码整机协调仍另案。
- 12 月 14 日本机源码实例更新至 `56855e1c6`，沿用 Node 22.22.3，无数据迁移。8 个模块和 3 个端点均健康，2,205 个构建文件与清单一致。停机时 Admin 任务表没有执行中记录，另有一个后台 Worker 中断后自动续跑。后续升级前需同时核对 Worker 台账。

### 派工复核熔断修复（2026-11-20，PR #263，未部署）

- 同一批次内容指纹被拒两次后仅关闭该方案，改写方案重新复核；单 episode 最多五次真复核，关闸回执明确要求停止重试并向用户报告分歧。
- 用户明确取消降温：撤回 `temperature` 参数通道、复核传参与专用测试，沿用 Provider 默认采样，不新增能力探测或降级重试。设计点 A/B 保留，修订后的 [spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-18-delegation-review-circuit-breaker-design.md) 已同步。
- 撤参回归先红后绿，派工复核与 adapter／思考配置／原生重试共 6 文件 168 项通过，Agent 类型检查通过；正式协议已同步原 spec 确认的熔断规则。未调用真实 Provider、部署或发包。
- 合入最新 main 并保留双方进度记录；Agent 全量与 main 同环境对照均为 98 个失败文件、516 个失败断言，失败集合及首条错误一致，无新增失败；主要受 native／跨包构建依赖缺失及已有断言问题影响，不标全量全绿。合并后类型检查通过。

### v2026.11.18.1 / desktop.32（2026-11-18，已公开发包）

- [发布页](https://github.com/smilefufu/crabot/releases/tag/v2026.11.18.1)，源码固定 `6c4a21d648d697feacf17bc36f01c48f71b74f18`。Mac ARM64、Mac Intel、Windows x64、Ubuntu x64 的桌面包与 CLI 归档齐备，共 8 个包、8 个 SHA-256 旁附文件及 1 份桌面来源回执，已成为 latest。
- 四平台最终桌面包启动、Windows EXE / Ubuntu DEB 原生安装流程、CLI 真实安装/重装/升级、旧公开 CLI 恢复和坏 checksum 拒绝均通过；[桌面来源回执](https://github.com/smilefufu/crabot/releases/download/v2026.11.18.1/desktop.32-verification.json)及完整平台 CI 链接见发布说明。
- 实际公开 `.26 → .32` 升级保留原数据、凭据、安装位置并可重新打开：[Linux / Intel 成功 job](https://github.com/smilefufu/crabot/actions/runs/44322859651)，[Windows / ARM 重试成功](https://github.com/smilefufu/crabot/actions/runs/44326590492)。Windows 覆盖完成按钮、真实开始菜单重开及两轮停止/启动。
- [草稿校验](https://github.com/smilefufu/crabot/actions/runs/44328262902)与[公开匿名校验](https://github.com/smilefufu/crabot/actions/runs/44329018418)均通过：17 个附件完整下载、HTTP 200、上传 digest/旁附 SHA-256/来源回执一致；tag 和 latest 指向固定源码。标签触发的冗余旧 CLI 构建已取消，未覆盖已验收附件。
- 首轮 ARM 未取得 GitHub 执行机；CLI 在 macOS 15 单独重试通过，ARM 桌面包在 macOS 15 验收、实际升级在 macOS 26 ARM 验收。Windows 首轮验收脚本在服务就绪前读取运行文件；只调整轮询检查顺序后，以相同安装包重跑通过，保留全部原有断言与首轮失败记录，未改变产品源码或安装包字节。
- 未显式配置的历史保留期由 30 天改为 7 天，已有显式配置保留。桌面包仍无发布者签名、macOS 未公证，自动更新关闭；用户报障 Windows 电脑、完整设置页点按及真实模型业务仍待现场复测，发布不等于用户实例部署。

### Read 的 Provider 配置文件漏拦截（2026-11-18，已随 desktop.32 发包）

- 修正既有凭据软拦截规则只匹配 `model_providers/`、漏掉实际 `data/admin/model_providers.json` 的问题；保留原渠道配置和旧目录拦截，不修改 Bash、主体授权或文件权限契约。
- 假凭据经正式文件授权与工具结果管线先复现泄露，修复后拒绝且结果不含假密钥；POSIX/Windows 分隔符、相对路径和普通相似文件边界覆盖。Read 34 项、工具结果管线 16 项及 Agent 类型检查通过，完整 diff 已自审；未读取真实凭据、未调用模型；最终包安装、升级和公开下载验收见本次发布记录。

### 权限查询解耦 session 验证 + 拆除 builtin 权限通知（2026-11-18，已收录本次发版）

- 背景：11-17~18 zhi.gao 实例（192.168.0.59 system mode）事故——wechat channel 状态异常 → admin `resolve_principal_permissions` 因 session 存活验证失败（`Channel module not found`）→ agent 侧权限解析吞错返回 null → PR #241 的 permission-notification 每 5 分钟向所有非终态 worker 重发且无收敛路径 → 4 个 worker 各空转 218~225 轮、manager 向群轰炸 ~92 轮报告，直至 agent 重启。服务器版本（11-16 12:22 +0900）也缺 #257 僵尸 trace 修复。
- 根因两处：① 权限查询前置验证 channel session 存活（PR #162 引入）——权限配置全在 admin 本地，验证对解析结果零贡献，channel 故障传染整个权限系统；② builtin worker 权限通知（PR #241 引入）——builtin 每轮 engine turn 本就经 prepareTools 实时重解析权限，通知在机制上无必要，其收敛依赖 observation 回写，权限解析失败时无限重发。
- 修复 A：带 `channel_id` 的 `resolve_principal_permissions` 直接本地解析，跳过 `resolvePermissionTarget` 存活验证；无 channel_id 的 legacy 请求保留遍历找归属；配置写路径（`handle*GroupSessionConfig`）验证不变。
- 修复 B：`applyPermissionUpdatesOnce` 对 builtin worker 直接跳过（不比较 revision、不发通知、不读 observation、不再触发权限 RPC）；非 builtin（CLI/tmux）保留 revision 比较 + stopForPermissionUpdate + 通知；`sweepLiveness` 删除周期 `applyPermissionUpdates()` 调用（配置事件链已覆盖）；builtin adapter `SYSTEM_NOTIFICATION_ENVELOPES` 移除 `'<permission-notification>'`。builtin 权限变更时效不变：下一次 LLM 请求即用新权限（engine 每轮 prepareTools 实时解析，无缓存）。
- 设计记录：[spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-18-permission-query-decouple-and-notification-removal-design.md)（docs `f88c180`）。
- 验证：admin 定向全绿（group-uniform 5/5 含新增事故回归、chat-master 5/5、admin-web-api 76/76、group-session-permissions+request-permission-sources 26/26 按新语义改写）；agent 定向全绿（harness-continuation、policy-observation、bootstrap 53/53）；admin/agent tsc --noEmit 通过。全量对照：worktree 与 main 基线同环境同文件集合 AB 比对，剩余失败全部是基线既有环境噪音（v1-cleanup、legacy-directory-migration、channel-package、llm-adapter flaky 等，逐项定性确认与权限路径无关）。
- Follow-up：① "Tool not found" 权限拒绝的错误归类（Fix A 后触发场景基本消失）；② 非 builtin worker 权限停止失去 sweep 兜底：配置事件丢失（admin 重启窗口）或权限刷新 catch 分支"先 stop 后 pending"（stop 本身已实证为同步完成——claude-code kill 等进程树退出并 transitionExited，verify 读 state 立得 succeeded；该窗口是错误路径上的停住恢复延迟）时，停住的 CLI/tmux worker 要等下次配置变更或 agent 重启才恢复；③ channel 掉线根因、zhi.gao 实例部署升级（含 #257）；④ review 处置见 PR #262 线程：阻塞项为协议未同步，已修订 protocol-admin v0.5.9（docs `42b6b34`）。

### 桌面设置诊断与截图结果修复（2026-11-18，已发包，现场待复测）

- 按已确认的 [Spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-18-desktop-diagnostics-truthfulness-design.md)：检查失败返回稳定原因码；原生探针预算允许 Windows 4 秒 UIA 检查完成，Owner 异步快照使 health 不等待；截图只按实际捕获证据结算，就绪要求本次设置开始后的完整原生报告。面板补 Windows 后台检查说明、旧结果时间与非设置轮询 10 秒收口。
- 定向验证 99 项通过，Shared/Client/MCP/Agent/Admin/Web 类型检查通过。Owner 另有 1 项现有 capability fixture 缺少 `browser-interaction-test-check`，在未修改的既有 worktree 复现，不并入本次修复。
- 本次构建在 macOS ARM 与 Windows ARM 虚拟机（x64 Node/Driver、登录用户 Limited 会话）的隔离宿主上均设置 ready、真实截图 verified、独立测试窗口控件写入回读通过，health 读取分别最多 0/2 毫秒。报障的另一台 Windows 电脑、完整安装包设置页点按和真实模型业务仍待现场复测；最终包启动、安装/覆盖升级与下载校验见本次发布记录。

### 图片临时路径、LLM 误报与 Windows 管理浏览器（2026-11-17，已发包，浏览器现场待复测）

- 按用户收窄后的 [Spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-17-cross-platform-path-and-failure-boundaries-design.md)，仅修三项：非视觉工具图片改用系统临时目录及唯一 MIME 文件名，写入失败回工具结果；LLM 专用兜底要求明确请求来源，普通文件/工具/runtime 错误与取消不误报；Windows 管理 Chrome/CDP 补标准目录发现与 profile 路径，失败准确说明，不新增全局杀用户 Chrome。B（shell entity 身份）、C（原生 CLI）和其他审计项不改。
- 同步最新 main 后，338 项定向用例与 Agent/Admin 类型检查通过。扩大检查的 22 项失败均在原基线 `755c82e1` 复现（入站夹具 17、重试预算夹具 1、压缩夹具 3、Slack HTTPS 超时 1），不标全仓全绿、不并入本次修复。
- Windows 浏览器使用平台模拟验证，尚未真机运行；本次已发安装包，真实模型调用、业务数据重放与用户实例部署仍未覆盖。临时文件沿用 OS 管理，不新增 24 小时 TTL 或清理任务。

### 微信群聊响应开关保存与表单修复（2026-11-17，源码修复，未部署）

- 运行中保存 `group.only_respond_to_mentions` 后写回现有 `channel-configs/<id>.json`，开启和关闭均在模块重启后保持；串行处理并发保存，保留已有凭据与其他配置，写盘失败明确报错且允许重试。
- 布尔枚举及兼容表单中的嵌套布尔值统一显示开关；未配置按既有默认值展示。微信拒绝非法布尔值，且在修改其他字段前校验。
- 回归覆盖运行时保存→真实配置文件→启动环境→新建模块、true/false 与字符串输入、并发、写盘失败重试、凭据保留，以及运行中／停止／兼容表单；不改群聊门控语义。
- 验证：Admin 定向 19 项、协作入口前端 55 项、微信门控 17 项通过；Admin／前端／微信模块类型检查、Web 生产构建通过。额外重启委托套件因隔离 worktree 缺少 Core 构建产物未加载，不作为通过项；未部署或发布插件包。

### 主控读产物图片与白名单文本：inspect_project_docs 扩展（2026-11-17，已合并）

- 背景：主控能看聊天入站图（image-vision 注入链）但看不到 worker 产出图（截图/生成图），只能靠文字转述。用户否决开放 raw Read/Bash/Write（主控是注入入口且自带外发通道，"读→发"一跳；执行基础设施全是 worker 语义），确认在既有 `inspect_project_docs` 授权边界内扩展：授权根 = worker 工作区注册表 + 主体 file_io，工作区外（~/.ssh、model_providers.json、channel-configs）结构上不可达。
- 用户逐项确认设计点：read_image 独立操作 / read+search 文本白名单（txt/json/yaml/yml/toml/log/csv）/ list 覆盖文本与图片（png/jpg/jpeg/webp）/ 按 supportsVision 显式 true 门控（schema 枚举与描述同步降级，门控在授权之后）/ 投影注入落盘剥离。协议先行更新 protocol-agent-v3.md（docs `7887bc6`）。PR [#259](https://github.com/smilefufu/crabot/pull/259)（squash `4ca1e42b`）：read_image 复用 #258 `verifyImageDecodable` + `compressImage`/`MAX_IMAGE_SIZE` 管线；`stripToolResultImages` 剥离工具结果图像。
- review 真实风险（阻塞）确认成立并修复（`ee1c4ea8`）：剥离最初只覆盖 episode 收尾，回合中 `checkpoint()`（每次 LLM 调用前必触发 → running.json）与压缩落盘 `onBatchApplied`（state.json）仍写 base64。两条路径套用同一 strip；回归场景六（manager-integration）捕获每次 saveCheckpoint/store.save 载荷断言无 images 结构、含「[图像已省略]」占位，先在未修复代码上确认失败再转绿。命名漂移随本次修正（MarkdownFile→ListedFile、readMarkdown→readTextFile 等，纯内部）。@claude 复核 Approve 后自动合并。
- 场景搭建澄清两个既有接线事实（已写进 harness 注释）：buildProjectDocTools 主体授权经 `workerContext().principalPermissions` 取（非 wake 直接带）；manager engine 未声明 supportsVision 时 query-loop 本就把工具结果图像落 /tmp 丢弃——测剥离必须显式声明视觉能力。
- 验证：manager-integration 7/7、project-doc-tools+image-vision 42/42、tool-face 89/89、episode-projection 通过、agent tsc 通过；registry 2 项失败为 main 基线既有。
- Follow-up：① search 无单文件大小上限（流式全扫，大日志慢；review 非阻塞，是否对齐 read 的 1 MiB 拒绝属产品决策）；② Read/Bash 通用凭据守卫仍为后续设计：标准 `data/admin/model_providers.json` 的 Read 文件名漏匹配已于 11-18 修复，现有软拦截不等于自定义数据根、符号链接及其它工具的统一隔离；③ 历史毒图自愈与 `pendingBgNotifications` 死代码清理见下段。
- 设计记录：[spec](crabot-docs/superpowers/specs/2026-11-17-manager-inspect-image-read-design.md)（docs `7887bc6`）。

### 后台 Shell 产物读取防护：Bash 工具描述语义 + Read 图片解码门禁（2026-11-17，已合并）

- 根因闭环（2026-11-14 e10_currency 事故）：WiFi adb screencap 3.1MB 慢写约 21s，Bash 10s 宽限到期转后台返回「命令已转后台（entity_id: xxx）」，模型误读为已完成 2s 后 Read 截图，读到写入中截断字节；compressImage 静默透传坏图进对话历史，后续请求持续 400。证据：图片 mtime 23:43:08.7 晚于 trace Read span 23:42:59.3；完整文件直发 Provider 200、截断版 400 逐字复现。转后台/唤醒机制本身经全链核对确认完整（onShellExit → worker 队列 → dispatcher → harness inbox → idle 续 burst，含重试与重启补投），问题在模型误读。
- 用户逐项确认：改工具描述（不改返回文案）、Read 图片解码校验、不加 system prompt 总则、历史毒图自愈记 follow-up。PR [#258](https://github.com/smilefufu/crabot/pull/258)（squash `28daa4ae`）：① Bash 描述改「视为本次运行需要较长时间才能完成…可通过 Output 进行阻塞式读取」（用户给定文案）；② `verifyImageDecodable`（sharp 强制完整解码）在 Read 图片入口拦截，失败返回「文件不完整或已损坏，可能仍在被写入中」；真实事故文件验证 262KB~2MB 截断全部被拒、完整版通过；sharp 不可用跳过校验。read-tool 27/27、agent tsc 通过；@claude review Approve（零行内意见）后自动合并。
- 现场重放实验（deepseek-flash，事故原命令形状 + 行为一致的 adb shim 慢写 PNG）：正常环境 4 轮（old/new 交错）转后台全部复现，下一步 span 均为先 Output 阻塞等待、退出后读完整图，0 早读 0 个 400，新文案无负向变化；故意破坏 Output 可达性的对照轮模型 3/4 早读，解码门禁 3/3 拦截、0 个 400——兜底层独立于提示词生效。局限：重放是短上下文新会话，事故的长任务上下文不可完全复现，A/B 首 span 无差异。
- Follow-up：① 历史毒图自愈（400 含 unsupported image 时替换占位重试一次）；② `pendingBgNotifications` friend 队列 drain 端随旧提示链清理（9896cc13）被删，enqueue 无生产消费者（现架构所有 shell 均带 worker_id，分支不可达，可清理）。
- 设计记录：[spec](crabot-docs/superpowers/specs/2026-11-17-bg-shell-product-read-guard-design.md)（docs `98302d5`）。

### trace 缺口止血与 TraceStore append-only 重构（2026-11-15/16，已合并）

- 止血 PR [#255](https://github.com/smilefufu/crabot/pull/255)（`a64f3ced`）：spans < 已发布 cursor 时按差额补 `decision/trace_gap` 标记。重构 PR [#257](https://github.com/smilefufu/crabot/pull/257)（`5d8faa89`）：每 trace 一文件 `traces-v4/<date>/<traceId>.jsonl`、seq 窗口、逐记录 append、checkpoint 记录、按 trace 清理（20,000 条/2GB 兜底、32MB 触发/保留 8MB 尾部）、活跃 compaction、旧文件启动只读导入；删除 15 秒 running 快照。设计决策（A/B/C/D 系列与阈值）与实现细节见 [spec](crabot-docs/superpowers/specs/2026-11-15-trace-store-append-only-design.md)。review 3 条真实风险已修（seq 推进、半行截断重建、CLI 接续 cursor 误当 seed），相关 405 项通过；既有基线失败（worker-mcp-capability/harness-lifecycle/daily-reflection/worker-tools/workspace-git 各项）在未修改 main 复现。
- 保留期 PR [#256](https://github.com/smilefufu/crabot/pull/256)（`aebc99f9`）：默认 30→7 天 + 全局设置 1–365 天输入；review 修为只 PATCH 单字段。旧安装无显式值时下次清理会删 7–30 天历史（符合需求，发版说明可写）。
- Follow-up：① inherit 写盘后、首次 collect 前重启的毫秒级理论窗口（接续首回合 activity 被 seed 跳过）；② compaction 后较早 span 不进 fold（display 妥协，投递按 seq 不受影响）；③ `PublicBaseUrlCard` 有与 #256 同类的 config 快照回写问题。

### harness 自愈：Windows Job Object 进程所有权与原子写重试（2026-11-15，已合并）

- 只读排查 Slack 商城任务实例：slack 模块根进程退出后仍有后代，旧 PID+端口反查无法证明范围，同一模块 11 次重启均报 `Cannot confirm Windows process ownership for tree 70092/49892`；`persistObservation` 的 rename 遇杀软/索引器短暂占用返回 EPERM 且无重试，直接杀 worker burst。
- PR [#254](https://github.com/smilefufu/crabot/pull/254)（squash `3ccf948c`）：native 新增 Job Object API（`KILL_ON_JOB_CLOSE`），MM spawn 后 Assign，停止/finalize 以 job 清空为内核证明，失败仅 warn 并回退原 PID 树；`renameWithRetry` 统一 EPERM/EBUSY/EACCES 8 次退避，供 observation 与 bg registry 共用。设计记录：[spec](crabot-docs/superpowers/specs/2026-11-15-module-process-job-ownership-design.md)。
- 验证：原生 job 2 项、MM Windows 真实孙进程回归、process-tree-windows 11 项、agent 原子写 4 项、core/agent typecheck 通过。@claude review Approve 后自动合并。
- review 非阻塞遗留（已记录 spec）：① Windows bg-shell 不再跨 Agent 重启 re-adopt（平台差异，非回归，恢复需 breakaway）；② `recordSpawn` 失败清理未等 job 清空；③ 崩溃 finalize 可能多等一个 `shutdown_timeout`；④ spawn→Assign 极短窗口（已有回退兜底）。
- 尚未修复的 harness 缺陷：历史 trace 索引延迟期间 running 快照 spans 落后，`builtin trace source incomplete` 挡住投递（需单独确认后处理）；Read 截断 PNG 解码校验已由 PR [#258](https://github.com/smilefufu/crabot/pull/258) 修复（见 2026-11-17 段）。
- #4 资源仲裁方向待 spec：worktree 做代码隔离，模拟器/真机等环境相关资源由 manager 发放带 TTL 的租约；用户已认可方向，设计点尚未逐项确认。

### 退出/启动体验：Agent 快速收口、强制终止可靠性与启动提示（2026-11-14，已合并，本机 .30-local 已安装）

- 按用户逐项确认的 [spec](crabot-docs/superpowers/specs/2026-11-14-shutdown-startup-ux-design.md) 实现。实测 40–55 秒停机拆为：停机前进程核验约 22 秒（每条记录一次 PowerShell 查创建时间 + 全量 561 进程扫描）、Agent `onStop` 等在执行 Manager 回合约 29 秒、slack 约 13–14 秒；上次正常退出因回合超 30 秒进入强制阶段，5 秒窗口内每 25 ms 只杀一个叶节点未完成，抛 `CRABOT_PROCESS_SCOPE_STOP` 并保留 runtime 记录。
- D1：Agent `onStop` 固定 3 秒预算（scheduleScriptRunner ≤1s、`managerStack.dispose` ≤2.5s，MCP/LSP 并行收尾），`Main` 入口启用 `exitProcessOnStop` 显式退出；D2：强制阶段一次提交整棵已观测树并重试失败项，窗口结束仍活跃才报错；D3：Windows 启动身份改原生 FILETIME，文本与 CIM 微秒精度逐字节一致；D4：`collectOwned` 沿原生子进程列表从已核验根枚举，不可用回退全量扫描；D5：桌面退出确认后立即隐藏窗口/托盘，`controller.stop()` 后台完成后 `app.quit()`，二次启动遇后台停机提示“有实例正在退出”；D6：桌面 Chat 首次连接失败且打开不足 15 秒显示“服务启动中…”。
- 验证：scripts 26 项、Agent 停机预算回归、Chat 29 项通过；agent/shared/desktop/web 严格类型检查通过。
- PR: https://github.com/smilefufu/crabot/pull/253，@claude review Approve 后由自动流程 squash 合并（`8d6fc1fc`）。review 非阻塞遗留：① 后台停机期间已打开的 Artifact 窗口不随主窗口隐藏；② `signalFailures` 重试成功后未清除，窗口到期仍活跃时可能抛早先的诊断错误（仅诊断文本）；③ 宽限期内“连接中…”与“服务启动中…”可能交替；④ D3 旧记录的时区/DST 边界未覆盖（不匹配也由 preflight 兜底）。
- 本机已从 `59d68481` 构建并静默安装 `0.1.0-desktop.30-local`（未签名单层候选，包保留在 `.desktop-build/manual-30/installer/distribution/`）。安装前旧实例已由用户菜单退出且自行清空 runtime 记录，仅残留 12 个孤儿 `tail/head/find`，按精确 PID 结束。安装后启动正常、无 preflight 拒绝；用户反馈“目前看上去还行”。退出耗时与“服务启动中”提示的精确计时尚未逐项测量。

### Agent 启动关键路径：trace 索引后台化与 MCP 异步连接（2026-11-14，已合并，本机 .29-local 已安装）

- 按用户逐项确认的 [spec](crabot-docs/superpowers/specs/2026-11-14-agent-startup-critical-path-design.md)：`register()` 前不再解析约 1 GB 历史 trace 归档，也不再等待 MCP 握手／`listTools`。历史索引在注册后流式、分块构建；历史 reader 通过 `whenIndexed()` 等待完整结果，聊天、健康检查与当前轮执行不等待。真实数据离线测量：构造函数 20 ms，后台索引约 12.4 s（13 文件、6,212 行、2,148 episodes）。
- MCP 改为注册后后台连接：独立候选 connector 成功且配置代际未变才原子接管；配置更新淘汰旧候选，失败只降级 MCP，不改变 Agent healthy 判据。关闭不额外等待，迟到候选自行丢弃并关闭。
- Manager checkpoint 增加内部可选 `finished` 终态标记，在 trace finish 前落盘；启动按标记裁决，不再依赖 trace 索引；compaction failure 不标记。索引未就绪时暂缓写 interrupted，避免后台索引把当前日期归档的 interrupted 覆盖真正终态；running 文件保留到索引完成后再收口。
- review 真实风险修复：onStart 先快照构造阶段 running episode，索引完成后的补收口只遍历“快照 ∪ 索引从归档新载入的 running episode”，注册后新开的 episode 不误标、仅存在于归档、首次 flush 前崩溃的遗留 episode 也不会永久卡 running；补两项回归。同时纳入等价简化整理。
- 验证：Agent TypeScript 构建通过；trace-store 58、session-store 15、restart-resume 36、episode-log-lifecycle 17、observability-retention、mcp-connector 及 runtime-config 16/17 通过。`runtime-config-invalidation` 的 degraded startup 与 daily-reflection-evidence 的临时 I/O 冻结断言在未修改的干净 main 复现，属既有失败。未在真实 GUI 冷启动复验，未部署、未打包。
- PR: https://github.com/smilefufu/crabot/pull/252（@claude approve 后自动合并）。
- 本机 `.29-local` 安装后首次启动失败：升级前旧实例停止留下 runtime 记录（首个 `crabot-agent` PID 111620 已退出），同次开机 orphan preflight 保守拒绝。核对无 agent/node 进程、无 Crabot pipe、MM/HTTP 未监听后，备份并逐条移除该记录及后续调试中止留下的四条记录；备份在 `/tmp/crabot-runtime-record-8223a8f3.json` 与 `/tmp/crabot-runtime-records-20261114/`。
- 由 GUI 自行启动复验：orphan preflight 205 ms、migrations 643 ms、launch_controller 712 ms，约 9.7 秒后 desktop ready；四模块 running/healthy，聊天界面正常。Agent 注册后立即后台连接 MCP，历史 trace 索引在并发负载下约 101 秒完成，未阻塞聊天。注意：同次开机下，进程被强杀会留下 runtime 记录并触发保守拒绝；正常停止/GUI 停止路径仍待单独验证。

### 运行记录首屏查询性能（2026-11-14，源码修复，未部署／发包）

- 修复会话列表在分页前核查所有会话状态／任务板，以及不同 Worker 反复整表读取后台登记的问题：按原排序和分页确定当前页，再补当前页状态；同一次查询懒读取一份后台登记，下一次重新读取。保留原身份过滤、running/idle/unknown、候选／通知区别及读失败处理；生命周期仍走实时读取，无持久缓存、协议或数据清理变更。
- 两项性能复现先红后绿；相关 RPC／Harness 生命周期／读模型／会话 Store 374 项、Agent 类型构建通过，Core/Shared 编译完成。覆盖页外／越界不读取、下一次查询不复用旧事实、异属后台不串用、读取失败及生命周期不沿用列表快照。
- 对冻结的真实 17 会话、4,759 Worker（30 未关闭）、4.1 MB 后台登记做五轮离线组件对照：原查询 985–1,095 ms，修复后 140–153 ms，后台登记读取 60→1 次，返回逐字段相同。会话／台账／后台／回执来自私有临时副本，Trace 与载体观察为受控夹具；验后清理副本，未改原数据、调用模型或替换现有服务。不是 Windows/macOS 真机完整首屏验收。

### 启动对账目标收窄（2026-11-14，未部署，PR 待 review）

- 按用户确认的 [2026-09-26 spec 修订](crabot-docs/superpowers/specs/2026-09-26-worker-ledger-read-performance-design.md) 与 [2026-09-08 §4.1 修订](crabot-docs/superpowers/specs/2026-09-08-builtin-worker-recovery-observation-control-design.md)：启动对账只覆盖 running（task/主线化身）、非 builtin 非终态（claude-code/codex tmux）、pending recovery notice，以及 pending input/query/control/native 责任。无上述责任的 idle/halted builtin 不探测、不 rehydrate、不逐条 trace 恢复，保持台账并由首次 burst 的 `ensureTraceId` 按需恢复。协议升至 v3.21.0。
- 现场台账 279 个：171 closed、107 halted、1 running；108 非终态全部 builtin（105 idle、3 exited），pending input/query/control/native 均为 0。按新目标只对 1 个 running 对账，105 个 idle 与 3 个 exited 跳过；此前 74 秒启动耗时来自对 105 个 idle builtin 的逐个 rehydrate。
- Agent 构建通过；harness-recovery 37 项通过。受影响 harness 5 套 449 项通过，4 项失败中 3 项在未改 main 复现、1 项 isolate 单跑通过；manager 集成 28 项通过。整目录 harness 仍有 main 同类的 Git/原生/超时环境失败，不标全绿。
- PR: https://github.com/smilefufu/crabot/pull/251；未部署、未打包。

### 主控执行器通信去掉 source_id 前置条件（2026-11-13，未部署，待 PR）

- 按用户确认的 [2026-10-15 spec §8](crabot-docs/superpowers/specs/2026-10-15-group-request-authorization-and-interruption-design.md) 修订：群任务 spawn/send/read/query/control 不再要求模型传 source_id，也不受唤醒类型或当前输入窗口限制；已绑定群执行器按台账自动解析，新群执行器 unbound，按当前群授权与主控归属执行。个人授权/私发保留，`execute_request` 改由宿主从本轮人类输入自动定位来源（单条直接绑定，多条需唯一 quote）；模型不再看到 source_id，个人/私发隔离与任务状态守卫不变。协议升至 v3.20.0。
- 新增 worker-request-context、execute-request-input 及「空闲自省读取绑定群执行器」生产回归；受影响 manager 定向 475 项中 472 通过，其余为 main 已复现的 Memory 夹具失败及隔离单跑通过的时序项。整目录 manager 仍有 main 同样出现的 compaction/restart/媒体夹具失败，未标全绿。
- PR: https://github.com/smilefufu/crabot/pull/250；未部署、未打包。

### Windows 跨开机遗留 IPC/pipe 登记（2026-11-13，现场本地修复，未发版）

- `.26` 在 Windows 正常关机重启后，Admin/Agent/Memory 的旧根 PID 已消失，但 IPC/pipe 登记仍直接拒绝恢复，导致 `CRABOT_PREFLIGHT_FAILED`。按用户逐项确认的[最小规则](crabot-docs/superpowers/specs/2026-11-12-windows-reboot-orphan-preflight-design.md)，只在原 PID 已消失或身份改变、且系统开机时间严格晚于记录的启动时间时正常收口；不杀进程，不用 TCP 证明 IPC 归属，不改同次开机、HTTP/POSIX 或记录格式。
- 五项复现先失败；Registry/Orphan Prompt/Process Tree 定向 52 项及受影响模块严格类型检查通过。Windows x64 Node 22.22.3（ARM 虚拟机）原生十项对照通过，覆盖 released 失败、修复后跨开机恢复及同次开机/查询失败保护；不冒充整仓构建或 x64 真机验收。
- 经授权备份后，仅向原 `.26` 安装应用一份编译 JS；原三个真实记录保持原字节，随后由 GUI 正常恢复，模型接入页可见。正常停止确认 stopped/登记清空，GUI 再启动后原数据根的三个核心模块重新登记，模型接入页恢复。未手工删记录、换安装根、填模型密钥或调用模型。
- 该 VM 为有备份凭据的本地单文件修复，版本仍 `.26`，保留公开包原清单且未关闭校验，不宣称原发行字节完整；重装公开 `.26` 会覆盖补丁。未重新发布安装包，未做补丁后的整机重启复验。

### v2026.11.11.1 与桌面 .26 公开预览（2026-11-11，已发布，未部署本机）

- 从 main 的 `74dec3c5` 固定源码发布 [v2026.11.11.1](https://github.com/smilefufu/crabot/releases/tag/v2026.11.11.1)：包含单端口 IPC／按需协作插件与新接入页、派工复核及工作规则、增量记录／反思后回收／旧程序清理；桌面版本为 `0.1.0-desktop.26`。
- macOS ARM／Intel、Windows x64、Ubuntu x64 四个桌面最终包及四个 CLI 最终归档均通过原生 CI 安装、启动和对应重装／升级检查。公开旧 .25 到 .26 的四平台 GUI 实际覆盖、版本替换和数据保留通过；Windows 额外核对完成页启动、开始菜单及两轮启停。原夹具失败、专项复验与各自证据范围见发行说明，不宣称全仓测试全绿。
- [发布前完整核验](https://github.com/smilefufu/crabot/actions/runs/42994715768) 与 [发布后匿名核验](https://github.com/smilefufu/crabot/actions/runs/42995311204) 均通过：17 附件匿名 HTTP 200，实际 SHA-256、sidecar、GitHub 摘要一致，tag 指向固定源码。各平台下载／程序体积及原生验收来源见公开 `desktop.26-verification.json`。
- 桌面继续为未正式签名／公证的公开预览，应用内自动更新关闭；不等同普通用户真机或真实模型业务验收。旧账号首次补装插件需要网络；默认过期清理会处理历史积累，旧程序清理仍须主动确认。没有升级本机实例或清理真实业务数据。

### 协作入口 UX（2026-11-11，用户已验收，准备整体正式 PR）

- 按用户确认的[第二版设计](crabot-docs/superpowers/specs/2026-11-11-channel-installation-ux-design.md)，正式文案统一 CRABOT / 协作入口；添加页围绕“在哪里与 CRABOT 协作”，显式同页准备插件、原位重试、成功后继续现有账号设置。模块页安装后提供定位该平台的添加出口；安装就绪不冒充平台连接。
- 微信、语音的添加入口与插件目录默认收进“更多协作方式 · 实验性”，已有账号/运行状态/安装记录保持可见。API、权限、安装源、npm 版本、账号配置和生命周期不变。
- 先复现新增10项失败，再完成实现；局部简化后12文件74项回归、前端类型检查及正式Web构建通过。浏览器发现并修正旧页头称呼与模块页320px溢出；添加页及模块页320px实测无横向溢出，验证默认折叠及模块页定位返回。最终v10候选仅替换v8核心的Web与版本元数据，前后seal完整，源码`0a86d6e2`。
- 已沿原数据把55885切换为v10独立后台实例：启动命令退出后仍HTTP200、Agent ready、飞书连接、聊天已同步，仅55885监听。Provider/全局模型及全部现有Channel配置哈希保持，生产3000身份未变；临时54010关闭，未发真实测试消息、未重新授权。用户已确认体验无问题并授权整体正式PR；不自行合并。
- 当前Mac ARM核心CLI归档已实际生成并通过解包核验：439.7 MB（419.3 MiB），含清单展开约1.13 GB；插件/缓存另计，不含Electron外壳，不冒充Windows或完整桌面包体积。详见上述复现文档。

### Cordis 迁移与六平台按需安装（2026-11-10，自动验证完成，原实例待最终验收）

- 按已确认[补充设计](crabot-docs/superpowers/specs/2026-11-10-cordis-channel-installation-design.md)实现：模块页显式npm安装，已安装分类与新增实例仅显示真实安装结果，主包无Channel代码/平台SDK；飞书添加仅扫码，删除Telegram/微信Webhook，保留polling/Socket.IO。
- 真实核心模块使用IPC/MessagePack/OS核验管道，受管树仅Admin Web监听；权限、身份、会话、投递及原生命周期保持。运行记录v2与配套工具升级，残留旧程序拒绝、重复登记和同代际文件并发清理均有回归。
- 六包公开发布并锁定飞书0.1.1、其它五包0.1.3；官方/国内12份SHA-512一致。空缓存国内安装、断网复用、真实归档宿主六包收发/语音鉴权/无TCP/退出通过；不改全局npm源、不静默切国外源、不消费latest。旧账号/配置/自动启动保持，准备失败不启动并显示脱敏错误。
- 生产提交`75345346`的[最终四平台CI](https://github.com/smilefufu/crabot/actions/runs/42847959084)全绿；Core576/16skip、Shared380/2skip、飞书292、Slack138/5skip、语音55、微信118、钉钉58、Admin增量及Web13通过。Telegram一条既有reaction失败单列，不宣称全量全绿。
- 干净macOS ARM候选v8：归档441,399,176 B、展开1,123,310,154 B；解包启动/CLI/国内公开安装/扫码/真实Agent合成收发/重启及六包受管往返4/4通过，前后seal完整。[复现、摘要和证据](experiments/cordis-feishu/README.md)。
- 已把v8归档接回原55885隔离实例：四模块running、飞书已连接、Agent模型ready，仅55885监听；原Provider/全局/飞书配置哈希保持，生产3000身份未变。浏览器已安装Channel(1)仅飞书、新增仅飞书扫码、聊天已同步；零安装/双插件/无Webhook表单另在临时实例验证并停机。正式协议已同步独立文档仓；产品分支保持独立，最终真人收发验收后才提正式PR，不自行合并。

- PR 前同步最新 main `2c8937f5`，仅进度文档冲突并保留双方；v11从合并提交`f0e8375e`重新完整封装，真实实例/CLI/国内npm/合成收发/六包受管4/4通过，Web全量509通过、四个TS工程构建通过。Admin扩大回归4个失败在纯净main复现，Agent既有失败与时序项保留，不标全仓全绿。
- 用户重点追问的旧账号缺插件已实测：公开旧正式版`v2026.11.10.1`实际创建飞书/Telegram自动启动账号、停用微信与会话；经既有Python转换并保留原环境后，新核心从空插件目录自动国内安装并恢复前两者，旧ID/凭据/Provider/会话保持，停用微信不下载不启动，只有Admin Web监听，新旧CLI均正常停止。恢复定向29项通过；这是旧数据恢复验收，不代替各安装器整机升级。详见[复现记录](experiments/cordis-feishu/README.md)。

### 已测通用工作规则与派工复核接入（2026-11-11，未部署）

- 将冻结30题使用的主控轻量派工模板、主线 Worker 通用验证/证据/数据口径规则及三项 Skill 接入正式装配；builtin、Claude Code、Codex 主线共享正文，独立子 Agent 和每日反思保留既有边界。
- 普通主控按同一响应完整派工批次做无工具语义复核，沿用实际模型和原生重试；来源来自宿主已接纳人类消息并随原历史保存，复核不改写派工或批准权限。语义修订与接口失败分别留证，整批派工暂缓，原工具授权及日志路径保留。
- 原始来源跨普通完成、模型失败、压缩与重建保留；主控/原生CLI装配、整批拒绝、调用归属、原权限链和原生重试热更新均有定向回归。扩大回归仍有 main 已复现的失败及并行超时，单列验证，不标全绿；未部署或用真实模型重测接入后的版本。
- 冻结成绩及hash单独归档：29份原有效结果＋用户授权的1份首次有效技术重测，Code78.76/Web90.00/Office87.48，整体85.41。未改原评分、未追加优化或付费重跑；有复核漏检和评分口径限制，不作因果提分或已部署结论。

### 第三方磁盘／computer-use 评估复核（2026-11-11）

- 当前 main 的请求分帧已解决旧 desktop.23 computer-use 半关闭故障，本次 Mac MCP 全包 47 项通过。报告的 1000 上限仅为 TraceStore 内存驻留，不能当作磁盘配额；默认 dry-run 是预览保护，不改成默认实删。
- 修复 running 快照在内容不变时仍每 15 秒重写：只在成功替换后记住内容摘要，变化、丢失及写入／替换失败仍正常落盘与重试；不改检查周期、格式、恢复或保留天数。回归先红后绿，相关 90 项和 Agent 类型检查通过；未部署、未打包。
- 按逐项许可补齐统一 retention：默认30天，保留旧配置，启动与每日清理过期 trace/episode/closed Worker 运行记录；同原 Worker/台账锁重查，journal 中断续清。保护非终态、未结算回执、工作区、检查点及未完成反思；反思登记与清理串行，退出停止新删除且不等清理跑完。
- 新增人类主动“清理旧程序…”：预览本安装可确认的旧 releases/app/releases 及大小，确认后重查证明、目录身份、恢复记录与原生占用；未知或被占用保留、不杀后台进程。未进入安装/升级路径，不处理用户数据。
- 第②项后续单项许可已实施：普通模式按消息ID去除旧历史，保留本轮输入及完整工具组；CRABOT_DEBUG=1本次启动保存全文，来源记在原trace细节，重启不误删调试文件。反思completed且Admin确认窗口后，核实冻结内容/字节、结束时间及引用再删原文；partial、未知/跨窗口/检查点保留。启动/每日从持久完成状态重试，删除失败不撤销反思、不重跑模型；旧原文不改写，state/记忆/trace保持。
- 第②项9套372项定向回归通过，扩展bootstrap另51通过、2项Slack夹具缺依赖未完成；loop-trace另21通过、2个已复现基线失败仍保留。Agent编译通过。Mac ARM、Win x64 Node（ARM VM/SYSTEM）、Linux x64容器用生产Store/Evidence/TraceStore/Retention代码及合成文件验证4项；20轮普通20行2330字节、调试全文210行24415字节，约90.5%减少仅属该样例，不是用户总磁盘估算。未部署/发包/清理真实数据。
- ①③初轮验收：Agent 10套500项、Admin 5套77项、旧程序模块/确认对话框9项通过；Agent/Admin/桌面/Web类型检查与Web构建通过。本地Windows x64 Node（ARM VM/SYSTEM）、Linux x64容器以编译后清理服务和真实临时文件验证4项删除/保护；Ledger/Session/Trace端口为夹具，非安装包或普通用户GUI验收。扩大回归中2个反思loop失败在未改main同样复现，2个Slack媒体夹具缺依赖未完成，未算全绿。未部署、未打包、未删真实数据。

### v2026.11.10.1 与桌面 .25 公开预览（2026-11-10，未部署本机）

- 从 `main` 的 `45ac9153` 固定打 tag，发布 macOS ARM／Intel、Windows x64、Ubuntu x64 四个桌面 `.25` 安装包及四个独立 CLI 归档：[Release](https://github.com/smilefufu/crabot/releases/tag/v2026.11.10.1)。八个最终包均通过原生 CI 安装／启动及各自的健康、停止、重连或升级检查。
- [公开下载核验](https://github.com/smilefufu/crabot/actions/runs/42764721587)确认 17 个附件匿名 HTTP 200，实际 SHA-256、校验文件和 GitHub 摘要一致；源码、版本、桌面载荷清单与对应验收记录一致。桌面仍为未正式签名／公证的公开预览，自动更新关闭；不等同于普通用户真机／真实模型业务验收。
- Mac CI 默认 CA 下静态请求 `example.com` 的单站证书兼容问题原样留证；同站浏览器及其它三站对照通过，强制直连仍复现，包内 CA 可通过。CLI 完整验收仅在 CI 显式配置当前 curl CA，未改产品信任规则；Linux 使用经当前指纹和完整清单校验的已有依赖缓存。细节与原始失败见发行说明；本机实例和真实数据未更新。

### 后台 Shell 输出留存（2026-11-10，未部署）

- 修复前台转后台命令结束时，tail采集尚未读到末尾输出便清理捕获文件的问题：发布终态/通知前核对已落盘字节，必要时补存带stdout/stderr标签的完整快照并注明可能重叠，不改命令、退出码、权限或资源预算。补存失败保留捕获，不发布成功通知；不重跑命令。
- 当前main复现捕获失败时丢失留存保护的回归；修复后Shell/资源/Output相关81项通过。独立Linux零模型复现2/2丢失→2/2保留，原题运行实际触发补存并保留测试失败输出；这些证据不等同于题目提分。新原题重测将只比较此工具差异。

### Admin Web 聊天等待反馈（2026-11-10，未部署）

- 发送时显示“正在发送…”，受理后以三个动态圆点显示“Crabot 思考中…”；按请求关联回复收起，60 秒后转静态等待，断连或结果未知时停止动画。保留既有已接收标记与独立回复，提示不落库、刷新后不猜测恢复。
- 聊天回归覆盖多请求、主动推送、附件响应竞态、错误、重连、删除/清空和计时清理；前端类型检查与生产构建通过。本地模拟接口浏览器验证桌面、窄屏、减少动态效果及回复收起，无真实模型调用；实际运行实例未更新。

### 权限实时生效（2026-11-09，定向验收通过，未部署）

- 按用户确认原位更新权限／群请求 Spec 和正式协议，修复 Manager、请求、Worker、child、CLI 与目录沿用创建权限的问题：固定原主体，执行前核验当前配置，保存后原上下文继续，不要求新消息或新任务。保留历史观察、投递目标和 unknown 副作用屏障；关闭／完成任务不复活。
- 按确认方案刷新现有 session：builtin 热更新，Claude Code/Codex 沿既有 stop/provision/resume 接回原生 session。用已有装配观察标识实际加载的权限，不新增通知状态机或进度文件。跨重启重复更新、群 scope fallback、实际装配优先、权限改回、完成态和模板导入并发保存均已复现并修正。
- 132 项配置/装配、113 项 Admin API/协调器、98 项 builtin/Engine、37 项完整生产装配回归与 Agent/Admin 类型检查通过。经用户授权，用 dpsk-xinshu／deepseek-flash 合成测试复验：原 Worker 无 Bash，改权后直接使用 Bash 写文件；宿主重建后刷新不增加模型调用或新 Worker。原生 CLI 为受控 adapter/tmux 验证，未宣称真实 CLI 业务验收。
- 全量回归后补齐旧测试的原主体／target_session／当前授权依赖，更新与已确认实时开权契约冲突的断言，同时保留撤权、身份防串用、历史不改写和实际文件检查；156 项相关定向回归通过，收尾只改测试与本记录。最终 Agent 全量 5111 通过、35 失败：31 项在未修改 main 有同名失败，另 3 项 CLI 和 1 项目录清理的组合失败独立复查通过。Admin 全量 1611 通过、4 失败中，模板夹具已由本次修正，其余 3 项在基线复现。全量不计为全绿，不在本需求中扩展修复。

### 工具资源预算与故障隔离（2026-11-08，未部署）

- 按已确认设计补齐宿主预算事实、Manager/builtin Worker/child模型上下文和能力观察；按cgroup祖先配额取有效CPU，并通过独立child env约束pytest原生auto，不修改显式并发或项目文件。
- 中性host-process支持Linux预委派cgroup v2工具聚合预算；exec前入组，覆盖文件helper、Bash前后台与子孙进程。保留原始exit/signal、内核资源事件、scope身份与清理是否确认；超额只返回工具失败/unknown，不重放或加资源。后台/Schedule沿各自原owner、trigger、通知及恢复语义收口。
- 最终20个定向测试文件170项通过；共享库和Agent类型构建通过。已用未修改main复现2个资源回归失败；另2个旧角色提示词文案断言在main同样失败，单列不改。另经用户单独批准在一次性、断网的2CPU/4GiB Linux profile完成9项原生验收：Python可见24核但pytest实际2worker、内存/任务超限、共享总预算、setsid、前后台/重启收口、非root不能改上限/迁组及文件helper均通过；控制PID不变且后续工具仍可调用，验后容器/组已清空。镜像amd64在Docker Desktop ARM宿主兼容运行；准备错误及完整证据单列保留。
- 未启用的部署保留原硬隔离状态；不宣称macOS/Windows已有聚合硬限制，不改生产/冻结评测权限、分数或运行新付费Actor。
- Review回归已复现并修复：单条受保护Shell清理unknown仅保留该条状态/资源回执/日志，继续其余实体启动对账；连续两次恢复覆盖pending通知、alive Shell和stalled Agent，不因scope目录缺失假定已清空或回退PID。4文件42项定向回归通过。

### Computer-use Windows 管道修复（2026-11-06，未发包／部署）

- 按用户确认的最小修法，客户端发送已有换行结尾的 JSON 后保持连接，服务端收到完整行立即鉴权／处理，每连接只处理一次；不再把客户端关闭作为请求结束。保留现有身份、取消、unknown 隔离及请求／响应限额，未改变 Cua Driver 或工具面。
- 原实现先复现等待关闭／提前半关闭等 4 项失败；新增 11 项 IPC 回归，Windows x64 Node（ARM VM／SYSTEM）、Mac ARM、Mac x64 Node（Rosetta）与 Linux x64 容器均编译并通过 MCP 包全部 47 项测试。四组 Node 22.22.3 均经真实 stdio 初始化、连续 20 次工具发现、80 KB 中文／emoji 回包及鉴权拒绝验证；Driver 为受控 fixture，不代表真实系统桌面动作验收或用户真机已恢复。

### Slack reaction 对齐飞书：原设计遗漏修复（2026-11-05，未部署）

- 按用户纠正原位修改原 Slack Spec 和正式协议，删除另立的 reaction Spec。补齐共同 acknowledged RPC：首次包含输入的主处理 LLM 请求成功后由框架在原消息加 👀，线程使用消息自身 ts；不加模型工具／提示词或改变主控时序。新 App 补 reactions:write，旧 App 原位重新授权；缺权限不阻断文字／媒体服务。
- 先复现 15 项缺口后修复；Slack 全套 138 项通过、5 项 Windows 专属跳过，主控 loop 151 项、私聊／群聊 reaction 11 项及飞书基准 35 项通过，Slack 构建／类型检查通过。真实 SDK／HTTPS 覆盖目标、精确 ts、重复添加、缺 scope、404 类错误、429、断网和后续恢复；Windows 原生检查与 PR review 待完成，未发包／部署或向真实 Slack 发送测试消息。
- 扩大 Agent 回归的 12 项权限／旧工具断言失败在独立未修改 main 副本逐项复现，失败集合一致；本次不改 Agent 源码或扩大修复范围，不宣称该组全通过。

### 摘要输出限制 hotfix（2026-11-05，未部署）

- 按用户明确纠偏，删除共享压缩器普通摘要的 4096、容量恢复摘要的 2048（含按窗口继续缩小的派生值）输出硬上限；同时移除恢复摘要的固定字符拒收及其兜底裁剪上限，沿用现有提示词软引导。摘要提取与净缩短检查只读取正文，不把原生思考内容混入摘要；输入容量、完整性、取消、持久化及截断拒收保护保持。
- 新增主控／builtin 与超大输入回归，旧代码先复现失败，修复后 323 项定向测试通过、Agent 类型检查通过。另 1 项 Slack HTTPS 集成超时和 3 项旧压缩失败夹具的重复工具 ID 错误均在未修改源码对照中复现，单列未通过，不扩大本次修复。无收费模型调用或评测分数结论；未部署。

### Windows 占用升级：本地 desktop.24 候选验收通过

- 相同运行环境文件保留并补齐缺失；变化环境被占用时，在修改程序前列出确切进程，用户可自行关闭或明确允许结束；取消/静默不授权不改程序，未覆盖的历史 Node 不阻断升级。后台任务退出策略、数据迁移和固定程序位置保持。
- Windows 原生占用/确认/初装/历史 Node 6 项、内部/外部数据绑定收尾 2 项通过；实际 EXE 初装、23→24 四 tail 占用升级、仅剩 tail/DLL 的残缺修复均退出 0，并分别完成完整文件核验。四个原 PID 继续输出，安装 UUID、数据绑定和测试数据保持。测试夹具最初手工数据目录不符合私有目录规则，保留原夹具并经正式接口初始化后继续，未因此改产品权限。
- 候选由本地 Windows ARM VM 的 x64 工具从 `8c57f0b5` 构建并在 SYSTEM 下验收；安装耗时约 120/200/85 秒，不能替代 Win11 x64 真机普通用户或 GUI 首启验收。未触发 GitHub 打包、未发版。安装包与验收记录在 `Downloads/Crabot-Windows-local24-20261105`。
- 审查非阻塞 follow-up：手工只读程序文件兼容、任务 cwd 刻意位于被清空 program 子目录时的空目录清理容错；正常工作区/标准解包夹具未触发，本次不扩展。

### 本地 .31 候选打包（2026-11-16）

- 从 `5d8faa89`（含 MCP 开关删除与 trace append-only）构建 `0.1.0-desktop.31-local` 未签名单层候选；stage-core / package-application / package-offline-installer 全部退出 0，包在 `.desktop-build/manual-31/installer/distribution/Crabot-0.1.0-desktop.31-local-win-x64-offline-candidate.exe`（564,565,875 字节，SHA-256 `9b19440f2b1e0e2f7b62229a2b8a30e5e2902d8f2ffaa9112901650a9c90eccc`）。尚未安装/启动验收。

### 主控工具加载 hotfix：退役 full/shadow，待 PR 验证

- 用户要求删除导致评测偏离正式使用配置的旧全量模式：运行时只保留渐进加载，旧模式及按会话切换环境变量不再生效。核心工具、按族追加和权限不变（独立 MCP 总开关后已于 2026-11-16 删除）；宿主请求授权改为直接查单个工具定义，不再借用 full 投影。
- 新增实际首请求与下一轮加载回归先红后绿；定向 278 项及 Agent 类型检查通过，覆盖权限、恢复及三种 API 序列化。扩大回归 2178 项通过，仍有原版已复现的既有失败、一次 SDK 超时和独立测试依赖缺失，未宣称全量通过。未改提示词、Worker 加载、Provider 或生产部署。旧 full 模式成绩保留；新原30题仅加入此修复，先核实实际核心请求与逐模块编译一致性，再启动。

### 本地 Harness 原 30 题评测（2026-11-04，未达 95 分）

- 11 月 3 日修正测量后，历史版本从 72.6507 分调整为 85.9553 分。评测包基于 `d5897938`，未包含主控指南修复 #228。测量修正本身没有改变产品能力。独立 Claude Code 对照仅测 Code 10 题，单轮 77.927 分，样本不足以判断稳定排名。
- 11 月 4 日统一配置纳入 #228，Code 80.6620、Web 80.0000、Office 82.8080，综合 **81.1567**。27 题正常结束，3 题超时按保存产物计分。Office 评分器将首行标题当成表头，Web 页面在 513px 宽度下溢出。原分保留，后续调优已暂停。两次评测使用不同版本，均为历史结果。报告见本地 `crabot-unified-native-baseline30-20261104/report.md`。

### 微信 MQTT 磁盘故障：已恢复

- 2026-11-03 21:03（上海时间）Docker 内部盘耗尽，EMQX Mnesia 写入 `enospc`，随后重启/挂载失败；手机因 MQTT 断线暂停采集。2026-11-04 按用户授权仅清理未使用构建缓存，Docker 报告 16.47GB，虚拟盘可用由约 1.4GiB 增至 13.1GiB（98%→76%），启动原 MQTT 容器。
- 恢复后节点/管理 API healthy，原 HTTP 认证器仍启用，手机及 connector MQTT 均已连接；观察到 40 条消息入库及一条自然发消息任务完成回执。17 个既有容器身份/镜像/挂载、所有数据卷核对无变化。EMQX 启动自行处理了损坏的 `LATEST.LOG`；不能据此承诺全部历史消息无损，未重放旧死信。恢复证据：`/private/tmp/wechat-mqtt-recovery-20261104/`。

- 最小预防配置已落地：Docker 原生构建缓存 GC 从 20GB 调为 8GB，按用户授权重启 Docker 后实际策略为 8GiB；EMQX 容器日志限制为 `10m × 3`，复用原数据卷，EMQX 文件日志仍关闭。仅调整原生配置，未增加外部维护服务；GC 管构建缓存，不是 Docker 总盘硬限额。手机与 connector 均已重连、待发送队列为 0；UO 保存关服后恢复，Minecraft 及其他常驻服务恢复，原身份/镜像/挂载核对通过。重启中断部分评测容器，调度器已继续创建新容器，未手动重跑旧评测。配置提交 `wechat-connector@ebca4ff`；重启证据：`/private/tmp/wechat-native-limits-evidence-20261104/`。

### Mac 首启遗漏修正（R3/R4）

- PR231同步main并移除已过时GTK/Ubuntu探针、旧打包版本及重复Core辅助实现，仅补Mac正常主窗口接入进度、取消/错误重试和删除已安装App的重复全量扫描；继续使用main既有入口/版本校验，安装更新的完整核验保持。按已确认R3/R4实施；本机TypeScript编译、116项定向回归（含真实Electron单窗口页面、5项旧数据接入）通过，旧数据接入完整程序扫描计数为0；尚未进入已发布desktop21，也未做完整DMG人工安装验收。

### Slack 图片对齐飞书：代码已验证，待 PR／Windows 验证

- 按用户明确要求就地修正原媒体 Spec 及协议：新入站图片下载校验后使用就绪 `media[]` 进入共同视觉路径，不再要求模型先加载／取图；历史、普通文件及音视频保持按需，移除 Slack 媒体正文里的工具操作指令。共同主控按当前就绪图片覆盖旧按需模式，停止取消后不迟到发布；无新增字段、权限或专属提示词。
- 新图未下载、首请求无像素及停止后迟到发布均先复现失败；修正后 Slack 全量 122 项通过／5 项 Windows 专属跳过，主控／图片相关 176 项和飞书全量 285 项通过，类型检查及 Slack 构建通过。私聊／群聊均经真实本地下载、实际主控装配和 Provider 序列化检查首请求字节，模型没有预设加载／取图动作；真实识别、Windows 与安装部署不以此冒充通过。

- 已复现精简 `app_mention` 先到时占用去重位置，随后完整 `message/file_share` 的图片引用被丢弃；按既有必须订阅 `message.channels/groups/im` 的约定，以完整 `message.*` 为唯一入站来源，额外 `app_mention` 仅 ACK。无新增等待、查询、权限、状态或重放；同一原生消息仍只入站一次。
- 原实现附件顺序回归先失败，修正后 Slack 全量 118 项通过、5 项 Windows 专属跳过。Manager/取图/投递相关 120 项通过；串联覆盖精简事件先到、实际图片下载、按需加载工具、下一次模型请求含原始图像字节、原生成员提及及 HTTP 403 准确失败。Windows Slack CI 已通过；模型响应受控，不代表真实 Bot 决策或用户现场已恢复。

### Slack Bot 提及群成员：局部修复，未发布

- Windows 现场报告已回传：desktop.23 / `5766aa5f`；去重后 86 次发送均无 `mentions`，57 次只在正文写 @。23:21「大长老重复」图片引用及真实发送者 ID 已进入主控；该轮 15 个渐进工具、未加载 messaging、未调用 fetch_image，却声称平台取图失败。更早有取图 ready 和图像字节记录，不能归因为未授权或渠道普遍不支持。
- 按用户纠正撤回 `14dda5a8` 额外添加的共用工具说明及对应断言，138 项定向回归通过；不能以补说明冒充修复。原媒体 Spec 就地纠正为新图片按飞书下载并走共同视觉投影，文件及历史仍按需；按该已明确要求继续修复，不另立替代 Spec。用户已否决发送校验提案，不实施。
- 按既有显式提及契约，补齐发送工具对 `mentions`、真实平台 ID 来源及 Slack 前置提及位置的说明；修正 Agent 将身份解析失败静默丢弃后仍发送成功的问题。缺少本渠道身份或查询失败时，在投递前返回错误；已知平台 ID 不再依赖 Admin 查询。普通名字不自动查人，原群、Bot 身份及渠道渲染方式保持。
- 旧实现先复现 5 项缺口；修正后 Agent 投递／工具面／等待人类／语音相关 149 项通过，Slack 全量 117 项通过、5 项 Windows 专属跳过，Agent 类型检查与 Slack 构建通过。发送工具→Agent→Slack Channel 串联及真实 SDK 本地 HTTP 检查覆盖原生 `<@用户ID>`、可见 blocks、通知文本及失败不冒充成功；真实 Slack 客户端显示尚未验收，未发布安装包或部署。

### Slack Markdown 与完整媒体：已合入，未部署

- 依据已确认的 [Markdown Spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-03-slack-markdown-adaptation-design.md) 和 [媒体 Spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-03-slack-media-adaptation-design.md)，文字使用原生 Markdown，表格／代码按结构分片且缓存保留原文；图片、多图选择及音视频／文档等附件支持按需获取和回传，保持原 Session、群 @过滤及路径授权。
- 引用持久化、下载前核验当前权限、100 MiB 文件／20 MiB 视觉上限、120 秒总期限、7 天媒体清理及停止取消；出站先说明再附件，按原会话真实分享 ts 确认，保留部分成功和未知分享信息，不自动重发。新 App 补文件 scopes，旧 App 提示在原安装重新授权。
- 合入最新 main 后，本地 Slack 全量 113 项通过、5 项 Windows 专属跳过；Agent 相关 106 项和微信全量 122 项通过。相关构建、生产冻结安装及 SDK 重连四种子进程场景通过。Windows 首轮 Slack 118 项通过，Agent 两项既有 Unix 测试夹具修正后复验。Agent 全量另有 5039 通过／27 失败／69 跳过及 3 个套件加载失败，不计全通过；main 对照已复现多项相同失败，详见实施计划。真实 HTTPS 覆盖三种代理，串联验证原图 bytes 进入下一次模型请求；真实 App 权限、客户端渲染和最终投递仍须独立验收，未调用真实 Slack／收费模型或部署。
- Windows 最终媒体／Agent／微信及 CLI hooks 检查通过，自动 review 批准后按仓库原有规则合入。Review 中 CRLF 表格样式丢失已实测复现为 3 项失败；局部修正词法器换行与原文位置映射、列表尾部换行保留，缓存原文不变，新旧 Markdown 回归通过。索引容量／写放大及旧非视觉截图 `/tmp` 回退分别记 follow-up；媒体说明从共同 Agent builder 保留，各渠道继续按自身既有语义消费。

### PR CI 收敛：按用户要求删除自动长矩阵

- PR 不再自动构建安装包或执行多平台安装/迁移/集成矩阵；保留原手动验收入口，正式 Release 仍由 tag 触发构建发布；发版构建只负责依赖准备、编译、封装、载荷完整性检查及上传，不再重复执行安装/升级/多发行版验收。现有 Claude review 和自动合并保持，取消旧 PR 长任务；不改产品代码、测试断言或安装包内容。

### Slack 网络断线导致渠道进程退出：局部修复

- 已复现 `@slack/socket-mode@3.1.0` 在自动重连请求失败时遗失 Promise rejection，触发 Node 进程退出；通过 pnpm 补丁收口异常，网络故障沿用既有自动重连，保留首次启动请求预算及不可恢复凭据错误的处理。
- 错误日志补充嵌套网络错误码与脱敏后的实际代理地址；HTTPS 控制请求、WSS、断线后请求失败再恢复覆盖 custom / system / none，开启证书校验，不访问真实 workspace。
- Slack 本地回归 96 项通过、5 项 Windows 专属跳过；[Windows CI](https://github.com/smilefufu/crabot/actions/runs/41597272102) 全部 101 项及官方 CLI 本地 hooks 通过，构建与生产依赖冻结安装通过。目标电脑尚未部署修复，首次 TLS ECONNRESET 的来源尚未确认。

### 伙伴视角导航、首次使用与品牌：实现完成，待 PR 审查

- 依据已确认 [Spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-02-partner-navigation-onboarding-design.md)，GUI / Web 共用“聊天、任务与计划、工作区、记忆、本领、社交、设置”；模型服务位于本领，渠道展示统一为聊天方式，旧 URL 保留。
- 已接入 CRABOT 大写品牌、已确认像素 Logo、本地供应商图标；隐藏百炼 Coding Plan 新增预设，保留存量解析。首次配置复用现有引用保存与聊天链路，模型能力按已核实接入和精确型号补缺，保留已保存能力与输出预算，无持久化迁移。
- Web 全量 479 项、模型配置相关后端（含 HTTP）86 项、Client 模型 5 项通过，Admin / Web / Desktop 构建通过。真实前端在 Web 与桌面宿主模拟下完成接入、保存默认模型及发送首条消息，覆盖五种宽度与明暗主题；模型响应使用夹具，真实模型调用、原生桌面安装和生产部署尚未验证。已完成本次 diff 自审，按设计型任务提交 PR。

### Ubuntu 标准 DEB：安装/升级与源码共存通过，CI收尾中

- 当前原生验证已通过Linux真实App/CLI启停、旧system CLI14/15转换与备份失败恢复；另一个Linux红项已确认仍在执行废弃GTK后端，报CRABOT_MAINTENANCE_PENDING。CI改为传递实际DEB，在独立Ubuntu VM用现有DEB验收器验证首启、CLI14/15经GUI导入、覆盖/卸载重装及内核沙箱；Linux不再跑GTK/每版本paired产品安装流程，独立CLI/system及公共组件回归保留。该验收器历史同组实测约8分钟，原14分钟步骤/20分钟作业预算不变；本轮最终原生结果待核实。
- 11月3日完整Linux原生CI确认两处失败：DEB组件冒烟夹具缺少GUI/临时CLI用户的数据绑定，真实GUI停在首启选择，CLI明确拒绝缺失绑定；只补测试准备与确切绑定清理。旧system转换另在完成记录两次发布间隙被CLI误报持久化失败；4项时序回归先3红后全绿，只在原协调器仍运行时沿既有轮询等待，退出后重读且真实不一致保持原错误，不重派作业、不改迁移/恢复。27项系统与14项首启/绑定测试通过（另1项Linux专用本机跳过），当前原生完整验证待核实。
- 用户已明确接受下一版同时发布CLI及桌面公开预览：Windows EXE、Mac ARM/Intel DMG、Ubuntu DEB；保留未签名提示，暂不开应用内自动更新。按最新许可取消PR自动长CI；现有review自动合并和同提交最终产物验证后再发版，不改现场部署。

- Windows Core新一轮5秒超时已定位为单测夹具：虚构PID已mock，但空端口探测未mock，实际调用PowerShell查询宿主端口。将该用例覆盖Linux/Mac/Windows并注入空监听者，复现旧夹具在Windows分支调用真实系统后先红；修正后21项全部通过，原不发信号/清理确切记录断言保持，产品代码/超时不改。

- 2026-11-03用户明确要求继续完成下一版发版，Windows候选包不等于完成。当前修正仅CI：Linux完整打包补齐DEB构建依赖；Mac源码准备阶段允许已校验上游通用架构，封装成品仍严格要求目标单架构及原签名验证。原生CI已分别复现缺少dh_apparmor和两种Mac架构误拒绝；87项定向回归通过，原生完整结果待核实，不改产品设计或现场部署。

- 按逐项许可使用标准DEB、系统固定目录和包管理器覆盖；新GUI默认XDG数据位置、首启可改，已有绑定保留。按用户要求合入main界面优化`f9113364`。旧GTK GUI/自启动入口迁移、成功后询问清理旧程序及GNOME/Wayland真人项仍未完成；[PR233](https://github.com/smilefufu/crabot/pull/233)等待完整CI及自动审查合并，不自行合并、不改现场部署或真实数据。
- Linux Electron一行参数兼容已获单项许可并实现：完整受信程序/源码路径、原两个开关、用户/PID代际/握手保持。源码`a75d472d`的同一新包在[Ubuntu24/26终验41532885769](https://github.com/smilefufu/crabot/actions/runs/41532885769)通过初装、内核沙箱、已发布CLI14/15加合成数据接入及旧密码实际登录、21→22固定覆盖、真实源码GUI认证与独立启停。21→22是同源码版本号夹具；Ubuntu24截图首次超时原样重跑一次通过，根因未定位。22版DEB下载911471650字节，SHA256 `ee8274fabf5cadb0b04a8529a7a7605891db016ee4fab586c1b6261796cf2f18`。
- 含main界面的`50ec04e0`已在[41543135859](https://github.com/smilefufu/crabot/actions/runs/41543135859)完成新DEB构建、Ubuntu24实际初装/固定覆盖和源码冷启动；不代替当前新增CI修正后的完整包验收。Web481项/类型检查、CLI编译通过；Core/Admin/Agent/迁移权限组246项通过、1项跳过。Admin全量既有2项静态失败曾在独立main复现；两个发布载荷专用入口未用其打包Python runner验收，不算全仓通过。
- CI修正：补齐SDK/Native构建顺序和普通CLI归档中的必需SDK、Native及Windows Slack辅助件，组装时实际加载Native；等价替换7处ES2020不支持的at调用；Intel程序组30分钟实际被截断，依实测仅改45分钟后，[534项完整执行](https://github.com/smilefufu/crabot/actions/runs/41557551709/job/125660013217)：505通过、29平台跳过，测试32.1分钟；其余平台30分钟预算不变，不改产品等待或断言。Windows原生记录确认两进程时钟差3ms导致5003ms被误判已过期：只删客户端重复跨时钟上限比较，原本机5秒timer、Admin端5秒challenge/15分钟签发及所有身份/nonce/代际校验保持。先红后绿回归通过；[Windows41550248594](https://github.com/smilefufu/crabot/actions/runs/41550248594)实际100次续接、SDK及HTTP/凭据/WS回归整体通过。
- Windows实际CLI归档在Admin首次迁移失败：当前脚本URL路径与计划的realpath直接比较，短路径/别名会误拒绝同一文件。新增同脚本别名入口的真实迁移回归先红后绿；仅对当前脚本同样做realpath，计划/状态/摘要/范围守卫保持，Admin权限94项、迁移54项通过，实际Windows定向通过，最终归档已越过迁移，重装另失败于验收父进程持有目标Native DLL：[真实凭据模块诊断](https://github.com/smilefufu/crabot/actions/runs/41562448296)确认在场写入者导致EPERM、退出后可删除。仅改验收预置密码为有限子进程，不改安装/启停规则，完整归档继续复验。Mac Electron边界组一次在取消下载后卡住，原始原因未定；本机无新增日志4轮完整组及[同Mac runner八轮32场景](https://github.com/smilefufu/crabot/actions/runs/41555578779)通过，不记原间歇问题已修复。
- `84b3ce6e`四平台Release完整通过，publish按PR条件跳过；Windows PS7/PS5.1的初装/启动、运行中拒绝、重装/CLI/UI升级、旧公开CLI修复、数据保留及坏校验和拒绝均通过。私有夹具清理实测52905/62742ms完整结束，确认原60秒CI硬上限会截断正常清理；仅Windows私有清理为300秒并保留有界诊断，Unix仍60秒，产品超时/断言不变。Foundation另确认[第三个进程为本模块conhost](https://github.com/smilefufu/crabot/actions/runs/41567303571)：测试改核对确切Node角色PID、只允许其Windows控制台后代，并原生验证全部捕获对象退出；未知成员仍拒绝，Admin/运行记录等断言保留，未改产品停服。29项本机及[真实Windows](https://github.com/smilefufu/crabot/actions/runs/41568241806)通过。
- Review复核：底层initializeDesktopManagement已有非空目录拒绝，实际调用确认旧CLI数据不会原地初始化管理标记；撤回此前相反定性。确认遗留是onDataSelected/configureProfile先于非空/重叠拒绝，可能留下desktop-profile目录；仅此副作用单独待办，不混入当前CI修正，不以review批准或CI通过宣称已处理。
- CI预算实测：Intel有限工作区组仅调35分钟后，`8146d713`同组22分34秒完整通过；Windows业务组45分钟曾截断已通过的28项恢复测试，仅该组合改75分钟后，`6714c85c`完整28项及后续真实Agent/Memory两项均通过。当前同提交四平台Release全部通过、publish跳过，Windows PS7/PS5.1的全部安装/升级断言为true。Intel头文件下载的外部超时保持原来源/哈希，仅原样重跑失败作业，四平台传输组通过。
- 新增Intel失败仍区分处理：冷恢复作业被GitHub25分钟硬上限取消，离线安装组已通过299项后被30分钟步骤上限截断；仅对应预算改35/45分钟。冷释放和真实Admin恢复的单项240秒上限也截断仍在推进的验证，Intel夹具对齐已有Windows的600秒测试/900秒自退出上限；产品超时和全部断言不变。隔离Intel释放计时完整通过约153秒，尚不足以单独解释原失败的更长耗时；完整新CI待验证。Electron原间歇卡顿仍未定因，四场景加50次无预置信号监听的原生检测通过仅作诊断；本轮只补等待点日志，不称已修复或改变取消/附件语义。
- Windows整组另发现主界面品牌已改CRABOT而拒绝提示断言仍用Crabot；只对齐该断言及卸载验收驱动的实际菜单名称，保留ENOENT/文件/日志及所有保护检查。原生Windows绑定9项和本机9项通过，卸载驱动仅做源码对齐，完整卸载验收仍以整组结果为准。
- Windows临时维护副本清理曾失败，新增安全阶段/错误号诊断，清理范围/guard/断言不变；[独立30次41550694054](https://github.com/smilefufu/crabot/actions/runs/41550694054)和`486078f9`[完整Windows维护组](https://github.com/smilefufu/crabot/actions/runs/41551345699/job/125639418794)通过，原始间歇失败根因仍未定位，不称已修复。Mac权限CI另复现好友刚显示时打开绑定框被晚到的表单初始化关闭；新增稳定先红后绿回归，将原初始化移到显示前完成，身份/权限/API保持。Native CI补建元数据测试所需Shared；Web482项、权限界面62项、Native本机99项通过/24项平台跳过，类型检查通过，当前完整CI继续核对。证据与范围见[Ubuntu验收记录](https://github.com/smilefufu/crabot-docs/blob/main/guides/desktop-ubuntu-acceptance.md)。

### Slack 频道远端历史（PR #230 已合并）

- 依据已确认 [Spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-11-02-slack-remote-history-design.md)，群 get_history 查询平台主聊天，包含入群前及未 @Bot 的消息；after/before 在 Slack Channel 内转为 start/end。查询不回填缓存或重新执行旧消息，DM／单条详情仍为缓存，完整 thread 不在本次范围内。
- 正式协议和[实施计划](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/plans/2026-11-02-slack-remote-history-implementation.md)已更新；公开／私有频道缺失先复现为 2 项失败，修复后 Slack 全模块 88 项通过、5 项因平台条件跳过，相关 Agent 工具 19 项通过；Slack 构建、Agent 类型检查通过。已验证 Agent→Channel 日期转换、完整性错误及无缓存／事件副作用。本机未配置 Slack 实例，尚未部署或完成真实 Windows Slack 验收。

### 桌面初版：Windows19验收通过，按用户许可合入main；暂不发版

- 11月2日用户反馈本版明显改善，明确许可合并推送；随后要求暂不发版。本次不创建发行标签或GitHub Release，不改本机源码部署、服务或真实数据。
- Windows19验收包来源`4b73d69e`，产品树与分支合并提交`25e98b51`一致。完整[Windows验收41385827811](https://github.com/smilefufu/crabot/actions/runs/41385827811)通过：源码冷启动、离线包/旧CLI v2026.10.14.1数据接入、真实EXE安装与Finish启动；三项独立可选诊断作业未运行，不计通过。EXE 559578880字节，SHA256 `7db9bd813cc4fa93e5ccfd801c686ecddebed401aa1d45b339c908a64ca0720d`。Windows Server CI不代替所有Win11真实业务验收。
- 已交付：安装器一次解包并标准覆盖固定GUI/Core及入口，数据准备移到GUI；数据复制最多8并发；Windows固定HTTP/HTTPS系统代理；精确自有进程启停。Slack内层PowerShell调用Node退出0却丢stdout/handoff的首次失败及闪窗已原生复现并修正，严格hook/窗口观察通过；真实远端Slack创建不以本地夹具代验。
- 按用户要求删除`intent.json`全部读写、历史扫描/阻断/复用；失败/取消收口自有CLI后清理整个临时会话，现有Admin完成回执继续负责实例幂等与授权。旧清理Promise失败不再永久阻断后续begin，Windows并发清理增加有界重试。PR #229最终review批准；Windows53项和官方CLI本地hooks通过，Mac Slack48项通过/5项平台跳过、Admin鉴权/回执/认主36项通过。远端App不自动删除，不宣称外部API原子回滚。
- 未完成范围保持可见：旧残留清理询问、完整卸载简化、Mac R3/R4、Ubuntu固定布局及其它冻结安装路径；旧Mac/Ubuntu真桌面资源按用户决定暂跳过。Mac仍为11版测试包。常规程序文件1855497860字节（不含用户数据和旧残留），500MB目标未实现。详见[安装路径清单](https://github.com/smilefufu/crabot-docs/blob/main/guides/installation-upgrade-paths.md)、[实施证据](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/plans/2026-10-30-windows-installation-feedback-fixes.md)与[体积审计](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/research/2026-11-01-desktop-size-audit.md)。
- 11月2日补做全平台终验，结论仍为**未全通过**。只在隔离CI分支补充测试/诊断，不改产品、部署或发布。[四平台GUI/首次设置窗口](https://github.com/smilefufu/crabot/actions/runs/41405754459)通过；这不等于所有首次授权对话框均已真人操作。
- Windows真实EXE初装、CLI14/15接入、旧GUI14覆盖19、Finish自动启动和原开始菜单重新打开、数据/密码保留及重复启停通过：[完整初装](https://github.com/smilefufu/crabot/actions/runs/41405060431)、[GUI14升级](https://github.com/smilefufu/crabot/actions/runs/41406539869)、[CLI15接入](https://github.com/smilefufu/crabot/actions/runs/41413007095)。Mac ARM普通App及CLI14/15接入通过，[真实已交付App11同位置覆盖19](https://github.com/smilefufu/crabot/actions/runs/41408359061)通过；[Intel](https://github.com/smilefufu/crabot/actions/runs/41408992500)同样通过，但普通App版本覆盖用同源19→测试版本夹具，不能冒充历史已交付Intel App升级。Mac原生接入确认对话框未实点；Intel新App就绪约31～33秒，未作性能验收。Mac R3/R4仍未完成：独立接入窗口和普通启动全量校验仍存在。
- 新dev流程的源码GUI/Core与release GUI/Core在Windows、Mac ARM/Intel、Linux均实际并行运行，数据/端口隔离、分别停止和重启通过；Linux证据在[41405225245已完成的共存步骤](https://github.com/smilefufu/crabot/actions/runs/41405225245)日志中，该整次作业后因旧CLI接入失败取消，不能记整次成功。新dev使用29000/13000，release使用19000/3000；既有源码生产部署不会自动搬端口。未验证并行真实模型任务。
- Ubuntu原始原生安装器初装失败`CRABOT_INSTALL_BROWSER_SANDBOX`：浏览器探针未指定共享Node，寻找已在瘦身时删除的Playwright私有Node。相同不可变包的原探针失败、共享Node驱动成功，且[仅给探针补环境路径的完整安装反事实检查](https://github.com/smilefufu/crabot/actions/runs/41412234314)通过；原始产品仍失败，不能算修复。旧CLI14→GUI另失败`CRABOT_MAINTENANCE_PENDING`，schema4停在verifying，未启动MM；具体底层原因尚未证实，CLI15及后续升级未通过。Ubuntu仍使用app/releases、releases及current-release.json，未落实固定目录覆盖。GNOME Wayland/图形polkit、完整卸载与真实Win11用户环境不以CI代验。

### 主控常驻职责与指南生命周期（PR #228 已合并）

- 依据已确认 [Spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-10-29-manager-core-guidance-lifecycle-design.md)，将普通沟通、委托、Worker 反馈判断和验收交付规则归并常驻；取消 `manager.worker-events` 独立目录与事件注入。语音、群聊/独立请求、系统线程及每日反思边界不变。
- 完整指南按普通历史保留，自动提供根据当前完整正文去重，包含带时间戳的手动工具回包；正常压缩后缺失再补供，当前自省必需流程沿既有控制上下文保护。旧检查点只按原临时 ID 清理，短唤醒提示仍按原生命周期收口。
- 旧实现先复现 5 项失败；四适配器最终 wire 的内容块前缀、跨回合/同轮复用、正常压缩、新旧检查点及失败重投回归通过。验证明细及已复现的基线失败见[实施计划](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/plans/2026-10-29-manager-core-guidance-lifecycle-implementation.md)。无配置/持久化迁移，未改评测、Provider/sub2api 或部署；结构验证不代表模型行为或缓存收益。

### 渠道实例名大写误拒绝：bug 修复完成，未部署

- 允许 `AI客服bot` 等大小写 ASCII 混合名称，保留输入；创建、OpenClaw 导入和 MM 动态注册按 NFC 后的小写比较键查重，不新增大小写别名解析。
- 原生备份完全同 id 沿用 skip/overwrite；仅大小写不同的 id 在 skip 时跳过、overwrite 时拒绝且不写实例/配置，避免隐式改名破坏引用。存量数据不迁移，其余字符/长度限制不变。正式命名协议、MM 冲突说明和旧设计记录已同步修订。
- Follow-up：新大写实例跨实例迁移时，若其渠道记录因大小写冲突被 skip，同一备份中的关联好友/会话引用仍按原 id 导入；当前不增加别名或自动合并身份，关联导入的依赖检查另行处理。
- 旧实现先复现 14 项失败；修复后 Shared 7、Admin 152、Core 61、Web 21 项相关回归共 241 项通过，Shared 构建、Admin/Core 类型检查和 Web 生产构建通过。完整 diff 已复核；按用户要求走 PR，未重启或部署运行实例，未执行真实飞书授权。

### Slack 本地授权向导：实现完成，PR 验证中

- 依据已确认 [spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-10-28-slack-local-cli-onboarding-design.md) 和已发布正式协议，增加 Admin 的本地 CLI 自动建 App/凭据交接、一次性验证码输入；2026-10-29按用户原要求修正为自动认主（见上），不改消息/群权限/thread 规则。
- 官方 CLI 4.11.0 四发布目标载荷均实际下载并与独立 SHA-256 核对；运行期不依赖 CLI，授权进程、私有材料与失败重试按会话收口。进度和验收边界见[实施计划](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/plans/2026-10-28-slack-local-cli-onboarding-implementation.md)。不部署或调用付费模型。
- 按已确认的 [CI 拆分设计](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-10-28-slack-ci-separation-design.md)，Slack 四平台原生 hooks/回归与完整发行验收分开；保留原 Release 触发和自动合并门禁。CLI 冒烟保留阶段日志及 5 分钟命令预算；Windows 控制台启动修正与隐藏行为正在按桌面反馈复验，继续用内存管道、无需用户操作控制台，最新四平台结果以实际检查为准。

### Slack Channel 首版：实现及四平台发布验证完成

- Socket Mode 支持 DM/公开群/私有群、默认 true 且可热更新的 @过滤；thread 仅存关系，发送到原会话主界面。沿用现有 Session、Admin 鉴权与 Agent 普通消息入口；固定 Linux 资源只修地址，版本/架构/哈希不变。
- macOS arm64 真实 workspace 已验证官方 CLI 自动创建/安装、CLI 退出后的独立 DM 收发和新进程恢复同一 Session/历史再收发；群聊、完整 Admin 向导/身份绑定及 Agent 消费仍须分别验收，未部署。详见[真实验证记录](https://github.com/smilefufu/crabot-docs/blob/main/research/2026-10-28-slack-cli-local-onboarding-verification.md)。

### 飞书历史回填错误提示：局部修复完成，未部署

- 历史列表和单条读取遇到 SDK HTTP 错误时，提示保留飞书业务 code、原始 msg 和可用的 log_id；明确权限错误补充应用身份、消息读取及群消息权限检查。无飞书错误体的网络异常保持原样，不改 RPC 错误码、回填分页或权限判定。
- 旧实现先复现 4 项失败；修复后飞书全量 285 项、群工作台 Web 4 项及飞书构建通过。覆盖 SDK → 回填 → RPC 序列化和真实 API 客户端 → 页面通知，验证失败不写消息、可再次重试且认证请求头不进入错误回包。私有部署具体根因仍需其业务错误码核对，尚未部署。

### Channel 停止误报与删除失败丢配置：局部修复完成，未部署

- 停止接口仍返回 running/starting/stopping 时，页面提示正在等待退出；只有 stopped 才报停止成功，error/unknown 不报成功。渠道列表每 2 秒刷新实际状态，停止完成后自动显示删除入口；不覆盖配置编辑内容，离开页面清理轮询。
- 删除沿用 MM 的先停止、后注销流程；停止/注销失败时返回错误并保留实例和配置。仅 MM 明确返回定义 NOT_FOUND 时允许清理遗留配置，避免吞错后留下仍运行但无配置的渠道。不改 MM 生命周期、停止超时或持久化格式。
- 旧实现先复现 3 项失败；修复后 Admin 33 项、Web 全量 372 项通过（共 405 项），Admin 类型检查、Web 类型检查及生产构建通过。页面回归覆盖等待真实停止、出现删除入口和删除后移除列表项；未操作真实渠道、未部署，现场具体实例现象仍待用户补充核对。
- 补齐删除残留：按用户明确的删除预期，停止/注销确认后先清理 `channels/<id>` 和实例配置，再移除在册记录；清理失败保留记录可重试，拒绝越界路径，不跟随实例目录符号链接删除目标。旧实现复现 7 项失败；修复后 ChannelManager 32 项及 Admin 类型检查通过，覆盖同名/大小写变体重建、清理失败重试、相邻目录保护。删除约定已补入模块协议，未清理真实数据或部署。

### WorkBuddy 三题校准完成：有效样本85.88分，历史失败保留

- Code复用原100分，Web80、Office77.63（规则68.05/LLM100按原始70/30合分）；有效覆盖3/3、full-pass1/3。原始metrics的有效批次85.88，全历史7次试验52.94；不宣称200题综合能力。
- Provider真实SSE过载完整EOF仍缺usage已取证；修复评测提前cancel/停机，原生下一次重试成功并完成Office。另修复评分收集把综合分覆盖为规则分的问题；原始判定零模型恢复，未改rubric或重跑Code。
- 总计已知1,978,930 token，另3次未知共预留30M，同属120M；全部收费结束，未扩量。15项Node及1项Python无费用回归通过。详见 `crabot-agent/eval/workbuddy/RESULTS.md`；粗估30题约18.84M已知用量，全200题约122.44M，当前不自动续跑。

### LLM 连接恢复通知降噪：局部修复完成，未部署

- 本次 LLM 调用前 30 秒仅自动重试，之后在下一次连接失败时简短提示“模型连接暂时不稳定，正在自动重试。”；保留 5 分钟通知冷却。Admin trace 与日志继续记录每次错误详情，最终失败告知不受静默门槛或恢复提示冷却影响。
- 旧实现先复现 3 项失败；修复后 6 项通知/交付回归、103 项 Engine/Gemini/重试测试及 Agent 构建通过。扩大检查 173 项通过、7 项 Worker 权限/记忆夹具失败，7 项均在未修改 origin/main 独立复现；本次不混改。未改重试策略、未调用真实模型或重启实例。

### Gemini 空响应重试：局部修复完成，未部署

- 真实近似重放捕获 HTTP 200 的空文本/签名 SSE，缺少 finishReason；修正其错误分类，沿用既有普通有限重试，不再误入持续连接恢复。有效输出后截断、网络错误、取消和模型切换保持原处理，不制造成功终态。
- 真实捕获响应经修复产物离线重放通过；新增回归在旧实现失败 4 项，修复后相关 7 文件 202 项与 Agent 构建通过。额外 callNonStreaming 旧夹具仍有基线失败，未计为全套通过、不混改；本轮没有增加真实模型请求或现场升级。共享 AGENTS/CLAUDE 规则已澄清：产品语义变更须 spec，纠正既有实现的局部 bug 走轻量修复。

### Gemini 未加载工具恢复：已本机部署，现场业务待观察

- 按已确认 [spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-10-24-gemini-unloaded-tool-recovery-design.md)，将有工具声明时完整的未知调用交给 Engine，返回 TOOL_NOT_LOADED/TOOL_UNAVAILABLE；不自动加载或执行，同批加载下一轮才可用。无工具、格式错误、不完整参数及重复 id 仍拒绝，签名与错误结果原位配对。
- 同网关/模型的近似重放已首次复现 fetch_image 未加载错误（124062 输入/65 输出 tokens）；实现阶段回归只用脱敏合成 SSE，无额外生成。新增回归先在旧实现复现 5 项失败，最小修复后 Gemini、历史、Engine 编排和 Manager 目录 5 文件回归及 Agent 构建通过。

- 2026-10-25按用户要求将本机从08352c3e升级至main代码2b4d5db6，包含语音播放启动与空回复交付保留修复。实例运行期间完整准备约70.40秒、产物2.05GB、迁移0模块/0备份字节；独立工作树Agent190/Voice45项全部通过。统一升级切换及后台启动约60.72秒，随后8模块/3端点均健康，新PID与9项实际产物哈希、HTTP页面一致；准备和测试期间旧PID保持。本次未调用付费模型或更改手机、声纹及服务配置；现场模型/真人语音验收独立保留。证据位于本任务crabot-main-deploy-20261025的prepared-summary、switch-result及verification记录。

### Gemini 原生兼容：实现与真实网关验证通过，本机代码已升级

- 按已确认 [spec](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-10-23-gemini-native-compatibility-design.md) 实现原生 GeminiAdapter：流式文本、图片输入、函数调用/结果、thoughtSignature 原位历史与 Manager/builtin 存储恢复、思考映射及用量。Admin 改为原生目录/预检，手动 Gemini 可同步模型；30 秒有界操作，分页失败或空目录保留旧值。
- Shared 152、Admin 63、Web 4 项及 Agent 相关回归通过，相关构建与完整 diff review 已完成；原生选择/流解析先在旧实现复现两项失败。保留既有三种适配器和默认引用，按 code-simplifier 简化本次分支后重验。旧 OpenAI 随机约 5 秒退避偶尔撞到默认 5 秒测试上限，扩大验证使用 10 秒测试预算，不改生产恢复或超时。
- Node 22.22.3 加载 worktree 实际产物，对 gemini-4-argon-low 共四次生成全部 HTTP 200：完整短答、一次纯测试工具的两轮签名往返、合成图片识别 Green；工具只执行一次，真实响应保存再加载后投影相等。用量共 2603 输入/68 输出；证据 `/private/tmp/crabot-gemini-native-acceptance-20261023/summary.json`。原生目录解析得 33 个聊天型号，包含 gemini-4-argon，未逐型号生成验证。
- 2026-10-24按用户要求，本机正式实例已升级到main代码08352c3e；实际新进程、关键产物和Web页面已核验。本轮未启用供应商或修改默认引用；供应商启用、目录同步与现场真实回合仍需单独核对，不以代码部署代替模型验收。

### 执行器前置检查：最小提示词已完成真实输入重放

- 2026-10-22：按用户确认，仅将执行器前置检查条款替换为“运行项目已有功能不自动触发开发接手流程；按当前任务实际要改变的对象选择步骤，只补齐下一步实际缺少的依据。”其余早期候选保留为实验记录。真实输入单步旧版 Git 检查 2/3、新版 0/3；补齐夹具后，两个完整上下文旧/新各两次续跑全部完成，无重复发放、错误归属或成功后无关源码检查。正常信息补齐不计浪费；后续阶段主要证明未见退化，不代表普遍成本下降。8 条多步样本累计 72 次请求，未因预算或输出上限截断；本机证据位于本任务 real-precheck-replay-20261022/continuation-repair-20261022，部署另行核实。
- 已有Glob/Grep搜索修复及首轮提示词在main；原“主控交接1→3”漏计旧版扫描和重复读取，统一为4→3，仅一对，撤回以此证明退步的结论。原记录保留，不再将旧模拟器聚合作为验收依据。
- 评测器移除虚拟Shell/Git/Skill回包，复用断网、无宿主挂载的Docker夹具执行实际产品工具；真实Git/保存状态独立核验。6项隔离回归、130项产品定向、Agent类型检查通过；累计授权64条/512请求，实用64条/451请求，公平重测未因预算耗尽或token截断中止。
- 公平重测20条，19完成、1条连续502中断；九组完整配对Worker工具39→39、成功模型响应56→47，仍有业务续办新增Git/目录检查、主控交接后广搜/读取部署历史的反例。67次502全部发生新版，原因未定；不把传输错误当模型失败，也不忽略该条件差异推断成本下降。[复核结果](crabot-agent/eval/prework/results-handoff-2026-10-20.json)。
- 上一轮追加提示词候选未合入产品或部署，仅保留隔离分支/证据；上一轮仅交付评测器修复及结论更正。原交接明确要求读规则，相关重读不全算执行器加码；归因四格不完整、每场景各一次，不能宣称稳定因果或线上收益。

### 语音：wire9已部署，按优先级收口验收

- 2026-11-02继续自然轮次后端入口隔离：复现并修复取消后仍等待旧接纳/查询、准备期间旧turn_ready及同批PCM/取消清空新输入；按确切连接/准备对象处理，已接纳任务仍留原持久收件箱。Channel55项、Shared原语音/音频17项及两模块编译通过，30轮取消保留60条消息/180次分段ASR；同一修正前台心跳夹具在固定旧main两条同批回归均失败。兼容wire9，未改模型/提示词/协议或现场；[验证证据](crabot-channel-voice/verification/2026-11-02-ingress-isolation.json)。自然输入、中文判停和真机声学仍未验收，整组wire10未发布到产品。

- 2026-11-02安卓自然输入隔离接线继续收口：真实时钟/游标保留已播历史及未播尾部，暂停持续APM，WebRTC候选＋原Silero确认，原采音仍供身份/上传；确认仅取消旧语音消费，不取消Worker。现95项JVM（含30轮插话、原60轮待机与3项恢复边界）、9组27150块产品Kotlin/JNI公开差分及三类APK构建通过。[独立音频探针](https://github.com/smilefufu/crabot-voice-android/blob/main/docs/verification/2026-11-02-isolated-audio-probe.md)包名隔离、仅麦克风权限、无网络/配对/身份存储，用户按钮采音，每项最多12秒，结果不超时消失；未安装或连接ADB。Namo两版及Easy Turn固定集均不通过，原失败与解析审计全保留，未选端点/调参；[模型结论](https://github.com/smilefufu/crabot-voice-android/blob/main/docs/research/2026-10-27-natural-turn-taking/README.md)。默认仍wire9，现场/提示词/协议不变；下一步仅按明确授权做硬件时钟、真实回声和一次开口专项，不冒充中文思考停顿或完整对话已验收。中文EOT、原向量兼容及wire10联合仍待完成；[实施计划](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/plans/2026-10-27-natural-voice-turn-taking-implementation.md)。

- Android 0.8.1/code18 已保留数据升级并直推 main（4d11bef）：恢复原“一次开启、多轮待机”，修复接话到期重复开麦及通知跨过接话期限后退出待机两条路径；旧实现两项回归失败，修复后30项JVM、4项隔离控制器及1项方向检查通过。首页/分组设置/既有FuFu记录已真机核对；安装与测试阶段即时密文摘要一致，正常重连的目录同步仍按原逻辑重加密。真人连续唤醒/接话验收待补，声纹规则和后台部署不变；[验证记录](https://github.com/smilefufu/crabot-voice-android/blob/main/docs/verification/2026-10-24-persistent-standby-and-home.md)。
- 用户已确认后端/安卓配套设计及一处提示词文字；正式 Voice v0.9.0/wire9 先行发布。不增加通用 SSML 或新模型配置，普通 voice_reply 按需完整回答，宿主自动断句、单个 TTS 请求加一个预取，按实际播放游标保持最多一秒在途音频。
- 原回答总字数、20/25/30秒累计播放限制已从普通输出移除；原60秒仅限制首次接纳，已接纳回应保持原请求/epoch，按首音频、合成、消费和收尾阶段检测卡住。reply_end 短返回与实际完成分离；只有真实全播才记 completed，取消和未知不自动重播。登记引导继续使用原有限预算。
- Agent/Channel 新写交付 v3/回执 v2，旧记录保留验证；Android0.8.0/code17 使用 Long 计数、同一 AudioTrack、进度反馈和有限 journal 校验备份迁移。Shared/Channel/Agent/Admin/Core 编译、定向回归及两种 APK 构建通过；三分钟虚拟播放保持在途≤24000样本。真实模型短答、649字长故事和工具前单次接单通过；首可播文字约3.37/2.43/2.58秒，不含ASR/TTS/手机播放。
- 当前Kokoro真实API分40段生成175.75秒音频，实时速率替身完整消费，首PCM约265毫秒、峰值24000在途样本、额外缓冲空档0。OnePlus7Pro实际单播放器181.094秒测试通过，完整消费4344000样本，gap_count/gap_ms均0；不采音、不接触配对或声音数据，仍不是整链真人听感/首声验收。
- 10月19日联合部署代码132d696a、Android210a251（0.8.0/code17/wire9），原Node22下122项定向回归、前端8项/类型检查/生产打包通过。完整在线准备核验约2.07GB产品，数据迁移备份0字节，未扫描任务工作区；8模块均已恢复，Telegram一次局部重试后正常。APK签名相同，加密配对/声音文件覆盖安装前后摘要一致，首页已连接且麦克风关闭。真人停止及50轮首声仍待验收；见[脱敏证据](crabot-agent/eval/shared-requests/evidence-2026-10-19-continuous-playback.json)与[实施计划](crabot-docs/superpowers/plans/2026-10-19-continuous-long-voice-playback-implementation.md)。
- 2026-10-24同步main08352c3e到本语音分支及本机源码安装；原Node22在线完整准备约79.17秒、产品2.05GB，迁移预检0模块/0备份字节。251项定向检查通过（适配器重试用例5秒期限不足，按15秒测试期限复测通过，产品超时未改）；统一升级入口约61.67秒完成，8模块和3端点健康、8项关键产物哈希及实际进程目录/Web页面一致，语音共端口WS握手通过。未操作ADB/APK、声纹或外部音频服务；播放启动修订仍待确认，未计真人体验验收。
- 真人故事回答完整播出112.75秒/2706000样本，端侧gap_count/gap_ms均0，后台实际completed且样本一致；用户听感首声4–5秒，同机单调计时实为7104毫秒。10月20日两轮首声4.274/4.596秒，仍需优化及50轮验收。
- 声纹历史漏认：按用户2026-10-22要求记为**待复现**。现有登记/模型/保存/算分核查及后续对照均未复现，根因未定、没有算法修复；临时观察已停止，原0.8.0产品APK恢复，配对/声音/阈值不变，不再重复请用户朗读。完整历史见[调查记录](https://github.com/smilefufu/crabot-voice-android/blob/main/docs/research/2026-10-20-speaker-identification-investigation.md)。
- 2026-10-22独立检查：最近三轮正确tag但播放unknown；固定短句复现本机TTS缺少原音色文件、HTTP200后断流。仅恢复原固定版本522320字节音色并核验SHA-256，4次公开短句验证成功，其中产品适配器270ms/104400有效样本；未重启Crabot/ADB或修改配置。外部服务冷启动依赖仍需稳定部署；两轮各5次流内overload重试（映射502）另记，不能把TTS恢复当作首声达标。
- 本轮Agent71、Channel40、Admin75、Shared28、Android JVM30项共244项通过；新增真机静音PCM停止/旧帧拒绝/下一播放检查1项通过，真实terminal.enc摘要不变，只装测试APK。用户按钮整链体验仍待验收。当前清单：[功能与剩余验收](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/plans/2026-10-22-voice-remaining-acceptance.md)，P0交付与服务稳定→P1首声/异步生命周期/全语音管理→P2环境与多人覆盖；先独立检查，再集中安排有明确判据的真人环节。
- 后续独立推进：已按原清单恢复62个依赖和所选ASR/TTS全部模型至持久副本（约1.11GiB），SHA及包兼容均通过；两组件各两次新进程/各两条公开请求通过，TTS首请求3402/846ms、热请求150/127ms，ASR61–71ms。仅随机端口副本，旧17781/17782仍在、配置和Crabot/ADB不动；不把副本就绪称作现场已切换。
- 用户2026-10-24确认[播放启动修订](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/specs/2026-10-22-voice-playback-start-lifecycle-design.md)，正式协议先行同步。隔离分支实现首个非空白正文再预留，ready及必要持久准备后立即start；失败释放本次播放，真实started/completed、wire9及原预算保持。新增回归先在旧实现复现10项失败，整理后Agent99/Channel45项、Shared/Agent/Channel编译通过；真实RPC/WS覆盖3.4秒TTS、原结果绑定、空头重试与发送/存储/不完整WAV失败。[验证记录](crabot-agent/eval/shared-requests/evidence-2026-10-24-playback-start.json)。原0.8.0兼容项已有证据；2026-10-25已随main2b4d5db6部署到本机，APK与提示词本轮未改，真人体验与50轮首声仍未验收。
- 计时口径核对：first_chunk含元消息，流处理总长含消费者/播放等待；流内错误映射502不证明外层HTTP502。trace_id去重后5个语音回合/19次尝试、14次overload重试，相同时段无其他Manager同配置样本，不能借其他时段成功推定因果。无本轮付费模型调用，50轮首声未验收。
- 升级恢复耗时超过预估：Admin退出至新进程约38秒、Voice约63秒；旧Agent退出等待约30秒，另有模块恢复时间。后续独立核对退出等待和启动阶段，不放宽当前恢复/交付语义、不与播放方案混改。额外Engine全集未完成，退避夹具expected 3 to be 5已在未改main复现，不计通过。

### 统一升级与迁移减重：副本验证完成，PR 审查中

- 用户要求解决通用升级成本，不能仅为语音做特例。已核实整模块复制、Memory重复备份、启动兜底与升级入口备份不一致，以及停机后准备过多；[修订稿](crabot-docs/superpowers/specs/2026-10-18-scoped-upgrade-migrations-design.md)提出按实际受影响范围备份、共同入口和提前准备，不引入热迁移/双写服务。
- 正式 MM/Agent/Memory/Desktop 协议已先行同步。隔离分支实现范围备份、共享请求 v2/旧 v1 兼容、Memory 整链单份恢复材料与 CLI/Web/start/MM 共同入口；准备构建与运行产品分离，CLI 不自动停机，restart 先预检。升级库97项、Memory真实数据库/WAL与版本链10项、Core配置/切换22项、Agent请求/投递/门禁44项、安装/依赖/标记兼容65项通过（2026-10-19合计238项定向检查）。Node22完整构建/准备约69–74秒，临时安装已有旧产物时切换约1.14秒，Python重定位、CLI与Node依赖解析通过；未启动真实业务。
- 副本计量：既有1435文件演练快照中21份旧台账，备份9,884,819字节、迁移约2.02秒；增加200GiB无关稀疏工作区/历史后实际IO不变、约2.00秒，禁止命名空间访问为0。63份合成台账约5.65秒；ready检查约3毫秒，无业务枚举/备份。冷准备曾因浏览器下载失败，临时安装未切换；完整通过证据使用目标核验的固定资源缓存，不代表冷网络或所有原生平台已验收。
- 用户2026-10-19确认两处恢复修订，已先更新spec/MM协议：完整核验rolled_back后，修复版在锁下复核并原子归档旧事务，再建新尝试；未知写入继续拒绝。显式依赖准备成功、输入未变后才更新/清除可重定位标记，失败保留；dev同步成功同规则，过期启动仍拒绝。新增13项恢复、15项标记回归及238项相关复测通过，等待最新CI和复审。
- 后续独立评估升级准备产物/旧代码保留策略（只清理已证明可淘汰的材料）、安装根为挂载点时跨设备切换、运行中预览数据变动时的提示与重试；不据理论风险扩大本次实现或自动删除旧备份。
- 准备和测试期间原本机实例保持运行，未执行现场迁移、启停或安装APK。用户2026-10-19已明确授权本轮在CI和审查通过后本机升级及重启；操作前报告实际影响与预计时长，不重复请求已有授权。实现和验证记录见[实施计划](crabot-docs/superpowers/plans/2026-10-18-scoped-upgrade-migrations-implementation.md)。

### 任务工作区管理：独立 follow-up

- 用户要求在Web和GUI中查看任务目录及空间占用，识别可清理内容并进行受控清理，避免任务产物长期占用上百GB；不默认删除仍在使用的目录或业务成果。
- 支持在界面设置任务工作区根目录，允许独立磁盘/目录，不能要求一直放在`.crabot/data`内。当前已有`WORKER_WORKSPACES_DIR`环境变量覆盖，缺少产品化管理入口；后续独立设计需处理原任务路径、归属授权及既有目录兼容。
- 本次仅记录待办，不迁移/清理任务工作区，不并入升级减重实现。

### 任务默认目录文件授权：独立修复待审查

- 按已确认 [spec](crabot-docs/superpowers/specs/2026-10-17-managed-workspace-default-file-access-design.md) 从 main 独立实现：保留 file_io 总开关，宿主核验 ledger/context 归属及受管真实根后允许任务自有默认目录读写，storage 只限制额外目录；不带入未发布的共享请求/语音协议组。
- 修复 Worker/child 文件工具与主控项目读取、HTML 附件上传，准备/续办沿同一文件边界；file_io=false 不读取规则或 Git，原有派发与生命周期保持。未知归属、坏快照、其他任务及软链接逃逸拒绝，准备失败释放连接/fence，不删除产物或重放业务。
- 定向 Agent 569 项、Web 37 项通过（5 项 tmux 用例沿原条件跳过）；Shared/Agent 编译和 Web 生产构建通过。macOS 临时路径与旧项目授权夹具的四项原有失败已在未改 main 复现，相关夹具按当前授权入口校准；Web 隔离依赖使用等价 ESM matcher setup。
- 配置和原快照不改写；有效旧任务在 storage=null 或额外目录只读时，自有默认根升级后可写。权限 UI/能力说明同步额外目录含义；原生 CLI 仍需完整主机授权。验证及边界见 [独立实施计划](crabot-docs/superpowers/plans/2026-10-17-managed-workspace-main-fix.md)。本轮不部署、不改现场权限，不代表目标 Linux 或真实渠道/模型验收。

### 普通渠道发送：能力预检沿用有界瞬态重试

- PR #206 review 第3项已复核为真实回归：Channel 短暂重启时，get_capabilities 原位于发送重试外，导致普通渠道直接失败。只为该只读预检复用现有瞬态重试，不缓存能力、不改变 Voice 标签拒绝或发送后状态。
- 三项回归先失败后通过，相关发送/私发/ask_human/目标观察28项与Agent构建通过；预检最多3次，永久错误立即返回，未确认能力前不发送。源码修复不代表已替换现场部署。

### 语音所有者、请求授权与全语音管理：已实现并随wire9部署

- 整组设计及精确提示词均已确认；所有者激活、请求级授权/插话隔离、异步任务反馈、按需voice工具已接通并随wire9联合部署。原Master请求固定授权上限及当前授权；不扩大常驻工具列表，非语音/共享主控/Worker不暴露管理工具。
- 三段引导以真实读句completed后才采样，样本不经ASR/Agent；候选加密保存、Admin持久提交联系人/好友、目录确认后才完成。重录失败保旧，改名/撤销保稳定身份、好友和历史，私发内容不进共享音箱。真实模型首次添加/重录各只操作一次，仅接单和完成两段，无重复播报，见[证据](crabot-agent/eval/shared-requests/evidence-2026-10-17-guided-management.json)。
- 当时整组准备、失败对照及10月18日中止升级保留在[历史准备记录](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/plans/2026-10-17-voice-joint-upgrade-readiness.md)；当前部署和待验收以本页顶部及[当前清单](https://github.com/smilefufu/crabot-docs/blob/main/superpowers/plans/2026-10-22-voice-remaining-acceptance.md)为准。真实首次添加/重录、静音/离线恢复和多人场景尚未整体验收，不以模型或模拟器通过代替。

### crabot check 运行状态误报：已修复

- MM/Admin RPC 的 health 使用 POST，Admin RPC 端口从 MM 的 list_modules 查询 exact admin-web，Web health 保留 GET；查不到端口时明确显示不可用，不再猜测 19001。保留端口偏移及 HTTP/连接失败诊断，不改服务运行行为。
- 新增 6 个回归在旧脚本全部复现失败；修复后连同既有 MM 探针共 16 项通过。未重启现场服务，本次修复提交 main，发行包仍为 v2026.10.15.1。

### 国内依赖源优先：已发布

- 按已确认 [Spec](crabot-docs/superpowers/specs/2026-10-14-domestic-dependency-download-design.md) 完成 install/reinstall 与 CLI/UI/source upgrade 的国内源探测、源故障最多一次官方回退和共用预算。Node 包优先 npmmirror，Python 包/构建依赖优先阿里云，uv/standalone Python 优先可用科大镜像；固定版本、锁/hash、Corepack 签名、TLS 与真实 I/O 错误保持。
- Memory 在原锁 hash 清单下完成私有 venv 准备及 frozen/offline 审计；已有/显式 Python、uv 下载策略、解释器偏好、离线限制和代理/CA 保持，不修改全局源或私有凭据。无可用解释器、无显式版本且允许下载时独立获取 CPython 3.12.12；标准生产 Memory 排除 dev，Python 子进程使用 UTF-8。
- [v2026.10.15.1](https://github.com/smilefufu/crabot/releases/tag/v2026.10.15.1) 的四个最终发行包已通过 [正式原生门禁](https://github.com/smilefufu/crabot/actions/runs/38681362533)：Intel/ARM Mac、Linux x64、Windows x64，包含实际 Admin Web/RPC、Agent/Memory RPC 启停、重装、CLI/UI/source 升级、旧包恢复和坏摘要拒绝。Windows 覆盖 PS5.1/7、Python 3.11、中文路径；Linux 另覆盖无 Python/编译器的 Ubuntu 24.04、Debian 12/13 及 system mode 两普通 UID。四包/四摘要已公开核验，latest 指向新版。
- 本机阻断官方来源的冷缓存实验确认实际 Corepack/pnpm/Node 包、SQLite/sharp 和 Memory 从国内源获取；47 项定向、36 项升级器、8 项模块入口与 uv 0.13/0.10.4 配置保留验证通过。Windows Server CI 不代表 Win11/FlClash 现场验收；Crabot/GitHub 分发可达性仍独立，未修改生产数据或进程。

### 桌面控制首次设置：实现完成，等待 PR 审查与原生验收

- 按用户确认的 [Spec](crabot-docs/superpowers/specs/2026-10-13-computer-use-setup-experience-design.md) 和先行发布的 Admin/Agent 协议，实现系统设置入口、具体权限诊断、系统授权引导、自动复检、真实截图验证与 computer-use 局部装配；MCP 标准项链接同一面板。正常流程无需终端、手动找 App 或重启 Agent。
- 人类 Admin JWT 才可开始设置；GET 不申请授权/截图，不接管默认 daemon。180 秒、重复点击、陈旧取消、退出与迟到结果均有界收口；Worker 权限快照、其它 MCP 连接、unknown 隔离和不重放保持。Windows/Linux 使用同一实例内的临时只读宿主观察，截图不进入模型或历史。
- Shared/Agent/Admin/MCP/Web 编译与定向回归、真实 helper 子进程清理及浏览器 fixture 通过。本机签名 App 只读探针两项授权均为 true；未重置权限。Agent 既有 runtime-config-invalidation 两项失败已在未修改的 d9c3908d 复现；未授权 macOS 账户、其它原生平台和模型业务验收仍待补。本次尚未合并或部署。

### 跨平台安装与升级兼容：已发布

- Windows 现场 Node 引导在整目录 `Move-Item` 报 Access denied；改为复制已校验的完整载荷，保留隐藏文件，真实读写失败仍拒绝且清理不完整工具目录。原生 PS5.1/PS7 使用真实进程占用目录复现旧代码失败，新代码安装通过；独占不可读文件的失败清理及私有 Node/npm/launcher 回归通过。[原生 CI](https://github.com/smilefufu/crabot/actions/runs/38527589428) 两种 PowerShell 另以真实 Node 22.12 引导私有 Node，安装公开 v2026.10.14.1 ZIP 并各验收三次 Admin Web/RPC、Agent/Memory RPC 启动、退出、重装和 CLI/UI 升级。此修复更新 main 安装器，发行包代码不变；现场具体占用进程尚未确认。
- [v2026.10.14.1](https://github.com/smilefufu/crabot/releases/tag/v2026.10.14.1) 已公开，Intel Mac、Apple Silicon、Linux x64 和 Windows x64 的四包/四摘要完整，SHA 与 GitHub 资产 digest 一致，下载均返回 200，latest 指向新版；按已确认[spec](crabot-docs/superpowers/specs/2026-10-13-cross-platform-installation-design.md)完成，本轮不新增 Linux/Windows ARM64。
- 修复 Windows Admin/MM 目录 fsync 与停机后 Memory 孤儿锁文件；保留文件刷盘、原子替换、真实 I/O 错误和进程身份查询。安装器补齐 Node/Corepack、uv、Git Bash/WSL、PS5/PS7、中文路径、macOS 摘要/Bash PATH、完整目标代际校验和 CLI/UI 升级；失败不误报成功，保留实例数据/自定义 launcher。
- [正式 tag CI](https://github.com/smilefufu/crabot/actions/runs/38439450330) 四平台全部通过；Windows PS5.1/PS7 从最终 ZIP 各跑 11 项持久化回归与三次 Admin Web/RPC、Agent/Memory RPC 启动，并验证停机、重装、CLI/UI 升级、公开旧包恢复、坏摘要拒绝及源码安装。Linux 另验收 Ubuntu 22.04/24.04、Debian 12/13 和两普通 UID system mode。本地 36 项升级器回归通过；Windows Server CI 不替代 Win11 实机/桌面/真实模型验收，用户截图 Mac 的之前安装修复已获现场确认。未重启生产或调用 LLM。

### Computer-use Cua Driver：候选实现完成，原生与模型验收待补

- 按已确认 [spec](crabot-docs/superpowers/specs/2026-10-12-computer-use-cua-driver-design.md) 和先行发布的协议，锁定 `cua-driver-rs-v0.34.1`（prerelease）；标准 builtin 提供 19 项原生方法与 `perform_actions`，不使用 main 的 run_steps/run_script/since。
- Agent 统一宿主、可信 Manager/builtin 上下文和 CLI incarnation 执行环境；凭据/端点不落入任务 MCP 配置，按现有权限与有效化身检查。引用隔离、忙碌即时返回、16 步/60 秒整批校验、取消/unknown 隔离、不重放、终态 session 清理及旧受管 stdio 退出已实现。Driver 截图默认 1024，保留原生坐标与结果，条件 guidance 正文沿用确认稿。
- 三模块编译、340 项 Agent 定向回归、215 项 CLI/builtin/Manager 回归、17 项 MCP/桥接、注册表保持和坏 hash/准备清理验证通过；其中 CLI 环境需要真实 CLI 的 85 项被环境跳过。全量 Agent 在单核持续满载 33 分钟仍无报告后中止，未定位原因，不算通过；已有核心提示词 354/350 长度断言在 base 同样不满足，本次未改正文。
- PR #209 的隔离恢复风险已按确认方案修复：旧 Driver 退出确认后由新的发现/观察重建；同一桥接/可信凭据保留，原生 session/ref 全清，每调用方新观察后才允许输入。重连失败、取消、超时/shutdown 清理迟到运行时，不恢复任务或重放动作；就绪与桥接存活分开判断。恢复修订 MCP/bridge 31 项、Agent 16 项及准备 2 项回归、Agent/MCP 编译通过；两项旧 capability 用例在修复前 HEAD 同样被 storage=null 的 CLI 准入拒绝，单独记录。Windows Release 的 tar 盘符/ZIP 格式问题已改为原生 Expand-Archive；回归使用真实 ZIP（非改名 tar），等待新 head 的真实四平台 CI。
- 四平台资产 SHA 和完整 macOS App 签名已核对；真实宿主→service→App 握手、session 生命周期及权限缺失局部降级/清理通过。10 月 13 日本机已验证两项授权、direct capture 和 Agent MCP 连接；该版本已本机部署，首次设置 UI 是上方独立改动。Windows、Intel Mac、Linux X11/GNOME Wayland/Sway 和模型效率实验仍待验收/预算，不能声称全平台或模型任务验收完成。


### Intel macOS Release：已发布，截图 Mac 安装已通过

- 10 月 13 日现场安装报错定位到安装器硬调用 `sha256sum`；缺少该命令时改用 macOS 的 `shasum -a 256 -c`，保持 SHA-256 校验与失败拒绝。受控安装回归覆盖两种真实校验工具、好包安装、坏包在解压前拒绝及工具均缺失时失败；用户已反馈截图 Mac 正常安装，修复有效；具体 OS 与完整浏览器/桌面能力不推断。

- 按已确认 [spec](crabot-docs/superpowers/specs/2026-10-12-intel-macos-release-design.md) 补原生 `macos-15-intel` / `darwin-x64`；该平台仅使用 cryptography 48.0.1 官方 wheel，其余平台保留 50.0.2，其它固定版本/hash 和 binary-only 校验保持。两项 Linux 失效 URL 使用同版本、同 checksum 的官方快照。
- [v2026.10.12.4](https://github.com/smilefufu/crabot/releases/tag/v2026.10.12.4) 已公开并成为 latest；[四平台与 publish CI](https://github.com/smilefufu/crabot/actions/runs/38231180278) 全部成功。八项包/checksum 附件已上传，四包发布 checksum 与 GitHub 上传 digest 一致，安装器所用 latest 重定向正确，Intel 真实下载 URL HEAD=200。
- 原生 Intel 的 cryptography/JWT 三算法正负例、三阶段完整资源及 13 工具、HTTP/HTTPS/JS/stealth/session/PNG/生产 connector 验收通过，包含最终 tar.gz 在不同目录的解包结果。Linux 旧 CLI 一次升级、真实 Memory 同步和两普通 UID 冷/热/EOF/SIGTERM 无残留通过；Windows 最终 zip 真实调用通过。CI helper 搬迁遗漏已补齐，Windows 测试目录缩短以避免 DLL 长路径失败；各平台先上传 draft，全部通过后公开。macOS 15 Intel 已验收，截图旧 Mac 的现场安装已由用户确认通过，具体系统版本与完整浏览器/桌面能力仍未验收。

### 工具图片进入模型请求：已修复，system mode 待验证

- system mode 事故摘录已证明 `Read` 返回图片 bytes，Engine 工具回包保留 `images`；OpenAI Chat Completions / Responses 的请求转换遗漏该字段。修复为同批工具回包全部写出后附加多模态图片输入，保留调用 ID、错误文本和原始 Engine 历史。
- main 已包含另一项微信修复交付的 builtin child `image_paths` / `supports_vision`，本次保留该实现，只补两个 adapter。八项图片回归先复现六项失败；合入最新 main 后 12 个相关文件 313 项及 Agent 类型检查通过，完成本次 diff review。尚未部署到目标 Linux 实例或验证真实 GUI 识图效果。
- 孤儿 tool-use 改为框架防护（2026-10-11 用户确认）：共享 Engine 在完整回合、终止及下一请求边界闭合调用，保留真实结果与图片；未执行返回失败，执行中结果不明返回 interrupted/unknown，不重放历史工具。Manager 正常历史提交及 builtin SessionTree 写入强制校验；Manager 遗留缺失结果先逐字节备份再原子补齐，有效检查点真实结果优先，歧义拒绝。477 项定向测试与 Agent 构建通过；独立子进程 SIGKILL 恢复验证保留真实输出、下一请求/落盘均配对、历史工具重执行为 0。全量未收敛，未修改 main 独立复核 25 项原有失败；主仓设计型 PR 待 review/合并，尚未部署。事故具体丢失点仍未确认，不作为防护前置。

### Memory 可见性一致性：已本机部署，真实行为待观察

- 按用户确认的 [spec](crabot-docs/superpowers/specs/2026-10-10-memory-access-consistency-design.md) 修复 private/internal 粗隔离。internal 仍跨场景/项目共享；保留既有 memory_scopes 显式查询，压缩按 visibility 分组、scopes 取并集，未新增细粒度归属 ACL 或人工分类。
- 长期标记落盘，候选截断/模型输入前过滤 private；ID、版本、引用、画像来源、更新和 Case→Rule 保持隔离。Agent 用当前 episode/新权限和 MasterAuthorization，memory=false 不加载旧画像；Admin 人类 JWT 和 exact core Agent bearer 经敏感传输及验证桥认证。
- 短期压缩事务替换；v4→v5 有只读 dry-run、完整备份校验和失败恢复，保留历史版本、统计、task usage、水位和画像。旧长期缺标记兼容 internal，非法已有标记拒绝读取；本机迁移与重启已完成，Ubuntu 未部署。
- PR review 指出的 OpenClaw Memory 导入漏接已补真实归档/handler 回归并修复：当前人类 JWT、Admin context 和写入标记走同一 sensitive 入口，拒绝 internal/agent-cli。保留既有按类别汇总错误与暂存归档清理；逐文件可见性核验/认证开销、未用旧入口和 eval fixture 升级另记 follow-up。
- Memory 全量 430、Agent 定向 198、Admin 含 OpenClaw 串行 207、Shared 全量 112、Core 配置 7 项通过；相关构建通过。扩大 Agent 388 项通过，2 条 trace 旧断言在未修改 7ebf64ed 同样失败；Admin 全量有端口/超时与旧文档断言失败，Agent 全量未收敛，不计作通过。仅 review 本次 diff，按 code-simplifier 去掉新 SQL 过滤后的重复后过滤并重验。

- 2026-10-10 19:04（Asia/Shanghai）验证已合并产品代码 `c5592354` 的本机 user mode 部署：全模块/Web/CLI/MCP 构建通过，正常停机升级并后台启动，七模块与主要端点健康，Memory 实际注册 0.4.0、数据 marker 为 v5。部署工作区仅保留既有文档 WIP，产品代码与远端逐文件一致。
- 迁移前只读 dry-run：6207 份长期及历史文件缺 visibility/scopes，非法标记与短期 scopes 均为 0。完整备份逐文件哈希校验后迁移；备份比对确认正文与原元数据、5902 条长期索引、2171 条短期记录、1677 条 task usage 及索引/水位等原值保持，两库 integrity_check=ok。已校验备份：`~/.crabot/data/memory.v4.backup-318fd8061ff349138d4245d2bfdd5530`，框架备份 `memory.backup-20261010-105939` 也保留。
- 首次框架 runner 的非冻结依赖解析被阿里云镜像 404 中止，逐文件证明数据未变且 marker 仍 v4；改用既有 lock 的 `uv run --frozen` 后升级成功。Shared 新文件已重链后再完成编译，未改产品代码或 lock。
- 线上缺上下文/缺 bearer/伪 Admin/伪 Master 请求分别 401/401/401/403，Admin 未登录 Memory 接口 401；实际提供的 `index-C-e2O_8N.js` 与构建逐字节相同。启动对账 revived=21、failed=0、unchanged=3947；9 条已有 trace writer 告警的 Worker/trace 标识没有新增，fatal.log 大小未变，启动阶段无 Memory 认证失败。验收未读取真实记忆正文或触发新模型任务；真实召回与模型行为仍按后续 trace 观察。

### 权限系统闭环：已本机部署，真实行为待观察

- 按 2026-10-10 已确认方案分开主体授权、角色职责和具体化身执行事实。有效入口只保留 memory/messaging/file_io/shell/mcp_skill/desktop；task/browser/remote_exec 退役，旧值兼容保存。
- Manager、builtin、child 与退出工具执行宿主守卫；Worker 固定主体范围，内置文件与本地上传检查真实路径及读写级别。原生 CLI 准入覆盖新建及接续，受限或缺主体不借宽权限 fallback。
- 能力查询与生产装配共用纯计划，最终请求快照原子保存；Worker/child 页面按具体化身展示，旧缺记录 unknown。UI 解释私聊全量/群增量、作用范围和生效时点；Memory 数据级权限仍由独立任务负责。
- 定向 Agent 183 项、Admin 65 项（含群退役兼容）、Web 51 项通过；最新 main 集成的扩大回归 2297 项通过、15 项基线失败、65 项跳过。Web 全量 324 项通过、17 项 localStorage 环境失败在未修改 main 复现；Agent 全量两边都未收敛，不计作通过。Shared/Agent/Admin/CLI 和 Web 生产构建通过；目标 Ubuntu 未部署。
- 2026-10-10 17:18:31（Asia/Shanghai）以已合并代码 `7ebf64ed` 完成全模块、Web、CLI、MCP 构建及本机 user mode 正常重启，七模块及端点健康。新 Agent 使用本仓 dist；实际 Admin JS 与构建逐字节一致，生产 `get_worker_detail` 已返回新版执行事实结构，旧化身为 `legacy_unknown`。编译查询 fixture 确认旧值 `task=false` 不阻止主控派发、仅显示六个有效入口；未为验收触发新任务或模型请求，真实行为继续按后续 trace 观察。
- 启动对账 revived=21、failed=0、unchanged=3944；9 条 `builtin trace writer unavailable` 的 Worker/trace 标识均在部署前出现，无新标识或新增 fatal 日志。保留为独立历史恢复告警，不据此改写任务或权限数据；Memory 后端修复仍独立处理。

### 安卓语音终端早期里程碑（已被wire9后续修订覆盖）

- 0.5.2阶段已完成一次现场登记/唤醒/短句播报；日常固定1.5秒提取门槛已按确认稿移除，模型就绪检查及原score0.50/margin0.08保持。真实JNI公开回归与FuFu短句现场证据见[验证记录](https://github.com/smilefufu/crabot-voice-android/blob/main/docs/verification/2026-10-14-short-utterance-speaker-identification.md)；不代表后来的历史漏认已解决。
- 创建向导、二维码与局域网WS/WSS共Admin端口已有验证；公网BASE_URL的Upgrade曾502，仍单列部署验收。当前为0.8.0/wire9，旧“wire5/6未部署”和PR206待合并不再作为现状。全语音添加、所有者及异步回报按后续已确认spec实施，私聊/自然抢话/AEC等仍是后续功能。

### 未实装远程执行类别隐藏：已本地部署

- `get_execution_capabilities` 与 `get_friend_permissions` 的模型可见权限结果省略 `remote_exec`，避免把未实装类别描述成 SSH 禁令；仅修改结果序列化，原始授权、Worker 快照与实际工具权限保持不变。
- 已先复现 8 项失败；修复后 56 项能力查询、联系人权限和 Worker 权限回归及 Agent 类型检查通过。尚未部署到用户反馈问题的 system mode 实例。
- Admin Web 的联系人、群、模板编辑及模板列表也隐藏此项，完整类别仍用于保存存量值；8 项 UI 回归先失败后通过，44 项定向测试、Web 类型检查与生产构建通过。[协议说明](crabot-docs/protocols/base-protocol.md)明确该权限有设计但未实装，保留字段仅为兼容。
- 2026-10-08 19:52:39（Asia/Shanghai）以 main `867a9458` 完成模块、Web、CLI、MCP 构建及本地正常重启，七模块健康；已验证 Admin 实际提供新版资源，编译后的权限查询省略 `remote_exec` 且保留原授权值。启动对账 revived=21、failed=0、unchanged=3922；另有 9 条已有 Worker 的 `builtin trace writer unavailable` 恢复告警，未阻止启动，单独留待排查。

### 人类最新要求与 Manager 摘要投影修复：已部署，待行为验证

- 修复摘要只保留工具收据、丢失回复/委托/纠偏正文的问题：按原顺序保留调用 ID、工具名和完整参数，并标明关联回包的 `is_error`，避免把失败的任务板写入当作成功。
- 主控采用已确认文案：最新人类要求覆盖已明确修改的历史约定，歧义时列冲突确认，不重复确认已明确决定；更新任务板和委托，真实系统、权限及工具限制继续按实际来源判断。
- 四项回归先复现失败再通过；另覆盖真实 ManagerLoop 的持久历史压缩、当前人类输入保留及不重放投递。8 个相关文件 234 项与 Agent 类型检查通过；执行器核心 354/350 字旧断言在未修改 main 同样失败。后续摘要输入完整不代表已修复历史旧摘要或证明模型行为稳定改善，部署后仍需真实 trace 验证。

- 2026-10-06 14:19:52（Asia/Shanghai）以 main `b8fbf08b` 完成全部模块、Web、CLI、MCP 构建和本地正常重启，同步部署 #199、#200、#201。Scrapling 产品资源完整校验通过；新 Agent PID 93907 使用本仓 dist，七模块及主要端点健康，启动对账 revived=20、failed=0、unchanged=3898。新提示词与摘要正文/错误标记已核实，行为改善仍待真实 trace。

### Scrapling system/headless 与升级兼容：已部署，待本地行为验证

- 按已确认 spec：新实例默认启用，已有关闭状态和自定义启动参数保持；锁定 Scrapling 0.4.15 / Python MCP 2.3.0，公共只读产品资源与 Agent 任务 venv 分离。新 system release 默认 `/opt/crabot`，已有安装根不搬迁；普通 headless 独立于 BrowserManager。
- release 随包交付完整 Python、浏览器、Linux 动态模块和字体；install/upgrade/dev/start 接入共同准备与本地校验。旧 release 原有一次 upgrade 已在 Linux CI 完成真实 Memory 同步，OFFSET、启停/自定义 registry 和旧环境 sentinel 的 checksum 保持；两个普通 UID 的冷/热 HTTP/HTTPS、JS、stealth、Cookie/session、实际 PNG 及 EOF/SIGTERM 无残留检查已通过；Windows 验收改为使用最终 zip 的真实解压结果。
- 安装/准备失败与进程清理 7 项、升级器 32 项、Admin 49 项、三类 Worker provision 32 项及 Admin/Agent TypeScript 检查通过；Manager/MCP 相关检查通过。3 项 builtin 生产测试失败在未修改 main 副本复现，另行记录，不纳入此项修复。
- 修复缺资源导致整份 Agent 配置失败、Linux 继承其它用户 XDG 配置导致 Crashpad 失败，以及 POSIX SIGTERM 被 SDK 阻塞输入卡住；真实 EOF/SIGTERM 本地回归均返回 0。Windows 封装使用实体依赖布局，避免普通复制丢失 MCP SDK 的传递依赖。
- 早期 release 空实例迁移缺陷按用户决定暂不解决；文档协议与实施计划已独立发布，本任务在隔离 worktree/PR 中交付。

### Manager MCP 当前 episode 热加载恢复：已部署，待行为验证

- 2026-11-16 用户决定取消灰度总开关：删除 `CRABOT_MANAGER_MCP_ENABLED` 两处判断，外部 MCP 默认参与发现，Admin server 启用、连接/目录、profile 与主体 `mcp_skill`/`desktop` 门禁全部保留。mcp-authorization 16 项与相关 219 项通过；worker-mcp-capability 2 项为既有失败（未修改树同样复现），Agent 类型检查通过。
- `git blame` 确认旧 Engine/builtin Worker callback 保留；Manager 在 PR #162 引入的 episode 目录冻结阻断新 MCP。按 2026-10-05 已确认 spec 改为后续 turn 消费当前连接快照，无须重开会话。
- 保留固定核心、主体、权限和加载顺序；同名工具更新连接/定义，禁用或失效后移出当前工具面；每个请求固定执行快照，旧引用拒绝且不重放外部副作用。
- 先复现搜索、服务族加载和 schema 更新三项失败，再修复；169 项相关检查与 Agent TypeScript 检查通过，覆盖真实 Engine/connector、生产 Manager 接线、builtin 同 burst 热加载、撤权与在途调用。未改 Scrapling 默认启停或线上开关。

### 主控表达与临时页面能力说明：已部署，待行为验证

- 按用户确认 diff 调整主控表达原则，并常驻介绍由主线执行器制作、主控投递的临时页面能力；技能说明统一中文概念，工具名、参数与 `tmp-page` 标识保持原样。
- 112/113 项定向检查通过，唯一失败为执行器核心 354 字超过旧 350 字阈值，在未修改 main 同样复现；Agent 类型检查、完整 diff review、模块/Web/CLI/MCP 构建及 21 项编译产物核验通过。
- 2026-10-03 09:08（Asia/Shanghai）以 main `cbc16262` 完成本地重启；新 Agent PID 13297 运行本仓 dist，七模块及端点健康，生产技能注册表已同步新描述与正文。真实表达和页面选择效果待后续 trace 验证。

### 任务板自省提醒指南对齐：已部署，待行为验证

- 按已确认的 2026-09-07 自省设计与本次确认 diff 修正 manager.workboard：阻塞未变化仍判断人类提醒是否必要，最近三条成功外发消息决定重复提醒，旧任务板或摘要中的“此前提醒过”不代替核实；保留条件提醒、用户不催问要求及历史不足时不重复发送。
- 仅调整指南第 4、5 条和完成条件；151/152 定向检查通过，Agent 类型检查与完整 diff review 通过。唯一失败为执行器核心 354 字超过旧 350 字阈值，在原 main 同样复现，未扩大修改范围。
- 2026-10-02 23:27（Asia/Shanghai）以 main `a324ea65` 完成模块、Web、CLI、MCP 构建及本地重启；新 Agent PID 79586 使用本仓 dist，七模块及端点健康，启动对账 revived=19、failed=0、unchanged=3841。已核实新指南及自省入口装配；真实提醒效果待后续 trace 验证。

### 重启恢复通知与历史 child 停止证据：已修复，待部署

- 10 月 12 日核实 Telegram 研究 Worker 主线已 crashed，但历史 `stalled` child 阻挡聚合停止，任务保留 running；恢复通知因此被误当作已处置而消费，未送达主控。当前部署实现已在隔离临时台账复现，生产数据未改。
- 按既有恢复与 PR #185 契约，停止核验区分有可信结束时间的中断 child 与未知 Shell，保存真实结束证据；内部后台投影保留实体类型。恢复通知按对应化身的真实恢复、替换或任务关闭判断过期，同一 crashed/unknown 化身及未结算后台责任继续保留 pending，沿原退避重试。
- 不改变自省跨重启计时、提示词或持久化格式，不补发历史 consumed 通知。新增 17 项组合与停止保护回归，并加强后台类型投影验证；18 项本次定向检查通过。8 文件 414 项通过，4 项既有失败在未修改 main 复现；Agent 构建/类型检查通过。编译版本使用原事故两条历史记录副本验证通知路由 0→1，未接真实工具或 LLM；尚未部署或干预业务 Worker。

### 任务板自省无变化跳过：历史终态缺口已修复，待 review

- 按已确认[设计](crabot-docs/superpowers/specs/2026-10-02-workboard-idle-review-change-gate-design.md)保留首次一小时自省；成功完整查板、没有业务动作或工具错误且执行事实可确定时建立进程内基线。后续无变化只做本地检查，最长八小时重新复核，不追加 episode 或历史，不消费通知、fence 或 Output 游标。
- 正常 running 的父执行线、child 和 Shell 不再单独阻止跳过；实际文本、业务工具活动、输出文件、状态或配置变化使基线失效。未结算通知、控制回执、状态未确定的后台实体、CLI unknown、启动未完成和读取失败仍保留原复核；真实输入照常立即处理，不调整 prompt、Memory 或持久格式。
- 已先复现旧版连续七小时增加 14 次模型请求，修复后同一确定性场景增加 0 次，第八小时恢复自省；覆盖通知不消费、closed 历史不探测、分页资格及比较中输入/活动变化。相关 487 项回归和 Agent 类型检查通过；两个每日反思失败在未修改 main 同样复现，未并入修改。
- 2026-10-06 17:28:44（Asia/Shanghai）以 main `647e92ef` 构建 Agent 并正常重启本地实例；新 Agent PID 48176 使用本仓 dist，七模块健康，启动对账 revived=20、failed=0、unchanged=3898。已核实八小时准入和后台事实装配的编译产物；首次自省仍需成功建立基线，实际节省与异常及时处理效果留待自然触发后的 trace 验证。
- 10 月 8 日核实部署后 71 轮自省未发生跳过：历史 `stalled` child 与终态停止标记永久阻挡基线；整体 execution 又把已知中断 child 重标为运行。按已确认[修订](crabot-docs/superpowers/specs/2026-10-08-idle-review-terminal-background-design.md)以结束证据和未结算责任分类，保留 pending、停止中的 child、stalled Shell、CLI unknown 和读取冲突的保守边界，不清理历史记录。
- 新增 26 项定向回归；原实现复现后台分类、execution 误判及真实组合的重复调用，修复后全部通过。实际 registry/Harness/ManagerRegistry 组合在未 closed 的父 Worker 下，连续七次小时检查零新增 LLM，第八小时复核，新 pending 恢复检查且不消费。8 文件 402 项通过，4 项已有失败在未修改 main 复现；Agent 类型检查通过。代码待 PR review，未部署；线上节省尚未验收，child 流式超时独立处理。

### Output 等待与活性巡检对齐：已部署，待线上验证

- 修复真实 64 分钟 Output 等待在第 32 分钟触发停滞唤醒的问题：由实际调用登记固定截止时间，全部在途工具均为合法 Output 等待时，巡检按最早期限加 2 秒宽限暂缓告警。
- 不把轮询记为进展；混合工具、缺失或无效等待信息沿用原有检测，超期仍告警。输入、取消和化身清理不留下豁免，Output 参数与提示词不变。
- 已先复现旧实现失败；8 个文件共 206 项定向回归、Agent 类型检查通过，覆盖真实 Engine 接线、并行调用、纠偏让位、异常清理及 Worker/化身隔离。
- 2026-10-01 16:30（Asia/Shanghai）以 main `c7285fe9` 完成模块、Web、CLI、MCP 构建及本地重启；Agent PID 26234 运行本仓 dist，七模块与端点健康，启动对账 revived=19、failed=0、unchanged=3829。已核实期限登记、巡检接线及 Admin 资源；线上行为效果仍待对应样本验证。

### Worker 异步等待与 child 追加：已部署，持续观察

- 对齐 2026-09-30 已确认 spec：Output 连续无输出超时才翻倍等待，child 从 15 分钟、Shell 从 2 分钟起，最高 2 小时；新字节重置，纠偏/终态/取消仍及时返回，跨 burst 保留但不跨化身继承。
- builtin 父 Worker 新增 `send_to_subagent`：仅向本化身既有 child 追加，在下一实际 LLM 请求前注入；保留工具结果及原上下文，追加与完成竞争不丢消息，queued 不冒充已执行。Shell 回执和 child 完成通知保持原归属；重启不重放。
- Manager 常驻提示词补充同目标换 Worker 的成果与经验交接；delegate/child/Output 说明同步更新。252 项定向测试、6 项生产装配检查及 Agent 类型检查通过；真实 Engine 验证并行工具边界、Output 让位、end_turn 接续和通知归属。
- 实现验证使用 stub 模型与临时目录，未发送生产 trace 或调用生产业务工具；尚不据此宣称线上模型行为已改善。
- 2026-09-30 10:57（Asia/Shanghai）以 main `52256be1` 完成模块、Web、CLI、MCP 构建及本地重启。新 Agent PID 61496，七模块与主要端点健康；已核实编译产物中的自适应 Output、child 追加入口和 Manager 交接句。从 10:57:28 起每两小时只读观察新增 trace，区分重启恢复、工具契约和业务效果。

### Output 等待时长由系统管理

- 按 2026-09-28 已确认 spec，移除 LLM 可见的 `timeout_ms`；旧参数兼容忽略，按实际目标固定 child 15 分钟 / Shell 2 分钟上限。新文本、终态、待处理输入与取消仍可提前返回，不影响目标运行或通知。
- 原实现已用 6 项失败复现确认；修改后相关 9 个测试文件共 174 项通过，Agent 类型检查通过。覆盖旧非法参数、纠偏不消费游标和取消等待不停止目标。
- 人工场景 A/B 重放 24 条轨迹、54 次模型请求：两版都没有显式短超时或空超时；新版 3/3 中间进展后经通知续办。纠偏后 Kill 未覆盖，6 条记为模拟缺口；Shell 通知模板复用限制已记入报告。运行时旧参数失效已验证，本轮不足以证明模型行为优于原版。
- 2026-09-28 19:15（Asia/Shanghai）完成本地 main 构建及重启，部署代码 `f67e4d40`；七模块 healthy。新 Agent PID 70286 运行本仓编译产物，已核实 Output schema 仅保留 entity_id/from_offset，读取上限由系统管理。

### 统一后台 Output 与 child Shell 接续：已部署，待真实行为验证

- 对齐 2026-09-27 已确认 spec：Output 统一读取 Shell/child 增量文本，取消 block 开关，默认等待分别为 2/15 分钟；主控新输入与取消可提前解除等待。
- child 工具绑定自身 Shell owner；后台 Shell 未完成或通知未结算时保留原上下文，结果到达继续执行，终态才通知父 Worker；重启保持中断语义，迟到通知不串到父主线。
- 217 项定向测试与 Agent 类型检查通过；生产装配 30 项通过，3 项权限/缺配置用例在同提交 main 也失败，未扩大修复范围。
- 2026-09-27 16:19（Asia/Shanghai）完成本地构建与生产重启，七模块健康；已核实新 Agent 进程运行本仓编译产物，Output 编译 schema 无 block、默认超时为 child 15 分钟 / Shell 2 分钟。真实行为改善仍待新增 trace 验证。

### Worker 台账读取与启动后候选整理优化

- 按已确认的恢复优先 spec：保持启动恢复全量目标与现有每批 8 个，不因年龄或数量丢弃应恢复的 Worker；候选整理跳过 closed 历史，每 32 个让出执行时间，不同 Manager 串行公平排队。
- LedgerStore 按文件版本缓存已校验台账，单 Worker 查询使用索引并复制目标对象；外部修改、写入、异常及迁移均使旧缓存不可复用，正文缓存预算 64 MiB，超大文件沿原读取路径。
- 354 项相关测试通过；恢复测试 1 项旧事件 detail 精确断言失败已在未修改主分支复现。Agent 类型检查通过。100/500/1000 历史记录后的 40 个存活目标全部被探测并归 revived，未重新 spawn/kill；锁等待期间状态变化仍读取新值。
- 本机合成 1000 条台账逐项查询，首轮整账校验 1001→2 次、约 1920→26 ms；次轮 1000→0 次、约 1948→21 ms。该结果不是远端部署机 profile；频繁整账写入与超过缓存预算仍可能较慢。
- 9 月 26 日 21:25 本机 user mode 已更新至合并版本 `e0da0b44`，模块/Web/CLI/MCP 构建并重启完成。7 个模块 healthy；启动对账 revived=18、failed=0、unchanged=3618，重启前 36 个非终态 Worker 均保留且未新增化身。新 Agent PID 19815 的两次启动后 CPU 采样为 1.7%/3.6%，未见启动或候选对账失败。尚未部署到原问题 system mode 机器。

### 目标续办与异步恢复提示词修复

- 按 9 月 26 日确认文案，主控按整体目标继续安排、如实说明执行状态；正常子任务执行不因父级 idle 催办。执行器依据错误修正做法，保留有效成果，不重复已明确无效的尝试。
- 统一主控、builtin Worker、guidance、委派/Output/finish 工具、每日反思及恢复消息中的异步等待措辞为“直接结束本轮，系统在结果到达后恢复执行”；保留子 Agent 读取后台 Shell 的既有阻塞语义，不新增批量认证或重试特例。Worker 核心采用已确认文字后为 344 字，对应测试上限为 350 字；Manager 核心仍不超过 300 字。
- 447 项定向检查及 Agent TypeScript 检查通过；worker-tools 的 1 项旧文案断言在未改 main 上同样失败。只改模型可见文案及检查，不改状态机、权限或投递逻辑；已随下述 4076a66d 部署。
- Harness/主控 child 可观测性已按确认 spec 实施，见下节。

### 主控整体执行状态与直接子任务观察

- 按 9 月 26 日确认 spec 更新正式协议；状态查询、详情和既有回合/状态事件携带同源 `execution`，保留父级状态与台账任务状态。活动 child、后台实体和持久待投递通知均可见；读取失败保留成功部分并明确 unknown，不触发恢复或新增唤醒。
- 普通主控沿用 worker 工具族按需加载直接子任务列表、详情和独立 trace；校验会话、child 和游标归属，共享既有分页、脱敏与保留副本服务，不进入每日反思受限工具面。
- 已覆盖真实 UnifiedAgent 装配、两个 child、跨化身、待投递通知、读取失败、权限与游标，以及既有生命周期守卫；10 个测试文件中 548 项通过，TypeScript 检查通过。扩大验证发现的 5 项旧失败均在未改 main 复现（旧文案断言、权限夹具与缺模型测试超时），未混入修复。复查修复自动快照调用 CLI child reader 导致事件阻塞的问题，CLI 缺少本地来源时明确 unknown，改为显式查询；builtin 按 Worker 只读取一次。
- 9 月 26 日 20:44（Asia/Shanghai）以 main `4076a66d` 完成模块、Web、CLI、MCP 构建并重启本机生产实例；新 Agent PID 98264，七模块与端点健康，Admin 资源匹配构建。部署后行为效果留待新增 trace 观察，不能用健康检查替代行为验收。

### Admin Web 输入与登录体验修复

- 发送模式切换为 Enter / Alt+Enter（Mac 为 Cmd+Enter），提示与触发一致；组合输入及上屏 Enter 不再误发消息。
- 登录后已配置全局默认模型或 Agent default slot 时进入聊天，未配置时进入模型配置；配置查询失败仍允许进入聊天，密码与临时密码保护逻辑不变。
- 新增回归先复现失败，聊天与登录 20 项测试、Web 类型检查及生产构建通过；仅模拟输入法事件，真实系统输入法待手动验收。未部署。

### 空目标提醒：后续责任与执行承诺

- 按确认文案补充阶段目标与整体要求的区别，并结合最近答复核对执行承诺、可选建议和真实阻塞；提醒触发、归档权限、自省计时和工具结构不变。
- 同步正式协议及原设计文档；工作板工具与存储 31 项定向测试通过，提醒正文逐字对齐；行为改善仍需后续真实回合验证。

### 子 Agent 异步结果与等待说明修复

- 修正传入 `agent_...` 时仍推荐未装配的 `get_subagent_output` 的错误回包，沿用异步完成通知返回结果和结束本轮等待的既有契约；不新增工具或改变通知、权限及等待语义。
- 非阻塞与阻塞两种误用均先复现失败；修复后后台工具 22 项、builtin 生产装配提示词 2 项通过；扩大运行链检查的 3 项失败在未改基线上同样复现。未部署。
- 按确认文案补齐 `delegate_task` 生命周期说明：`launched` 仅表示启动，通知直接返回结果或错误，无其他工作时结束本轮不会终止子 Agent，通知后继续父任务。系统提示词和 guidance 不变；新增说明检查先失败后通过，委派工具、后台工具及生产装配共 40 项定向检查通过。

### 微信图片按需获取高清版本（2026-10-19，切换隧道前已验收）

- 当日 14:31，真实微信图片经 `fetch_image` 获取高清原图，模型正确识图并回复微信。此前手机上传失败时，隧道的四条 QUIC 连接均超时，丢包位置未确定。手机端已补充脱敏上传日志，重试策略保持不变。
- 15:58 切换到 HTTP/2 后，三次合成图片上传、下载及哈希核对均通过，手机直连探测 60/60 通过。截至该轮结束，仍待新入站微信图片验证切换后的完整链路。

- 按 9 月 25 日确认的 [spec](crabot-docs/superpowers/specs/2026-09-25-wechat-hd-image-on-demand-design.md)，微信图片默认只提供存在性、质量和取图引用，避免缩略图进入视觉输入；主控按需获取高清，或仅取得文件路径交付 Worker，权限不变。
- 系统在原取图调用内等待最多 120 秒，重复请求合并；取消、新输入和超时结束等待，迟到结果不另行唤醒。质量未知、尚未就绪和下载失败分别反馈，主动读取保留高清字节。
- 覆盖群聊/私聊历史、引用消息、高清升级缓存、实际工具装配与取消等回归。Connector 按既有协议修复二次上报被去重丢弃，独立提交。9 月 25 日 19:10 以已合并 main `df351fde` 完整构建模块/Web/CLI/MCP 并重启本机 Crabot；七个模块 health RPC 全部 healthy，微信 Socket.IO 已连接，线上 capability 确认支持 fetch_image，Admin 资源与构建一致。本次未部署 connector，真实高清补报仍待两端就绪后验收。
- 10 月 10 日补齐主控与授权 Worker 的实际图片输入、MIME 和最新原图读取；10 月 11 日按已确认修订统一普通消息与引用目标为 connector 数据库 ID，撤回通用查询的 svr 别名。connector 在同一 Puppet/会话内解析引用，历史与详情重读可补齐迟到原消息；Channel 保持直查上游，不恢复消息缓存，不下载引用旧 URL。
- 统一 ID 回归修复前复现 15 项失败；修复后微信 Channel 全量 121、Agent 定向 113、connector 定向 52 项通过，两端相关构建与 Agent 类型检查通过。联合执行实际 connector 详情/历史 → Channel → Manager 取图工具，验证迟到补齐、高清升级与图像 bytes；120 秒期限不因补齐延长。两仓待 PR review，未更新运行实例；真实微信识图效果待部署后验收。20:31→20:41 首次上传延迟仍缺设备日志，不改下载/重试策略。

### 主控/执行器行为优化实验：候选已完成真实 A/B，已提交并更新本地部署

- 使用真实百炼 `qwen3.8-max`、ManagerLoop/Harness/builtin Worker、Docker 文件与命令工具完成 34 条冻结轨迹；候选和基线均通过全部可比文件/交付 oracle。候选在权限缺口、持续项目和事件交付中减少了无效能力查询或重复过程；reviewer 场景请求增加是因为实际执行并消费了独立审查，不能按请求数单独判优。
- 主控新增“沿用有效能力事实、控制面拒绝后不重复尝试、只在缺少人类决定或真实权限缺口时求助”；执行器新增“普通技术失败自行修复、按明确完成条件验证、证据足够即收口、不为潜在风险追加检查”；`finish_task` 明确额外静态审查不是默认前置条件。
- 聚焦历史机制 8 条轨迹和持续项目 4 条轨迹再次通过：候选未重复索取已给授权，未传播已撤销限制；新规则后候选持续项目均只发最终交付消息。实验输出保留在 `/private/tmp/crabot-final-real-20260925b`、`/private/tmp/crabot-focused-history-20260925b`、`/private/tmp/crabot-focused-continuous-20260925`；仅发送合成案例，不含私人 Feishu 内容，消息只写本地 outbox。
- 结论边界：这是有限人工案例的行为证据，不代表生产流量的统计非劣；仍未覆盖真实 Feishu 投递、定时等待、原生 CLI Worker。代码和构建产物已在本地验证，提交 `f857fef8` 已推送 `main`，并已更新本地 Agent 部署。`dev.sh build` 的 `sync_shared_links` 已支持 pnpm 虚拟目录和直接 workspace 链接，完整构建已通过；当前 MM/Agent healthy，Admin 因未配置 powerful 模型为 degraded。

### OpenAI 思考文本误投影修复：已部署

- 在 OpenAI adapter 边界把旧兼容端点返回的前导 `<thinking>` 内容归入 `raw_reasoning`，沿用结构化 `reasoning_content` 的既有分流；纯思考不写 assistant 文本、不产生活动唤醒，Harness 不解析思考标签。
- OpenAI adapter 69 项、Harness 生命周期 191 项及相关定向回归已通过。9 月 24 日 19:11 重新构建 Agent 并执行 `crabot restart`，新 Agent PID 81253，7 个模块运行，MM/Admin 端点健康；生产业务 trace 的后续行为尚未复验。

### Shell 执行结果保真修复：已验证，待部署

- 真实进程回归复现同一 Shell 封装的四类问题：`set -e` 成功命令误报失败、`exit`/`exec` 跳过退出码落盘、用户 EXIT trap 输出丢失、裸 `wait` 等待内部日志进程。两处封装改为在子 Shell 中执行用户命令，保留原始退出码与输出，隔离内部清理和日志任务。
- 新增 15 项回归，相关 8 个测试文件共 114 项通过；Agent 类型检查和构建通过，验证真实失败、后台退出码/通知、输出读取和整组子进程取消。仅修既有执行契约，不改提示词、权限、存储或状态机；未重启生产实例，不据此宣称全系统无 bug。

### 每日反思宿主管理分页：已部署，原周期验收通过

- 按原每日反思 spec 的 9 月 22 日确认修订，模型只提供 record_ref/restart，用 has_more 继续；目录与各详情分别保存位置，EOF 默认不重开。提示词仅应用已确认 diff。
- 待确认页先持久化，再由 Manager 已保存的真实工具回包确认推进；恢复缺回包重发原页，重复调用不跳页，末页确认前不计完整。页状态或检查点保存失败在下一次推理前结束本轮，后续合法回合从原持久位置重试。
- 分页及其余定向回归共 311 项通过；两项 Memory trace 旧断言在干净基线同样失败。review 的目录重发预算变化已补回归并局部修复，84 项和构建通过；生产状态副本保留全部 15,010 条引用/来源和既有详情处置。
- 9 月 22 日 22:14 正常部署一次并恢复原 episode，模块健康、编译产物核验一致；真实无游标读取跨多次压缩继续到 EOF。9 月 23 日 00:24:59 原周期 completed，目录 15010/15010、23 条已选详情完整、校验无错误、水位到达冻结终点；Memory/links/摘要及保护边界对账通过，未额外触发 Schedule。

### Worker 历史活动展示收敛：已部署

- 按 9 月 22 日确认的展示规则，最新进度只在“当前执行”更新；默认历史隐藏正常请求、重试和输入过程提示，保留实际输入正文、回复、工具及错误。历史接受回执转入技术事件，输入正文标为“输入”；压缩失败和恢复前错误仍可见，不改后端或存储。
- 两项回归先复现，修改后 Worker 页面 24 项测试、默认 Web 类型检查和 Vite 生产构建通过；Playwright 合成数据验证 1440px/390px 下最新快照更新、工具展开保持、技术事件切换，无页面溢出或控制台错误。未重启或部署生产实例。
- 9 月 22 日 16:04 随已合并会话执行状态版本完成构建和本机部署；实际静态资源与构建产物逐字节一致。

### 会话整体执行状态：已部署，运行接口已验证

- 按 9 月 22 日确认的 [spec](crabot-docs/superpowers/specs/2026-09-22-manager-execution-status-design.md)，列表用“执行中 / 当前无执行 / 暂不可用”替换四项执行器内部计数。主控真实回合或所属 Worker 任一执行即显示执行中；驻留实例、旧 task running、候选资格与待投递通知不替代运行事实。协议及计划已同步文档仓 main。
- 只读聚合复用现有启动探测、状态回调及所属执行观测，不重建 runtime 或修改台账。启动未就绪和观测失败保留未知；补测复现并修复旧台账覆盖启动 idle、旧 running 回调覆盖已核实停止两类误报。页面可见时每 5 秒串行刷新，失败使状态失效，翻页及卸载丢弃旧响应。
- 相关 Agent 418 项、Web 28 项通过，Agent/Web 类型检查与 Web 构建通过；另有两项每日反思测试失败已在原 main 同样复现。1440/1024/768/390px 浏览器验证状态、刷新失败及恢复、导航和布局通过。未部署、未重启生产。
- 合入同期 main 后仅进度文档冲突，保留双方记录。扩大验证：CLI 193 项通过，Web 309 项通过、12 项 localStorage 失败在原 main 复现；Agent 全量存在既有断言、受限端口/tmux 及超时问题，重试用例持续阻塞后中断，不能宣称全量通过。范围外失败未混入本次修复。
- 详情和排查页保留“待核实”；现有 attention 分类不保证逐条唤醒和处置。具体原因展示与系统核验、Manager 业务处置闭环仍为独立 follow-up，不清理旧记录。
- 自动审查修复 legacy 已停止记录误报未知、后台退出通知误报运行；269 项定向回归及 Agent 类型检查通过。9 月 22 日 16:04 同步远端 main `c8983b2a`，以 Node 22 完整构建模块/Web/CLI/MCP 后执行一次 `crabot restart`；新 Agent PID 32237、启动对账和真实列表三态字段已核实。Telegram 首次启动遇上游 TLS ECONNRESET，16:07 单独重启恢复；MM/Admin 端点及全部七个模块健康，页面 JS/CSS 与构建逐字节一致。未主动触发业务任务。

> 最后整理：2026-09-16
> 本文件只保留当前状态、明确 follow-up 和阶段性里程碑；详细实施流水、逐轮 review 与历史测试输出见 Git 历史。压缩前完整版本可用 `git show 49b9cb4:PROGRESS.md` 查看。

### Harness 启动对账与 Manager 恢复循环等待：已验证，待部署

- 现场回合 `e19ba425` 重启后停在恢复闸门：启动对账等待旧 Worker 通知被 Manager 消费，而 Manager 续跑又等待对账结束。按既有恢复协议移除完成/activity、input、query、control 通知消费对启动对账的阻塞；状态与回执仍先落盘，通知保持原确认和失败重试规则，无路由的 control 审计仍同步写完。
- 四类真实装配回归均先复现超时，修复后验证对账收口、原检查点恢复、通知不提前确认及后续人类输入；Harness 生命周期、恢复与 Manager 装配共 254 项通过，Agent 类型检查通过。未重启生产实例。
- 后续独立处理：管理回合页面区分实际执行与等待恢复，显示最后活动及阻塞原因；移除固定“刚刚更新”造成的进展误导。

### Manager 运行记录追加消息缺失：实现完成，待 PR 审查

- 按 9 月 20 日确认 spec 保存回合初始批次与 mailbox 已注入的人类消息摘要；排队消息不归入旧回合，trigger 保留原始启动原因。恢复按原回合与消息 ID 合并，观测失败不重试业务调用。
- 详情页按消息平台时间保留完整回合输入，已结束不再退回只显示“继续”；最近成功发送回复与各操作分别带时间，跨接口轮询交接保留已观察消息并明确缺口。
- 截图回合 `66402202` 的三条输入已逐项核实，候选离线投影显示 22:05 最新消息和 22:10 最近回复；定点补齐不重放业务。Agent 202 项、Web 26 项定向测试通过；桌面和 390px 窄屏预览已核对。Agent 与 Web 构建通过；尚未部署，不自行合并 PR。

- PR #180 review 缺口修复：普通失败与 throw 归档前检查未 drain 插话，标记 partial；TraceStore 允许降级并保留已知缺口。消息归属及重投不变，相关 186 项回归通过。

### 私聊自动续办 Worker 创建者传递修复：已验证，待部署

- Worker 事件等非人类唤醒沿用已刷新 session 主体，将创建者与现有私聊权限一起传给新 Worker，修复权限允许却因 `Private Agent execution has no trusted creator` 无法创建的问题；无新配置、存储或接口字段。
- 回归先复现正常运行和重启恢复两种失败，修复后检查 Worker origin/context、凭据签发输入及 adapter 启动，并验证撤销 task 权限后不再创建；群聊不继承最近发言者身份。相关主体、能力查询与装配测试通过，Agent 类型检查通过。

## 当前状态

### 执行器续办候选与资源淘汰：已部署，首次收口已验证

- 按已确认 [spec](crabot-docs/superpowers/specs/2026-09-21-worker-continuation-candidate-limit-design.md)，当前目标涉及项目去重后，每项目最多 3 个闲置续办候选；淘汰核验并关闭所属资源，分支、子 Agent、后台执行及待投递通知保护执行中状态。
- Manager/Admin 共用只读候选集合，新增运行、排队、候选与异常计数；保留全部非终态兼容计数及历史分页，不增加 objective_id 或 Manager 搜索。启动对账后启用自动淘汰，失败或归属不明保留异常、不盲目重试。
- Agent 核心 361 项、Git 18 项、CLI/tmux 停止 17 项及 list_workers 定向测试通过；最后通知保护修改后，候选/生命周期 170 项及 Agent 类型检查通过。Web 49 项通过，子 Agent 详情断言在干净基线同样失败；协议与实施计划同步。
- PR #185 首轮 review 两项真实风险已复现修复：只读列表不再调用可重建 CLI runtime 的原生入口；项目身份每轮复用，淘汰仅复核目标及同项目最多 3 个保留者，任务板不再全程锁住。80 Worker 核验次数上界、改板及重新取得名额等 349 项回归和 Agent 类型检查通过；巡检钩子保留，未改变配额、归因或持久化契约。
- 只读列表复用自主对账的项目身份快照，范围变化或新 workspace 未观测时保留待核实；实际淘汰仍使用新鲜核验。重复轮询零新增 Git 解析等 230 项通过；合入同期 main 后定向 234 项通过、5 项 tmux 跳过，Agent 与 ES2022 Web 类型检查通过。全量未全绿：Web 12 项 localStorage 失败在干净 main 复现；Agent 存在基线失败、tmux 环境波动，两边均因既有重试假时钟用例阻塞而中断。
- 9 月 22 日按用户确认的停止边界修复三条 review：已退出 CLI 的历史子 Agent 不再阻塞候选或停止核验，builtin 独立子 Agent 仍按实时事实保护。主线总结和结束时间独立持久化，聚合排序取所属执行最后真实停止时间；重启、通知延迟及后台记录 GC 不刷新时间，证据缺失保持待核实。新增 15 项生命周期及 1 项后台归属回归，相关 280 项测试、Agent 类型检查通过。
- 启动阻塞回归先复现后修复：既有对账及 recovered bg 释放之后，后台启动候选淘汰，不等待持续重排的 sweep 收敛；恢复通知和活性巡检正常启用，失败沿原 catch 记录。224 项定向回归及 Agent 类型检查通过。上线观察系统淘汰通知量；工具缺读板的测试装配及观测缓存回收另作 follow-up，不改当前通知契约。
- 9 月 22 日 10:25 完成 main 同步、完整模块/Web/CLI/MCP 构建及 `crabot restart`；MM、Admin、Agent、Memory 和全部渠道健康，新页面资源与构建哈希一致。启动对账成功，首次核验关闭 224 个闲置执行器；默认视图保留 6 个续办候选、33 个待核实条目，未强行清理未知状态。启动仍有既存 Scrapling 缺失与历史 trace 恢复警告，不宣称历史异常已全部消除。

### 上下文容量恢复：已部署，真实压缩后续跑已验证

- 按 9 月 21 日确认的精简方案允许压缩最后完整工具组；超大正文分段归约，空/截断/无进展摘要有限重试后有界裁剪并标记内容省略。不新增原文存储或检索工具，宿主控制规则不可裁剪。
- 容量失败保留 Manager 原 episode 检查点及 builtin 原化身会话链；恢复不重放已完成工具，排队唤醒不得覆盖待恢复现场。原文被容量裁剪后不确认完整人类输入。
- 边界回归先复现 9 项失败，核心 372 项通过；review 补齐持续故障期间新输入保留、跨模式与并发恢复八种组合，最后相关 179 项通过。全量旧失败与时序差异已对照主线，未声称全量绿。
- 9 月 22 日 00:11 完成构建与 Agent 重启，原 run、冻结窗口与每日反思状态跨重启完全一致。此后 8 次真实压缩成功并继续原 episode；首次主请求总输入含缓存从 326142 降至 274408 token，后续也持续低于 320000 阈值。极端分段/裁剪分支仍以定向测试为证，不声称生产触发。每日反思最终主动提交 partial，业务完整验收未通过。

### builtin Worker 请求边界投递与运行观测：已部署，线上观测验收通过

- Worker `w-87a2bcf7` 的主模型调用内部尝试 6 次、历时 5463 秒后以 502 退出，3 条已接受输入始终留在队列；外层 turn 消费没有覆盖内部请求重试边界。
- 按 9 月 21 日确认 [spec](crabot-docs/superpowers/specs/2026-09-21-worker-request-boundary-and-runtime-observation-design.md)，每次实际主推理请求前消费所属队列，覆盖内部重试；首次发送前保护新增输入原文并检查容量，不重跑工具，不更改 receipt、重试策略或 Manager 唤醒。
- 后台显示请求/首包/等待/工具/压缩、尝试次数、待注入输入及最终错误；追加式历史保持 cursor 可见，重启收口未完成请求。页面每 5 秒刷新，保留历史页与选择，失败标明过期。
- Engine 660 项、适配器 66 项、Worker/Harness/trace 定向回归及 Web 23 项通过；review 修复防止运行诊断覆盖 Manager 最近活动和反思错误摘要，相关 215 项通过。扩展测试的旧重试假时钟及受限进程时间测试问题已对照基线复现，未宣称全量绿。
- 9 月 21 日完成主仓同步、全部模块及 CLI/MCP/Web 构建和实例重启；7 个模块健康，线上 Admin 静态资源与新构建一致。真实 Worker 只读接口已返回主请求阶段、模型、尝试次数、开始时间及待注入数；未人工重放事故任务或构造生产投递测试。
- 启动时 Admin 注册发生一次 `ECONNRESET`，通过 MM 内置模块重启恢复；注册失败根因尚未确认，作为独立 follow-up，不混入本次投递修复。

### Manager 活动显示真实性修复：已验证，待部署

- 未结束回合直接展示已记录的未结束步骤、最后执行记录及各自时间；未知步骤不推断为正在执行，运行中的 Worker 触发回合不再折叠进已结束父回合。
- 移除固定绿色“刚刚更新”，分别显示回合数据刷新时间与刷新失败；当前执行器和会话计数跟随轮询。技术详情按实际状态展示，展开及窄屏布局保持可读。
- 30 项页面回归、Web 类型检查和构建通过；Playwright 合成数据验证 1440px 与 390px 下的展示、详情展开、标签切换及刷新失败提示，无横向溢出，正常状态无控制台错误。
- 页面局部显示修复，沿用现有只读 API，不改 Agent 状态、通知或恢复语义；按用户授权验证后直接合入 main，部署状态单独确认。

### Manager 答复投递与收尾修复：限定 Kimi 完整循环验收通过

- Manager 的消息工具说明移除不存在的 intent/ask_human/waiting_human 和旧 loop 语义；短核心补回答复投递、结束及不重复发送责任，保持 299 字和现有 15 项工具面。不改 adapter、共享 handler 或结束状态机。
- 复现先失败；四文件 213 项与 Agent 构建通过。真实 Manager loop 接 Kimi k3 共 6 次请求：两条正常问答各发送一次后结束；重复拒绝、模拟空内容拒绝后均立即结束，没有改写重发。首版未投递失败记录保留，见 `crabot-agent/eval/manager-send-message/RESULTS.md`。
- 仅证明短合成场景；生产空内容校验及原事故长历史不在本批验证内。未部署。

### LLM 首响应统一 10 分钟：实现与定向验证完成，待 PR 审查

- 按已确认 [spec](crabot-docs/superpowers/specs/2026-09-20-kimi-first-response-budget-design.md)，共享首 chunk 默认预算由 90 秒改为 600 秒；idle 保持 120 秒，显式覆盖、取消与连接恢复分类不变。
- OpenAI 两条 fetch 路径的本地响应头/响应体等待预算随之对齐，避免 Undici 默认 5 分钟提前截断；仅转发到当前全局 dispatcher，保留代理热更新，不创建连接池。运行时使用与 shared 相同的 Undici 7，保持安装器 Node 版本兼容。
- 新回归先复现 4 项失败；修改后 timeout、transport、retry、适配器 116 项通过，Agent 构建通过。真实合成请求曾在 99.789 秒返回并成功结束；本次未新增在线模型请求、未修改生产配置或部署。

### 连续相同 send_message 保护：实现与定向验证完成，待 PR 审查

- 按已确认 [spec](crabot-docs/superpowers/specs/2026-09-20-consecutive-send-message-guard-design.md)，共享 Engine 拒绝当前执行中连续同原始参数的 `send_message`，返回简短失败原因，实际 handler 不重复执行；前次失败及第三次重复同样拦截。
- 保留权限优先、调用配对及失败 trace；新外部输入或其它工具打断连续性，内部提示和压缩不重置，状态不跨执行持久化。
- 先复现 4 项失败，再验证 Engine、工具编排、Manager trace、常规循环与恢复共 263 项；Agent 类型检查通过。未执行真实发送、未部署，不能据此承诺模型一定停止重复请求。

### 主控身份统一修复与群聊图片投影：已验证，待 PR 审查

- 按已确认 [spec](crabot-docs/superpowers/specs/2026-09-19-group-latest-image-design.md)，群聊每次主处理请求只附带最后一张入站图，其他图片保留实际链接或占位；在读取前选择，历史与检查点保留原文及轻量引用。
- 覆盖历史、运行中多图插话、Worker 事件唤醒和重启恢复；最新图失败不回退旧图，远程读取沿用 8 秒媒体上限，连接重试复用选图结果；私聊及工具截图规则不变。
- 按用户确认统一修复非人类唤醒身份：群主控绑定完整渠道/会话并持久化，旧群从精确 Channel 查询恢复；私聊沿用可信 Friend 绑定，群发言者不再作为权限/Memory 主体。Worker 通知、任务板及自唤醒的项目授权统一取主控权限，调度管理保留有效私聊 Master 授权，撤权/查询失败不得借用默认执行能力或 public Memory 范围。
- 群绑定恢复和 Worker 来源权限错用先失败后通过；真实 bootstrap 覆盖 Worker、任务板、媒体通知、非人类检查点恢复及旧群升级，另覆盖私聊 Master 降权、权限/联系人查询失败。定向 429 项通过、Agent 构建通过；扩大 Manager 检查的工具文案断言失败已在 main 同样复现，未改无关提示词。完整 diff 已复核，未调用真实模型或私人图片 URL，未部署。
- 新增 group binding 不能直接由旧二进制读取；旧群无绑定且 Channel 查询失败时拒绝猜身份并保留现有检查点。上线后仍需观察真实超时改善。

### 任务板空目标复核：实现与定向验证完成，待 PR 审查

- 最后一项完成、放弃或移走后，当次工具结果提醒 Manager 核实源目标；Admin 更新通知及自省指南补充空目标判断，页面说明事项为空不代表目标达成。
- Store 在同一互斥修改中识别非空到空转换；不自动归档目标、不强制建项或沟通，不新增计时器、持久化状态或权限。
- 任务板、提示装配、通知/恢复/自省及页面共 287 项通过，Agent 类型检查通过；尚未做真实模型行为验收或部署。

### 主控工具按族加载：实现及限定模型对照完成，待 PR 审查

- 按用户 9 月 19 日确认修订原工具精简 spec：memory/messaging/worker/schedule/crabot 按族完整加载；外部 MCP 可列服务、按服务获取或搜索。普通核心 15 项，daily 11 项仅替换发现入口，graph 3 项不变。
- 保留 profile/权限/调用守卫及 episode 追加与重置；内置工具不再进入搜索索引，检索异常不展开全量内置工具。核心/guidance 经责任任务核对无需修改。
- 191 项定向测试及 Agent 构建通过；9 个离线场景明确显示同族多步可少发现调用，单工具/跨族可能多带 schema。首轮 +759 bytes；不是 Provider token 节省证明。见 `crabot-agent/eval/tool-families/RESULTS.md`。
- 用户授权后完成 7 场景/14 轨迹、48 次真实模型请求，无 Provider 错误。记忆三项操作 6→3 轮、输入 -41.1%；4 个可比场景合计 14→12 轮、总 token -9.8%。单项/外部族不保证节省，外部服务先列目录反而多一轮；两条旧版未完成和一对夹具非法 ID 已排除收益统计。夹具续接、参数审计及局限见报告；业务 handler 未执行，未部署、不自行 merge。

### 主控每轮自适应压缩：原始输入保护范围修复待审查

- 9 月 21 日修复容量判断提前收口：同一主请求的完整估算与含缓存真实用量配对，压缩后保留已测低估偏差，继续处理仍超预算的大消息；模型或 adapter 切换重置，未改提示词、阈值、原文保护和持久化契约。Manager 20 条与 builtin 6 条回归先失败后通过，相关 385 项测试及 Agent 构建通过；扩大检查中的四项既有失败在未改 main 同样复现。已按小改动流程发布并部署，原每日反思 episode 从检查点续跑，重启前后 dailyReflection 状态完全一致。模型侧压缩收益和反思全周期仍待终态验收。


- 按 9 月 17 日已确认设计接入 Engine 每轮容量检查，主控只装配输入保护、摘要和批次持久化；超限恢复保留已执行工具结果，不回到 episode 起点重跑。
- 补齐百炼 SSE 永久错误分类与一次有限压缩恢复；新增 usage 越阈值、超限、重复超限、压缩后失败与插话不丢不重回归。定向集合 268 项通过；1 项旧提示词断言在基线复现，后续新增二次超限用例通过；Agent 构建通过。重启测试旧摘要识别夹具同步当前 profile 后 18 项通过。
- 适配器、builtin 执行器和主控集成另 158 项全部通过。本机已部署候选 Agent 构建并正常重启，MM／Admin／Agent 及所有渠道运行，产物校验一致；源码合并仍按 PR 审查流程进行。
- Review 修复失败事件重复入参及复核续跑失败覆盖成功压缩批次；原 envelope 保留待处理责任，下一轮按已保存消息 ID 复用原文，同文新事件仍正常进入。三项复现先失败后通过，定向集合 223 项通过、1 项既有提示词断言失败；Agent 构建通过。
- 9 月 19 日按原 spec 修复过度保护：只保留当前输入原文，输入之间和之后已完成的工具组可由共享 Engine 原位摘要，旧小片段无收益时继续检查后续片段；保存与重启保留输入身份和工具执行进度，不扩大为整轮不可压缩。
- 两项无旧历史的 92 次工具调用回归先失败后通过，涵盖人类请求、定时触发与途中插话；片段滚动摘要、失败部分保存和重启续跑等定向集合 380 项通过，Agent 构建通过。昨晚 207 条真实消息的本地只读投影中，旧边界选不到本轮工具结果，候选选中 82/92 组；使用固定替身摘要，不证明模型摘要质量或反思业务完成。候选未部署，不修改线上水位或冻结目录。

### 每日反思取证与完成闭环：原周期真实验收通过，自动计划仍暂停

- 9 月 23 日 00:24:59（上海），原 run `1021e970`、episode `8f8c90e1` 正式 completed；宿主 validation_errors=[]、confirmation_pending=false，水位由原起点推进到冻结窗口终点 `2026-09-18T18:00:00.006Z`。目录 15010/15010，23 条已选详情完整，无待续详情或未处置缺口。
- 相对本次单次续办前基线，新增 5 条 confirmed 记忆、5 条关系；29 条旧记忆中 28 条仅更新使用/核验统计，1 条另更新 brief/body。无记忆或关系删除，5377 条受保护历史 inbox 逐字段不变，正常 inbox 为空。摘要正文与消息 ID `5a49553c-4b8d-457d-bb2d-483ae59e52ef`、时间在 Admin 实际落库中匹配。
- 原 run、冻结窗口及全部来源引用/顺序保留；1420 条找不到的旧详情按用户授权 skipped，保留缺口和来源，不当作证据引用。每日反思由 Manager 执行，未为取证新增 Worker。Schedule 仍关闭、execution_count=75，验收期间未额外触发。
- 已修复 Harness 历史投影/hash 与 legacy trace 归属误诊断、正常 inbox 筛选及历史 inbox 写保护、提交前引用校验、可推进证据退出守卫、宿主管理分页。13:10 提前 partial 被守卫拒绝后同 episode 继续；无游标实现部署后跨真实压缩继续读到 EOF，无新增工具错误。Provider 502/idle timeout 经既有恢复继续，不计为分页故障。
- 分页实现与定向测试见本文顶部；原 spec、正式协议、实施计划已同步。历史过程和最终对账见 `/private/tmp/crabot-daily-exit-acceptance-20260922/REPORT.md`、`detailed-audit.json`、`final-verification.json`；上轮 partial 及旧失败保留在报告，不再作为当前状态。

### 百炼空 assistant 消息 400：已修复并部署

- 无工具调用的空回复、纯 reasoning 消息保留 `content: ""`，有工具调用时保持原有 null 与结果配对；不清理持久化会话或修改模型配置。
- 三项回归先失败后通过，适配器 66 项与 Agent 类型检查通过；全模块及前端构建完成，重启后 MM／Admin／Agent 健康。原问题会话离线投影的无工具 null 从 35 条降至 0 条，未向 Provider 重放私有历史。
- 独立 follow-up：SSE 错误体解析及 `invalid_parameter_error` 覆盖 type 导致无效重试；Admin 启动复用初始化旧 HTTP 连接导致注册 ECONNRESET，本次仅用临时启动脚本为注册新建连接，收到响应后恢复默认传输，后续普通重启仍可能复现。

### 群聊 Agent CLI 凭据签发：已修复，待部署

- 按已确认群级统一权限契约，仅私聊凭据要求创建者存在于好友表；群聊创建者保留为审计来源，未登记或已删除的好友不再阻断 Worker 启动。
- 先复现群聊签发的两项失败，再验证群聊签发／实时撤权、私聊拒绝、runtime 身份校验及既有群权限和 Admin Chat 回归，共 28 项通过；Admin 类型检查通过。未修改旧 Worker 权限快照，未部署。

### 微信视频号卡片元信息：已实现，待部署验收

- WeChatCommonJar 从卡片 XML 提取作者、描述、媒体数量、时长和尺寸；connector 保存并透传，微信渠道在实时入站、单条及历史查询中统一呈现文字，明确视频画面和音频尚未读取。旧消息降级为视频号卡片。
- 上游 JVM 解析与序列化 5 项、connector 入库/推送/查询等 34 项、微信渠道 95 项测试通过；共享类型构建、connector 类型检查及渠道构建通过。Android 完整构建需在具备微信类库与 SDK 的机器完成；尚未部署或验证新卡片进入真实 Agent。

### 历史查询与 Manager 回复／错误／恢复进度：已合入，待部署

- 9 月 16 日用户确认先修四项：飞书历史查询、episode 回复统计、真实错误透传、连接恢复可见性。
- 飞书查询按 9 月 16 日已确认的 `2026-09-16-feishu-history-query-completeness-design.md` 实现：远端查询、旧私聊只读解析 chat_id、跨页筛选和最新 N 条、20 页预算及明确错误；群聊进群回填保持独立。
- Manager 回复统计限定本 episode，并保留压缩重试与重启续跑的当前回合证据；真实错误进入 trace 和 Channel，通知先脱敏再截断。
- 连接恢复经共享 Engine 进度链路进入 trace 及会话通知，沿用五分钟冷却；Admin 进度为独立 delivery，不消费正式回复 request_ids，也不清除待回复义务。
- Agent 首轮核心 282 项、入站／重启 110 项通过；同步最新 main 后定向复验 391 项通过，新增的提示词文案断言失配已在 main 复现，加上原有技能夹具及旧压缩恢复用例，共 11 个基线问题。飞书全量 279 项及两模块构建通过。8 月 26 日私聊只读实测：本地该日 0 条，新处理器用一次详情解析、两页查询取得 60 条，身份不变且未回填缓存。未部署；重复无效查询治理、max_turns 状态语义另行处理。

### Worker 分支执行与回合结果读取：PR #163 审查中

- 用户指定优先恢复 fork 实际执行能力、修复 `get_worker_turn` 大结果截断，并要求从主控管理执行器的整体职责修订并行引导。已核对 8 月 28 日的明确要求和 9 月 7 日 execution line 同权决定。
- 按[已确认 spec](crabot-docs/superpowers/specs/2026-09-15-worker-fork-execution-and-turn-result-design.md) 发布协议后，在隔离 worktree 恢复 builtin 分支工具、后台结果定向续跑和独立清理；真实本地 Shell 验证主线完成后分支继续、整体停止覆盖所有分支，迟到结果不复活执行线。
- 完成回合原子保存脱敏收尾正文，默认读取结果，过程按冻结范围分页；每页不超过 64 KiB，游标固定回合并重新授权，旧记录和证据缺失明确降级。已应用整体管理职责提示词，中文采用“分支执行/执行分支”，简单操作直接交给内置执行器。
- 关联 32 个测试文件各自最新结果共 657 通过、5 跳过，Agent 类型检查和 diff review 通过。CLI 首轮 194 通过、41 跳过、4 失败：3 项在未修改基线复现，1 项监听时序失败单独重跑通过。未调用真实模型、未部署；测试细节见[实施计划](crabot-docs/superpowers/plans/2026-09-15-worker-branch-execution-turn-result-implementation.md)。
- 审查修复主线失败误杀后台 Shell、`query_worker` 漏返稳定分支 ID，以及 Claude 分支遗漏主线已有的 auto 启动参数。真实生产装配覆盖 Shell 保活后接续、按返回 ID 读取分支证据；原生 CLI 本机夹具验证 Claude/Codex 分支实际写出 42，Claude 定向 12 项回归和类型检查通过。保留终端 seq 兼容，Codex 网络继承差异及历史 receipt/事件字段漂移另记 follow-up。

### Worker 执行行为与项目文档维护：用户确认合入 main 上线观察

- 依据 bot-2 最近三天的消息及 builtin 原生记录，调整无依据设限、局部任务过度分工、失败后的有效推进和按真实结果验收；不以降低拒绝率、工具调用数或测试数量作为成功标准。
- Manager 对持续无效的复用请求停止，确认停止后另起新 Worker；同步修正新建工具说明中的强制复用倾向，以及停止工具说明的旧状态名。没有改变工具接口、权限或状态机。
- 9 月 13 日按反馈删除具体报错及 stdin 诊断特例，保留通用证据与阻塞判断。Manager 使用现有 splitManagerKey 在代码中拆分，再将 channel_id/session_id 作为 JSON 注入，不要求模型解析复合标识。
- 已移除主控决策文档写入口、更新共享 Skill 和压缩规则、修复飞书 history limit 漏传及 Skill frontmatter 解析。定向回归与三模块类型检查通过，未改变权限、状态机或业务项目现场。
- 固定初版 72 个轨迹槽位，修订开发 24、已见案例复查 6；结束不等于通过。保留集发现缺材料却标完成，已用一次通用修订纠正；原评测器存在状态和回执缺陷，Manager 多步验收及盲评未完成，不能宣称泛化改善。
- 后续修复评测器生产工具回执、独立 Worker 状态及逐请求留档，15 项回归通过；同候选追加 12+3 个样本、123 次请求均有记录，模拟纠偏/换新已有推进证据，仍有收尾错误与覆盖缺口。未调生产提示词，未计为整体通过，详见 `crabot-agent/eval/worker-behavior/EVALUATOR-REPAIR.md`。
- 实际运行与文档纠错有产物证据；最终 Skill 已在 Claude 原生读取。修订 builtin 三阶段截止仍 running，Codex 最终包装版实际行为未完整复验，整体离线行为验收未通过。测试 Worker 已停止；完整证据及失败见 `crabot-agent/eval/worker-behavior/RESULTS.md`。
- 9 月 14 日接手复验：修正 Skill 正文断言后，Agent 定向集合各文件最新结果 252 项、飞书 26、Admin Skill 3、评测器 17 项及三模块类型检查通过。三个新 builtin 实跑中，库存汇总与脚本最小修复完成并收口；缺材料场景因上游 502 未验证，范围冗余、Manager 完整链和最终 Codex 仍待验收。候选提示词未改。
- 9 月 14 日用户明确要求直接合入 main 并上线观察，覆盖原先等待完整离线验收和 PR 发布的安排；不改候选提示词，不把发布记为行为验收通过。
- 独立 follow-up：Telegram history 漏传 limit；钉钉分页优先级及正整数校验、微信正整数校验未对齐。本次只修飞书，不扩围。

### 重试切换模型的后续轮次：已修复，未部署

- 共享 Engine 保留重试已接纳的 adapter/model/max_tokens/thinking，执行工具后继续使用新配置；正常调用的快照边界及调用方配置对象不变。
- 新增 4 项回归，3 项先复现旧 Provider 被再次调用；相关定向验证 126 项通过，Agent 构建与 diff review 通过。额外整文件重试测试挂起、测试文件两处类型错误均在未修改 main 复现，未扩围处理。

### Manager 回合来源展示：前端修复完成，未部署

- 历史活动明确区分管理回合、本轮起因、本轮回复与操作，避免把对插话的回复误标为自省来源；原始 trigger 和查询接口不变。
- 22 项定向测试、前端构建、桌面和手机交互验证通过。已结束回合的插话原文补齐仍需后端历史查询支持，本次未扩展。

### 主控与执行器提示词：全文精简已实施，未部署

- 用户确认完整 diff 并要求直接提交推送 main。明确主控负责会话背景、执行器负责自主执行，保留既有授权、并行与分支、事件处置和验收规则；没有调整工具权限、接口或状态机。
- 合并重复的判断与排障要求，删除正文中的工具参数教程、重复子 Agent 清单和 Skill 加载说明；保留真实工具描述及动态 Skill/项目内容。修正 Output 的过时工具指引、finish_task 的回合/任务混淆和子 Agent 状态销毁措辞。
- 固定样例下主控、builtin、每日反思正文分别缩短约 39%、47%、29%；这不是完整请求 token 降幅或模型行为改善的证明。已核对实际工具装配与用户确认稿一致，定向验证见本次提交说明；未做模型行为回放或部署。
- 独立 follow-up：Claude Code/Codex 普通主线仍缺少统一 Crabot 身份说明注入口；聊天记录查询缺陷另行处理。本次只覆盖已确认的提示词及说明精简。

### 主控与执行器内置 Guidance：增量已发布部署，线上行为待观察

- 补齐内置 Skill 退役：删除仍被 Admin 注册的 `memory-graph-linking` 载荷，独立图谱重建已内联规则；每日反思遗漏的增量规则在本轮专用正文中补齐，不再维护独立 Skill。68 项注册/快照回归通过，覆盖旧内置项清理、同名用户 Skill 保留及重启后的持久化；不改变图谱规则、权限或业务执行入口。
- 已确认两个核心与七份工作流归位：任务板概念常驻核心，自省和执行器反馈按场景加载；普通改板直接执行，管理员更新仅带短提示。保持权限、缓存、每日反思及子 Agent 隔离契约；该批正文基线为 ea1103f1；本轮另应用已核对的等待、搜索及每日反思补漏。
- 定向回归、Docker 真实工具链与实际模型对照已完成。真实事故历史六对旧版外发 2 次、候选 0 次；连续五轮旧版外发 3 次、候选 0 次。必要提问、正常交付及自省主动恢复取得实际结果；一条恢复轨迹交付后被预算截断，连续候选三轮未重新查板，限制与全量成本保留在 `crabot-agent/eval/guidance/IDLE-REPLAY-RESULTS-20260918.md`。
- 两条权限反例已核对真实输入：核心和工具说明均明确先核实、缺权限先询问，且 can_spawn=false 已进入模型输入；模型仍误要已有能力或尝试被拒派发。未发现规则漏装或权限门禁漏洞，零 Worker/文件副作用；保留行为失败，不继续叠加同义提示词或宣称整体无回退。
- 按用户指定路线直接发布 main；同步已合并搜索修复后的 330 项定向回归、12 项 Docker 场景及 Agent 构建通过。2026-09-18 15:25 已定向重启本地 Agent，九份编译正文与确认稿一致，健康检查及启动对账完成。尚无部署后的真实自省样本，不将部署成功当作线上行为验收。本轮等待/搜索与每日反思补漏的发布验证另记；完整历史报告和未通过项均保留。

### 临时创建 Subagent：follow-up，待设计

- 用户希望按任务临时创建 subagent，无需先在 Admin 注册固定角色。当前 `delegate_task` 只能派发已注册、启用且对当前 Worker 可见的角色。
- 独立于本次提示词精简，暂不实现；后续明确临时角色定义、模型选择、工具权限与生命周期，再进入设计和验证。

### Manager 工具渐进加载：实现与审查完成，部署及线上验收待执行

- 自省精简、normal/daily/graph 固定核心、本地检索、episode 内追加加载与 MCP 授权守卫已完成；同轮未加载调用拒绝，跨 profile 输入隔离，重启不继承 loaded set、不重放未知副作用。
- 缓存前缀、完整 ManagerKey cohort、episode 边界回退与在途 MCP 一次性执行通过回归；请求级观测区分缺失用量与明确零值，报表不把混合模型、重启或会话切组算成收益。
- 原 Agent 扩大回归 1,389 项、共享流式消费 14 项、Admin 1,252 项、Web 41 项及三套类型检查通过；review 补齐两条 inbound 旧断言，目标 2/2 通过。两份完整 inbound 文件 59 通过、4 条缺少 `tmp-page` fixture 的失败在未修改语义基线同样复现，不计为全量通过。
- 默认 full、Manager 外部 MCP 默认关闭；代码合入不等于部署或完成观察。55 工具语义基线至少 72 小时、7 日影子、指定会话缓存/总成本和业务闭环验收仍待执行，不能以 draft/approve 代替这些发布条件。
- 首次部署加载器版本即生效的变化：daily/graph 工具范围收敛为 8/3 项；无 `channel_id` 的旧群配置备份隔离，群默认仅 memory/messaging，管理员须在已验证的具体群上重新保存所需权限。这些变化不受 progressive/MCP 开关保护。
- 发布前重新核对最新 Manager/每日反思提示词与实际工具面；旧检查点恢复、部分 usage、图谱报告措辞等非阻塞观察及完整验证记录见[实施计划](crabot-docs/superpowers/plans/2026-09-12-manager-progressive-tools-implementation.md)。本轮不部署、不扩量、不顺手修改恢复或权限语义。

### Manager 首次 LLM 响应 reaction：实现与定向验证完成，待 PR 审查

- 按用户修订后的 `2026-09-10-manager-input-reaction-timing-design.md`，初始与追加输入在首次包含它的主处理 LLM 请求完整成功返回后自动确认，不等待工具或 episode 收尾；Channel 与 Admin Chat 同步。
- lane 仍在初始历史提交后放行。首次 token、旧在途请求、仅入队/落盘或请求失败不确认；失败收尾保留的正文与尾部消息在同进程后续成功请求中确认，发送失败或挂起不阻塞、不重试。
- 新时序要求先复现 5 项失败再修复；覆盖初始部分流响应、批次去重、未 drain/已 drain 失败、私聊/群聊/Admin 接线及图片/溢出恢复。
- 定向 380 项通过，6 项缺少 `tmp-page` fixture 的失败在未修改 main `72a6025c` 全部复现；Agent 类型检查通过。尚未部署，飞书验收待合入部署后执行。

### Manager 项目目录记忆：主动查询已验证，正确目录使用未闭环

- 一个真实需求历史重复三次，候选提示词 3/3 先查长期记忆，原提示词 0/3；不等同于目录已找到。
- 接入当前记忆副本和部署版真实检索后，三个查询中两次返回含 Fusion 子目录的记忆，一次被摘要筛选丢弃；Manager 三次均先转查 Worker，尚未观察到读取正文和使用正确目录。
- Worker 回执续跑在平台审批阶段未启动，不计为模型失败。生产提示词及线上记忆未改；后续验收应覆盖实际目录确认与派发，证据保存在本地忽略目录 `crabot-agent/eval/manager-context/out/2026-09-10-project-directory-retrieval/REPORT.md`。

### Manager 交接提示词：代授权版已切换

- 固定历史、目标 Worker、redirect、工具面及插入位置，4 案 × 3 次 × baseline/detailed/identity 得到 36 条完整交接；38 次请求含 2 次零输出超时重试，全部记录保留、无完整输出补抽、无真实工具执行。
- 先隐藏条件评阅再揭示标签：identity 在原权限案例 3 次均比 baseline/detailed 更贴近主控直接委托，其他九组总体接近；关键任务和授权边界保留，但仍残留质疑、催办解释及密集限制，尚未证明泛化。此前批次和越界反例保留。
- 在上述候选基础上，生产提示词加入主控与执行器的双向信息消化规则：不做传话筒，向执行器直接委托，收到执行器授权请求时结合已有意图和边界自行判断；阻碍人类需求的授权行为不再反复向人类索取，由主控代人类向执行器授权。私有评测材料仍仅保留在本地忽略目录。

### Scheduler 定时 instruction、脚本 Schedule 与旧 Supervision 退役：实现完成，待 PR 审查

- 普通 Schedule 按完整目标会话进入 Manager 串行队列；Manager 获得通用 Schedule CRUD，Worker 生命周期不再驱动任何巡检 Schedule。
- 脚本 Schedule 使用独立 Bash runner、active marker 和现有 trace，可选把有界结果投递给同一 Manager；每次触发重新校验 Schedule 与 shell 权限。
- Agent CLI 凭据绑定 exact Worker incarnation 或 legacy task，主线与 query fork 同权；只有 Master 私聊可跨会话管理 Schedule，凭据不进入全局环境或脚本子进程。
- 旧 supervision 生产状态、事件和专用工具已删除，liveness sweep 保留；启动迁移先备份 ledger，只报告无法安全自动重建的旧 periodic 候选。

### builtin Worker 恢复、观测与 subagent 控制：已部署，待完整运行时验收

- 按[已确认 spec](crabot-docs/superpowers/specs/2026-09-08-builtin-worker-recovery-observation-control-design.md) 先发布 Agent v3.14.3；恢复同一 idle 化身的可写 trace，拒绝向已缺失的历史位置续写。
- subagent 终态与退出通知原子持久化，通过 WorkerInbox 确认；ListEntities 按 Worker 归属查询，Kill 命中实际执行者，整体停止仍核验后台实体。
- 真实装配验证两次重启后的工具 trace、无需人类输入的 child 中断唤醒、工具阻塞期间 Kill 和整体 stop unknown。定向扩大回归 268 通过、1 项既有 shell 进程时间测试失败；TypeScript 通过。
- Agent 全量首轮 3209/3251 通过；失败项在未修改基线复现 40 项，其余 2 项并发用例单独复跑通过。本次引入的旧 mock 配置读取问题已修复并对齐基线结果。
- PR #152 review：启动 trace 恢复纳入 Worker 互斥并跳过常驻实例；已持有写者时跳过重复快照，仍校验 cursor。3 项新增回归先失败后通过；相关 114 项首轮 113 通过，1 项目录清理 ENOTEMPTY，adapter 全文件重跑 82 项通过；TypeScript 通过。
- 待决策：上述去重仍保留每轮全量归档的容量增长，改变快照持久化模型需另行确认。follow-up：启动时 idle session 全量常驻；结果文件不可读、非 Worker 退出写盘失败及启动对账提前失败的异常收口，详见 PR #152 review。
- 2026-09-09 已从 main `6ffe4da5` 构建并重启 Admin/Agent；健康检查与 Worker detail/trace RPC 通过，启动对账 failed=0。部署前已备份事故 trace/session/activity/registry，后台补测 PID 86126 跨重启存活。独立测试 Worker 的完整重启验收与旧 trace 缺口的受控接续仍待执行，不将部署等同于历史修复。

### 项目初始化与 Harness Git 检测：实现与验收完成，待 PR 审查

- 按[已确认 spec](crabot-docs/superpowers/specs/2026-09-08-project-bootstrap-git-observation-design.md) 先发布 Agent v3.14.0，
  再接入单一只读 Git Inspector、三执行器启动基线/按需刷新、主线回合记录及 Manager 文件授权。
- 已应用批准的 Manager 初始化/验收提示与共享 Skill v3；CLI 使用独立 stdio MCP 和私有化身绑定文件，
  不扩展 tmp-page、不自动执行 Git 写操作；旧数据缺失基线明确 unavailable。
- Agent/Admin 类型检查、8 个真实模型行为场景、两种 CLI 原生调用及内置重启绑定通过。
  扩大回归 771 通过、10 失败、44 跳过；其中 9 项在原始源码复现，另 1 项 tmux 超时单独复跑通过。
  失败范围与复现证据见对应 plan；运行实例尚未部署。

### OpenAI prompt_cache_key：实现与验证完成

- `openai` / `openai-responses` 请求顶层统一添加稳定 key，按模型与完整 system prompt
  确定性生成；明确排除 `gemini` / `anthropic`，不增加配置或改变现有错误处理。
- 新增 17 项请求回归，覆盖消息增长、适配器重建、重试和切到 Gemini 后的字段省略；
  相关 130 项测试与 Agent TypeScript 构建通过。
- 新适配器向 mirror-xinshu / gpt-6-astra 实测 8 次请求全部成功，Chat 2/4、Responses 3/4
  命中 5632 tokens，原始 usage 与解析一致；运行实例尚未部署。
- 协议 Agent v3.13.1 已先行发布，依据
  [设计 spec](crabot-docs/superpowers/specs/2026-09-08-openai-prompt-cache-key-design.md)。

### Manager 渠道消息逐轮注入：已修复

- 修复 SessionLane 等待完整 episode 导致渠道后续消息无法进入 Manager mailbox 的接线缺口；
  首批输入提交后放行 lane，后续消息进入下一次 LLM 请求，handler 仍按真实结果执行失败兜底与群聊反馈。
- 私聊/群聊、初始化期间/LLM 请求期间到达、延迟 reaction、重发去重及放行后异常回归通过。
  定向 253 项通过；7 项失败在未修改 main 完全复现。Agent TypeScript 检查与构建通过。

### builtin 提示词与 Skill 规则对齐：已实现

- 按确认稿装配 builtin 专属提示词，删除不可用的消息、通讯录、旧任务工具及反思指引，
  保留既有委派、核验、研究持续性与 finish_task 约定；进展、结论、证据和问题清晰说明。
- 完整渲染与确认稿逐字一致，16 种通用 Agent 装配组合保持一致；生产入口覆盖人格、Skill、
  workspace 快照及有无子 Agent，相关执行器回归和 TypeScript 检查已运行。
- 定向测试中的旧 Goal 标题与 ended_reason 断言失败在未修改基线同样复现，未扩围处理。
- 已对齐 writing-plans 的规划交付边界，删除额外执行流程及强制 Skill 依赖；验证 Skill 按当前改动
  和结论范围判断证据有效性，允许复用仍有效的结果，正文与列表简介一致。
- Skill 修复逐字匹配确认稿；注册与子 Agent 绑定等 45 项定向测试通过。

### Manager 重启续跑与处理中回复展示：实现与定向验证完成，待合入

- 补齐 Manager 的 Engine 检查点与启动恢复接线；Worker 启动对账后沿用原会话、episode 和唤醒身份续跑，
  保留完成的工具结果、排队/已消费插话及图片引用。未知工具结果明确 interrupted，恢复机制不直接重执行。
- 在途消息合并 episode 后继续展示真实回复和后续动作；同轮已回复但未结束时显示“本轮已回复，继续处理”。
- 修复 Engine 下一次 LLM 前 messagesRef 未刷新造成的插话快照遗漏；有效检查点不再因 Agent 重启一律 failed。
  无检查点的旧中断记录仍据实收口，既有终态不重放。
- 已覆盖首次 LLM 前中断、已发送结果、连续重启、排队/图片插话、原发起人权限、续跑失败及启动顺序。
  PR review 补齐工具结果并入历史的检查点边界与本轮人类输入的压缩保护；溢出重试、压缩后连续重启及
  插话消息 ID 重建回归通过，后端定向 192 项通过。
  Agent 类型检查、前端 21 项测试与构建通过，桌面/手机 Playwright 状态切换通过。
  扩大检查中的 7 项失败均在未修改基线复现（6 项缺失 tmp-page 测试 fixture、1 项工具面调用次数断言）。

### Manager 取消按空闲时间提前压缩：实现完成，待合入

- 取消空闲超过 5 分钟且旧历史超过 20K tokens 时的 `fold_at_wake`；保留完整请求容量压缩、
  既有溢出恢复，以及 Manager 与 builtin Worker 共用的 Engine 增量压缩器。
- 已按确认方案删除专属阈值和旧历史估算器依赖注入；agent-v3 3.10.1 已先行发布，书面方案见
  [设计 spec](crabot-docs/superpowers/specs/2026-09-06-manager-remove-idle-compaction-design.md)。
  旧实现复现 6 个不必要摘要调用；删除后 361 个定向测试与 Agent TypeScript 构建通过。
- 验证遗留：Registry 工具面唤醒事件测试预期调用 2 次、实际 4 次，在未修改基线 `e7e3ef8a`
  同样失败，作为独立 follow-up；本次 diff review 未发现新增问题，运行实例尚未部署。
- 合并最新 main 后的 Agent 全量测试：3034 通过、63 跳过、23 失败；其中 20 个失败在 main
  基线复现，其余 3 个单独复跑通过。完整对照记录见文档仓实施计划，本次不扩围修复已有测试问题。

### Claude Code 工作目录字符转换：已修复

- 原生会话目录定位对齐 CC 的字符转换规则，将下划线、空格等非 ASCII 字母或数字字符替换为 `-`，
  恢复这些工作目录的 trace、原生活动监听及相关会话读取。
- 固定目录名回归覆盖 trace/cursor、活性时间和追加通知；相关定向测试与 Agent 构建通过。

### Engine 工具调用实时 Trace 与 builtin 异步委派：实现完成，待合入

- 共享 Engine 已先按稳定 `response_id` 发出完整 LLM 响应事实，再按稳定 `call_id` 发出逐工具
  start/finish：Manager 在完整 episode 快照中原地收口 running span，builtin Worker、fork 与后台 child
  以追加式 response/call/result 保证因果顺序和增量 cursor 不漏结果；重启会为已持久但未收口的调用补
  唯一 interrupted result。
- builtin 首次 spawn 的实际 `prompt` 已进入本化身脱敏 trace；`delegate_task` 删除 `sync` schema、提示词
  与运行时 fallback，只在 child 注册并受理后异步返回，旧输入额外携带 `sync=true` 也不会恢复同步等待。
- 正式协议 agent-v3 `3.9.6` 与确认后的 Spec 已先行发布（crabot-docs `4eae35e`）。

### Manager 会话在途消息统一时间流：实现完成

- Admin 只读聚合 Manager 当前上下文、私聊 SessionLane 和群聊 AttentionScheduler，按
  `platform_message_id` 去重后暴露 `queued / processing`；`processing` 只表示消息已进入
  尚未结束的 episode 上下文，不新增运行时状态或持久化副本。
- 会话详情将排队中、正在处理和已处理活动按消息/episode 时间统一倒序展示；轮询不重叠，页面
  隐藏时暂停，旧页面响应不可覆盖新页面；running episode 与对应 processing 消息不重复。
- Spec 与 agent-v3 `3.9.2` 已先行发布（crabot-docs `d44dc8e`）；Agent/Admin/Web 定向测试、
  三包 TypeScript/生产构建及桌面/窄屏浏览器验收均通过。

### 模型目录刷新兼容缺省上下文长度：已修复

- OpenAI/Codex 模型目录缺少上下文长度时省略 `context_window`，避免 `undefined` 导致配置指纹
  计算异常并返回 500；已有数值和字段别名优先级保持不变。回归覆盖真实指纹、落盘和重复刷新。

### send_message 缺 channel_id 的确定性修复改为来源登记：已合入（PR #141，main `c8311d58`）

- 已将发送时的 Channel 枚举与逐实例 `get_session` 探测替换为当前 Manager 的运行时多值索引：
  成功的结构化 messaging 结果登记 `session_id → Set<channel_id>`，缺参发送只做本地查询；
  唯一命中或当前 Manager Channel 可消歧时补全，其余继续原样透传。
- 索引不持久化、不跨 Manager 共享，也不作为权限或当前可路由性的事实源；Loop 回收或 Agent
  重启后自然清空。raw MCP 仍要求显式 `channel_id`，内部观察元数据不进入工具结果。
- 正式协议 crab-messaging v0.3.7 与修订 Spec 已先行发布（crabot-docs `b725b1c`）。

### Agent Engine 自适应增量上下文压缩：已合入（PR #139，main `9be4c5fd`）

- Manager 与 builtin Worker 已共用 Engine 单一批次算法：按当前模型窗口的 80% 规划完整摘要请求，
  遇摘要截断或 Provider 上下文超限自适应缩批；成功批次不回滚，调用方各自保留持久化与生命周期语义。

### Manager 任务板分层、稳定寻址与空闲续办：主体已合入（PR #149），v3 首读迁移待 PR 审查

- 一会话一板保持 Objective/WorkItem 两层：目标记录结果与完成条件，一个目标可有多项当前事项；事项只保留
  状态、可选项目范围、当前判断、下一步和一个主要阻塞。完成或放弃后进入 archive 最终快照，不增加优先级、
  Worker 绑定、决策引用或历史恢复。
- Store 升至 schema v4，为目标和事项生成不可变的 `objective_id` / `work_item_id`，只供 Manager 工具、Admin
  API 和页面技术寻址；标题仍负责语义判断和人类呈现。重命名、移动后 ID 不变，写入目标已过期时明确失败，
  Manager 必须重新查阅并使用当前 ID 重试，不能在失败后声称修改成功。
- Manager 仍只使用 `inspect_workboard` / `change_workboard` 两个工具；Admin 继续整板 revision 保存，Manager
  无需携带 revision。人类保存后只阻止受影响的目标或事项被静默覆盖；会话列表和独立任务板页继续按目标分区。
- Registry 通过临时系统输入提醒 Manager 对照聊天历史和任务板，以人类最新意图为准继续、等待、修订、归档
  或求助；计时规则已由上方“任务板逐项空闲自省”修订。提示不进入静态 prompt、会话历史、Memory 或后续请求；
  允许只读查询或独立侧问执行器，不得向主线催促、纠偏或重复派发。
- 普通文字交付复核改由进程内“待回复义务”门控：仅去重后的直接人类消息建立，只有当前会话 `send_message`
  成功清除；执行器/系统事件、`attention_flush` 不建立，发送失败、跨会话发送、episode 失败和 Loop 回收不清除，
  Agent 重启不恢复。每日反思继续使用独立复核。
- 合并最新 main 后，Agent 定向 220/220、Admin API 3/3、任务板前端 11/11、三包 TypeScript 与前端生产构建通过；
  Docker 确定性评测 20/20（25 次请求），`mirror-xinshu / gpt-5.6-terra` 真实评测 33/33（六轮、12 次请求）。
  全量测试 3182/3200；5 项并发清理失败串行复跑通过，剩余 13 项在干净 `origin/main` 上逐项复现。
- Store 补齐唯一前序 schema v3 的首次读取迁移：在会话互斥锁内补 UUID、按 fence 最后位置映射实体，完成
  v4 全量校验后原子写回；revision 与 notice 不变，非法、歧义或写回失败时保留原文件。相关 116 项测试与
  Agent TypeScript 构建通过；本机三份存量任务板副本迁移成功，revision 不变且二次读取稳定。

### Manager 会话任务板与项目文档共享：已合入（PR #138，main `ab275c14`），边界收口验证完成

- 已确认并发布设计、计划及正式协议（crabot-docs 初版 `753c922`，边界修正 `500a030`）：每个 Manager
  会话一张支持多任务的轻量任务板；任务项以可独立理解的标题和完整当前快照作语义区分，不暴露 ID、
  优先级、修订理由、Worker 关联或决策链接。任务板不自动注入 LLM 请求，也不镜像到 Memory。
- Manager 新增 `inspect_workboard` / `change_workboard` 与 `inspect_project_docs` /
  `manage_decision_doc` 四个窄工具。项目文档工具按当前 episode 原始唤醒主体和 Worker workspace
  实时授权；项目路径、任务板内容和历史会话身份均不能授予访问权。
- `AGENTS.md` / `CLAUDE.md` 规范化为长期相对软链接的一份正文；双缺失保持 absent，历史双正文冲突
  fail loud，仅迁移有私有记录证明所有权的旧 bridge。builtin 注入不可变快照，Claude/Codex 使用
  原生文件发现；revive、fork、handoff 的新化身读取最新正文。
- Manager 提示词只保留一段简明的任务板使用规则；任务板和决策文档由 Manager 直接维护，Worker 只
  查阅决策文档并返回证据；无关任务必须使用新 Worker，要求变化时向仍相关 Worker 发送完整新要求。
  项目/任务偏好进入决策文档，只有跨项目、跨任务长期适用的通用偏好进入 Memory。
- 在 `c8311d58` 基线上重新构建验证：TypeScript 编译通过，定向测试 20/20，Docker 确定性评测
  13/13；`mirror-xinshu / gpt-5.6-sol` 真实行为评测 105/105，八个场景均 3/3，共 171 次脱敏 LLM
  请求且无请求错误。报告未包含 API key、Bearer 凭证或宿主绝对路径。
- 后续 main `79d2ab36` 将执行器派发与任务板建项、查询彻底解耦：建项只看人类事项是否需要后续持续
  管理，派发、改派或续办执行器本身不构成建项或查板理由。该次只修改提示词与工具说明，按人类明确
  决定未重复运行评测；正式协议已同步为 agent-v3 `3.9.1`。

### 事件面收敛（kind 粒度=处置规则粒度，一次物理事实一次唤醒）：已合入（PR #137，main `83da131a`）

- spec `2026-09-01-event-surface-convergence-design`（#136 follow-up ①）；协议 agent-v3
  3.8.0 先行（§4.1/§5.5.3/§5.5.4/§6.3/§9.2/§10.1）。五阶段：P1 唤醒/审计两档成文 +
  删 input_held 死代码；P2 生命周期五 kind 折叠为 `lifecycle_changed{change}`，
  interaction_required/liveness_stall 独立；P3 停止单回执 `operation_settled`（携带落账后
  task_status，首投固化重投读回；stop_verified/死信降审计；补现网缺口 stop unknown 无 bg
  → halted(stop_unverified)）；P4 崩溃单醒 `worker_recovery_required`（投递前校验，已处置
  不唤醒）；P5 回合单通知——enriched `turn_completed`（detail 并入 to/text/summary + 事件级
  task_status）为完成回合边界唯一唤醒，同拍 state_changed 让位，持久化失败回退补发。
- review 修复（`8c2687b3`）：markCrashed 判死降审计改为以「真建了 recovery notice」为条件
  ——停止残局（handoff 第 2 步后重启 / stop unknown 有 bg 的 op settle 后重启）建不出
  notice，无条件降审计会让该次崩溃零唤醒零 §9.2 推送、任务永久静默。
  routeOperationNotification 非 activity 通知补 origin 注入（trigger_type/task_id/outcome，
  prompt 记忆候选判据依赖）。
- **follow-up**：①Admin WorkerDetail `lifecycleActivity` 补 turn_completed 分支（回合边界
  现掉进 technical 列表）；②handoff 内部 supersede stop 的 operation_settled 仍唤醒——
  「一次 handoff 一次唤醒」未完全达成，加免通知标记需走 spec；③operation_settled 首写
  task_status 是投递时现读而非结算时刻钉值（理论窗口，需存进 op 记录，走 spec）；
  ④processStateChange crash 降审计按 recoveryNoticeCreated 对称收口（一行，当前不可达）。

### 任务状态机缩水为 4 态 + manager 停止监督修正：已合入（main `d6a76609`，PR #136）

- 引线：worker `finish_task` 停止后 manager 15/15 零处置，任务静默最长 6 小时直到人类
  追问（trace 核实：turn_completed 唤醒投递准时无丢失）。根因：builtin finish_task 的
  **自报** outcome 被 harness 提升为任务终态 `completed`（协议旧文背书"确证"），监督按
  设计对终态解除武装——系统把可确证的事实（化身退出+自称完成）越权升格为无法确证的
  判断（任务达成）。
- 修正（协议先行：base-protocol 0.2.4 / agent-v3 3.7.0，docs `bb679c9`）：
  TaskStatus 6 态→4 态 `queued/running/halted/closed`——worker 行为只产生事实边
  running⇄halted，停因与自报进 `TaskHaltEvidence` 标注（halt_reason/worker_self_report/
  detail）；`closed` 唯一终态仅 manager/admin 处置产生；`reviveTask` 接续例外退役；
  `finish_task` 自报不再产生终态。存量台账读路径归一迁移（fail-soft+回写）。
- manager 侧：事件渲染结构化（`<crabot-event class=content|blocked|review|info>`）+
  system prompt"你的对话对象是 crabot 系统"心智模型段与四类处置规则（内容类
  "沉默不是合法完成形态"、"自报不等于完成"两要件成文）。弃权防线=prompt 引导
  （机制兜底按用户决策不做，复发时再议）。
- review 4 轮 12 条全部处置：存量台账迁移、periodic_report 在 halted 不被 probe 短路
  吞没、stop 核验 unknown→halted(stop_unverified)+bg 存活保持 running、halted 停因
  有向升级（haltSeverity，良性不得抹掉严重）、stop_verified 处置回执归 info、
  liveness_stall 归 content、admin/web 枚举与 Master Chat 图标同步。
- **follow-up**（spec §11，docs `1a8dbba`）：①worker home 7 天 GC 判据（halted 不再自动
  回收，候选方案需单独 spec 决策）；②机制兜底（弃权复发时的首选方案）。
  （原①事件面收敛已完成，见上方 PR #137 段）

### manager 入站图片视觉注入（P7 拆分能力回退修复）+ get_message 媒体字段：已合入（main `29a25d08` + review 修复）

- 引线：用户 feishu 发图，manager（VLM）回复"媒体句柄解析失败"。trace 定位：channel
  下载/落盘/envelope 渲染全部正常，manager 装配层把图片拦成纯文本标记——P7 拆分时
  worker trigger 流的图片注入（`82f890bd` 首修）没搬进 manager envelope 装配，违背拆分
  spec「差异是策略差异不是机制差异」决策（2026-07-28-manager-worker-agent-split-design §4）。
- 修复（main `29a25d08`）：`manager/image-vision.ts` 注入机制——state 只存轻量图片引用
  `imageRefs`，episode 输入构造时读盘转 ImageBlock；`get_message` 透出
  media/media_url/file_path/handle/status（协议 crab-messaging v0.3.5 随补，docs 直推）。
- codex review 定性 5 条，修复 4 条：P1 base64 随 finalMessages 回写 recent/episode log
  → 注入改为仅 LLM 请求投影，收尾按 originals 映射还原后落盘（回归测试断言落盘无
  base64）；P1 collect 只认 media[] → 补齐遗留单图 media_url/file_path 形态（feishu
  普通单图走 file_path，标记 label 与 formatMediaRef 渲染同源，含完整路径形态）；
  P2 协议未同步 → v0.3.5；P2 读失败一律报"已清理" → 中性措辞「文件不可用，无法查看」。
- **插话带图（第二轮 review P1，用户拍板必修）**：episode 运行中人类插话（turn 间
  drain 注入）带图时原来只有文本标记。engine 侧 `HumanMessageQueueLike.drainPending`
  返回类型本就是 `string | ContentBlock[]`（query-loop 消费点原生支持，零改动）——
  修复全在 manager 侧：`TimedWakeMailbox.drainPending` 对带图插话同步读盘构造
  ImageBlock（远程 URL 同步无法下载，当轮降级为文本标记）；收尾拍平还原规则覆盖
  drain 产物（数组 content 取 text block 原文，base64 不落盘）；`commitPendingHumanInputs`
  补记 imageRefs（按渲染文本里 platform_message_id 属性定位 drain 消息 id），下一
  episode 幂等重注入。协议 v3.6.19（agent-v3）随补。
- **插话远程 URL 预取（第三轮 review P1 修复）**：初版降级把远程图标记改写为
  「文件不可用」——两处错误：误导（CDN 图明明可下载）且改写后文本流入持久化，
  下一 episode marker 精确匹配不到残留死标记。改为 enqueue 时对远程图 fire-and-forget
  预取（`fetchRemoteImage` 8s 超时，WeakMap 按 envelope 引用挂结果），drain 消费已
  就绪结果当轮注入；未就绪/失败**保留标记原样**（不臆断原因），由收尾补记的
  imageRefs 下一轮重试。
- **follow-up**：context overflow 的 force-hot 重试会把插话 envelope 重渲染成纯文本
  且使用 episode 开始时的旧 imageRefs 快照——「插话带图 + 当轮 overflow + 重试」同时
  发生时重试后看不到图。触发需三条件叠加，概率低；且重试时上下文已爆，再注图有加剧
  超限的风险，保守保留现状。

### manager 人类消息 turn 间注入（含 builtin worker 输入 turn 边界投递）：已合并（PR #131 → `28a3ae13`）+ PR #130（已合并 `bad70ce4`）

- 引线：2026-08-29 两起现网案例。① builtin 监控 worker 用 `Output(block=true)` 无限轮询
  （94 turn 连续 3.5h 不 end_turn），manager 三次投递（含 immediate_redirect）压队 43 分钟
  未达——投递消费点实际在 burst 边界（end_turn）；② 用户 19:35:50 发消息，manager 19:36:06
  仍在问旧问题，19:36:47 才处理——`routeHumanWake` 直接 `runWake` 阻塞等前一 episode，
  P7 cutover roadmap D 项「把人类消息接到 enqueueDuringEpisode」的接线在实现中遗漏。
- 契约口径（用户拍板）：投递/注入消费点**一直是 turn 边界**；协议 §5.5「burst 自然结束后」
  为 spec 措辞错误。两份契约文档随修复对齐。
- PR #130（已合并）：builtin worker 输入 turn 边界注入（engine `drainExternalInputs` +
  Output 探针提前返回，投递可见性从小时级降到 ≈2s）+ 协议 v3.6.15（docs `93975cf`）+
  spec 2026-08-20 同步。review 三轮：真实风险 2 项（测试 gate 失效、`[manager input]`
  前缀误标系统通知）已修。
- PR #131（三项门禁均已解除后合入：① 权限立项随 #133 落地（`57b6ea87`）；
  ② §4.1 例外措辞随 docs `ef6888ff` 进协议（admin 0.2.7 / agent-v3 3.6.16）；
  ③ 九审唯一阻塞线程（Admin Chat 注入 fail-loud 冷却 → 占位气泡永久挂死）的前提
  随 #135 占位退役消失，fail-loud 冷却语义保留。merge origin/main（`903ab278`）
  解 CONFLICTING 后触发十/十一审）：
  manager 人类消息 episode 运行中到达时**同步**入
  mailbox 走 turn 边界注入（check→push 零 await，与 routeWorkerEvent 同构原子）；store 提交
  延后到 episode 收尾临界区统一落盘（mutex 内单写者，消除注入 RMW 与收尾 save 的 lost
  update）；attention flush / 私聊 / Admin Chat 的结算与 fail-loud 全部委托被注入 episode
  的真实收尾（占位 result 不参与判定）。六轮 review：真实风险累计 9 项已修（未消费注入
  键在 recent 无=永久丢失；假结算 ×5 渐远；重复来源注入 LLM；RMW 并发；check-to-push
  窗口；占位 result 打掉私聊/Admin Chat fail-loud；catch 分支丢注入；discard 打掉自唤醒；
  currentEpisodeInjected 重复入账致 max_tokens 重试渲染两遍）。六审非阻塞观察已处置：
  删 commitHumanInputs 的 injectedEnvelope 残留（无消费者）、两处注释纠偏、待办池补记
  （见下 2/3）。十审修最后一条真实风险（复核 continuation 失败丢弃 finalMessages 时，
  期间被 drain 的注入人类消息经 scoped drain capture 还原回 mailbox 走自唤醒重投，
  消除「键在文本无」静默丢失，`2a521a02`）；十一审 Approve 后合入。
- **#131 待办与 follow-up 池**：
  1. ~~群聊消息档位随消息~~ → **已定性更正并立项**：原条目「spec 从未定义按发起人区分
     权限」不准确——§3.2.7 与 narrowWorkerPermissions（PR F/J）的既有实现就是按发言人
     区分（reviewer 反驳成立）。用户拍板：**群聊权限群级统一、与发言人无关（含 master
     在群里也按群档位），之前按发言人区分的 spec 视为设计错误**，单独立项推翻（spec
     流程）；#131 在该立项落地前不合入，落地后注入与 primary wake 同档位，权限线程
     前提消失。另：§4.1「首次 LLM/工具调用前原子写入」与收尾提交的字面冲突需协议补
     注入场景例外（措辞随权限 spec 一并确认）。
  2. 注入路径未过 `assertWakeAdmission`——isClosing 关停期间消息被静默收下返回 completed，
     调用方拿不到 fail-loud 信号。~~已落盘不丢~~（六审指出该理由已过期：四审后注入改
     为收尾才落盘）；实际收口路径：优雅停机走 abort → settleInjectedHooks(failed) →
     settle 回调补 fail-loud，通路正常；硬杀才会丢（注入尚未落盘）。后续统一收口。
  3. 结算钩子丢弃窗口——提前 return / `settleInjectedHooks` 之后到达的注入，其 hook 会在
     下个 episode 起始被清掉不触发 → 该批 flush 没人 reportResult。六审补记两个同定性
     入口：a) 重复来源批次（newEntries.length===0）提前 return 时 settle hook **从未
     注册**，该批 flush 永不 reportResult（Admin Chat 侧 claims 在 return 前已登记，
     仍能被 settleUnclaimedAdminChatWakes 结算）；b) 注入落在 runWake 计数 +1 与
     runEpisode 起始同步重置之间时，hook 与 pendingHumanCommit 记录一起被重置清掉——
     消息本身安全（已在 mailbox，作 carried envelope 走正常提交），仅 settle 与
     reaction 回调不触发，窗口窄（恰好落在 mutex 获取那一跳）；c) runEpisode 开头
     「重复来源/空批空转」提前 return（committedHumanMessages===0 且 carriedTexts 空
     且 eventText 空）同样不调 settleInjectedHooks 即返回，且前面隔着 ensureSession /
     load / commitHumanInputs 三次真实 I/O await，窗口比 b 宽（七审补记，定性相同）。
     后果（review 追过 scheduler 实现）：仅 `lastActionTime` 不更新，下一条消息 enqueue 时立即 flush，是
     「更积极」而非「变哑」，可接受。
  4. 注入未被 drain 时的委托值失真——消息实际由自唤醒 episode 处理，却以被注入 episode
     的 repliedToHuman 结算；一次性误报非系统性偏置，可接受。
  5. ~~fail-loud 只闭合了「丢失」~~ → **已修**（eef9f991）：onEpisodeSettled 透传
     routeHumanMessages，私聊/Admin Chat 在真实收尾 failed/aborted 时补发 fail-loud
     （Admin Chat 带 request_id 走 delivery CAS 结占位气泡）。
  6. 尾部未消费输入的 reaction 回调丢失由当前“Manager 首次 LLM 响应 reaction”修复覆盖，见当前状态。
  7. commitPendingHumanInputs 在首个 await 前清空 pendingHumanCommit（六审非阻塞观察）：
     放弃分支里它自身抛错（store I/O 故障）时，catch 的二次调用看到空队列并报
     injectedHumansCommitted=true → 注入既未落盘也不重投。理论风险（收尾时 store 故障），
     后续统一收口。
  8. （#130 遗留）redirect 对 builtin 是否允许 interrupt/腰斩工具；v2 agent-handler 遗留
     （humanQueue/ask_human）清理；Output 超时参数与连续 block 硬性封顶。

### Admin Chat 删占位气泡 + 已接收标记（UX 对齐 channel）：已合并（PR #135 → `d7b62171`）

- 决策（2026-08-30）：直接删除 admin-web「正在思考」占位气泡；admin chat 增加类 feishu
  reaction 机制——人类消息被 agent 消费后打 ✓ 标记，把 UX 与 feishu channel 对齐。
- spec/协议先行 crabot-docs（`66d5a2d` + `9adeb8f`）：spec 2026-08-30-admin-chat-ack-reaction-design；
  protocol-admin 0.2.8（§3.20.2 chat_acknowledge / chat_message_acked / acknowledged_at、
  chat_status 退役）；protocol-agent-v3 3.6.18（§4.1 已接收标记与 Channel reaction 同语义同时机）。
- 实现：web 删乐观占位/8s 轮询/chat_status handler，chat_error → toast，回复一律独立追加，
  user 气泡 ✓ 标记（重连补齐按 timestamp 归位合并）；admin acknowledgeRequests（幂等 +
  未知 ID 静默）经 requestIndex 定位 user 消息打标落盘后推送；agent 人类输入 commit 后
  best-effort chat_acknowledge（复用 onHumanInputCommitted，只对 primary wake 触发，
  mailbox 重投不打标 = channel 无 reaction 兜底语义）。
- @claude review 三轮：一轮修真实风险（删 connected 分支时误删重连补齐，恢复为服务端
  权威合并）；二轮修真实风险（补齐 concat 队尾致提问沉到回复后，改按 timestamp 排序归位）；
  三轮 Approve。遗留 follow-up 见下方待办。
- 验证：web Chat 10/10、web/admin/agent tsc 干净、agent ack 用例 2/2；chat-integration
  重写为落库轮询（占位推送退役）。**需重建重启 admin + agent 生效。**
- #131 阻塞解除：九审唯一阻塞线程（Admin Chat 注入 fail-loud 冷却 → 占位气泡永久挂死）
  的前提随占位退役消失，fail-loud 冷却语义保留；#131 已合并（`28a3ae13`）。

### LLM 429 分类重试 + 重试层扁平化 + 重试期间配置热切换：已合并（PR #134 → `f705b104`）

- 引线：现网事故——z-ai/glm-5.3-flash 额度类 429 触发嵌套双重重试（adapter 层 10 次 ×
  callNonStreaming 10 次 ≈121 次尝试/13+ 分钟 sleep），期间 Admin 切换默认模型不生效。
- spec/协议先行 crabot-docs（`1299870`）：spec 2026-08-30-llm-retry-config-hotreload-design
  （Implemented）；protocol-agent-v3 3.6.17（重试阶段例外、429 分类、单层重试约束、
  invalidation 投递保证）。
- 实现：①429 三分类（额度类 body code fail-fast / Retry-After 有限重试且 60s 封顶、
  超上限按失败 / 无 header 通用 429 限 3 次）；②重试层扁平化（adapter 只留超时，
  唯一重试层 = callNonStreaming，DEFAULT_MAX_RETRIES 10→5，单调用 ≤6 次尝试）；
  ③重试等待响应配置热切换（configGeneration 代数记账 + 边沿 signal 唤醒，
  每次 LLMConfigSwap 换 adapter + model/maxTokens/thinking 参数，消费授予 1 次额外
  attempt 预算封顶 maxRetries，generic429 计数随切换清零）。spec §5.4 复核结论：
  Admin invalidation gate 关闭窗口静默跳过是既有设计，无代码改动。
- @claude review 四轮：三轮各修一条真实风险（worker onConfigChanged 读旧 sdkEnv 的
  notify 时序；一次性 AbortSignal 永久归零退避 → generation 探针方案；变更消费先于
  放弃判定 + 额外 attempt 预算）；四轮 Approve。遗留 follow-up 见下方待办。
- 验证：tsc 干净；engine 628/628 全绿；全量失败与 HEAD 基线逐一对照均为存量
  环境/flaky，无新增。**需重建重启 agent 生效。**

### LLM 重试/热切换 follow-up（PR #134 review 记录，均非阻塞）

- ① `Retry-After: 0`/已过期 HTTP-date 允许 0ms 延迟并绕过通用 429 次数上限
  （可设延迟下限；纯空白值解析缺陷已修）。
- ② onRetry.maxAttempts / admin web「正在重试 N/M」分母随 configSwitchBudget 跳动，
  观测口径与真实配额不一致。
- ③ 死代码清理：streamWithRetry / isMaterialChunk（本 PR 扁平化后仅测试引用）、
  anthropic 429 包装丢失 cause/stack、unified-agent `updateLlmClients`（存量）。
- ④ [理论风险] configGeneration 探针只看代数不看 model_config 是否真变：改
  system_prompt/skills 也触发一次换配置预算；equal-revision 恢复路径同样 +1。
  生产 revision 变更稀疏且有界，量级可接受。
- ⑤ [知情项] 热切换只救当前这一次 LLM 调用：同 runEngine 下一 turn 仍用 loop/episode
  级快照旧 provider，直到 episode/loop 结束才全面换走（spec §2.2 非目标、协议 3.6.17
  已写明）。

### 群聊权限群级统一（与发言人无关）：已合并（PR #133 → `57b6ea87`）

- 决策（2026-08-30）：群聊有群聊的权限，与发言人无关（含 master 在群里也按群档位）；
  推翻 protocol-admin §3.2.7 原按发言人解析的群聊语义。spec + 协议（admin 0.2.7 /
  agent-v3 3.6.16 §4.1 注入例外）随 crabot-docs `ef6888ff` 落地。
- 实现：admin `resolvePrincipalPermissions` 群聊路径提前返回（忽略 sender_friend_id、
  只按 GroupSessionPermissionConfig/缺省 group_default 解析，模板缺失 → minimal）；
  私聊不变；agent 侧无代码改动（唤醒边界照常调 RPC）。
- 关联：落地后解除 PR #131 权限 review 线程前提（注入借 primary wake 档位提权），
  #131 另一门禁（§4.1 协议例外）已随 docs 落地。

### 移除 macOS FDA 放开机制，受保护目录无条件排除：已合并（PR #129 → `3e268439`）

- 决策：FDA 放开机制要求「设 CRABOT_ENABLE_FDA → 系统设置授权 → 重启」，授权动作必须在
  GUI 会话完成，agent 对话 / CLI / launchd 后台宿主场景人类无法即时处理，实际无人走完；
  收敛为受保护目录（~/Library、Desktop/Documents 等 TCC 目录）一律不扫。FDA 话题整体
  往后放（若未来做管理后台 GUI 引导授权，另行立项）。
- spec：crabot-docs `f95b06b`。实现 8 文件 +14/−207：删 fda-check.ts + 测试（探针/启动
  提示/弹设置面板）；getProtectedExcludeGlobs 去 scanProtected 参数，排除无放开路径；
  MM 不再读取/透传 CRABOT_ENABLE_FDA。
- 兼容性：唯一行为变化是「已设变量且已授权」的极边缘机器从放开变排除（spec 确认接受）。
- 验证：crabot-core 172/172 全绿；crabot-agent 全量与主仓基线失败集合一致（9 个存量
  flaky 文件，差异用例两边单独重跑均全过），无新增失败。**需重建重启 MM + agent 生效。**

### finish_task 终态守卫（worker 提前收尾连带杀 subagent）：已合并（PR #128 → `04e2681a`）

- 引线：现网事故（2026-08-28，feishu-fengyan::2mpxa9jb）——worker 在 code_writer subagent
  运行中调 `finish_task(completed)`，化身 exited 连带终止 subagent（stopWorkerSubagents），
  其完成通知又因 killed 状态被 onExit 静默丢弃；turn_completed 被 manager suppress 后再无
  事件，汇报永久落空。根因：finish_task 终态语义当初未定义与 bg-shell/subagent 共存的行为。
- spec/协议先行发布 crabot-docs main（`b5f7ed1`）：拆分 spec §7.5「2026-08-28 实现遗漏修订」；
  protocol-agent-v3 3.1.3（§5.1/§6.4 结构化 finalize 守卫）。
- 实现：`finish_task` 时名下仍有 running bg entity（bg-shell/subagent，复用
  hasRunningBgForWorker 查询口径）→ 不落终态：writeBack 前把 engine 合成的成功 `[exit_tool]`
  改写为 is_error=true + 提醒（markFinishTaskRejected），排空收尾期排队输入（immediate 优先，
  drainQueuedInputs 与既有 pendingInputs 分支共用）后原地续 burst；worker 契约尾巴补「有后台
  命令/子 Agent 在跑时不要 finish_task」。人工 killed 的连带终止 + 通知抑制语义不变。
- @claude review 两条真实风险已修（`0fcae184`）：①打回未排空 pending 队列（bg 通知被推迟、
  immediate_redirect 被饿死）；②协议要求「失败 tool_result」未实现（仅 user 提醒纠正）。
- 测试：builtin-adapter 64/64（新增 4 用例）；tsc 干净；workers/agent 全量失败均为既有 flaky
  （主仓基线可复现）。**需重建重启 agent 生效。**

### 模型槽位收敛 + 上下文/思考强度配置：已合并（PR #127 → `2e67b42e`）

- spec 与协议先行发布 crabot-docs main：spec `e4bc1da`（含 thinking 存储形态修正——ModelSlotRef
  保持纯引用，thinking 独立 map）；协议 `eeba0c8`（base-protocol 0.2.3、protocol-admin 0.2.6、
  protocol-agent-v3 3.1.2）。
- **槽位收敛**（用户决策）：`CoreAgentModelRole` 4→2（powerful/cost_effective）；Manager loop 直接用
  powerful（原"manager 槽 + 内部回退"按用户定性为多余设计移除）；vision 场景（research_collector）归
  cost_effective。存量迁移：槽位引用丢弃+warn（不搬运，防隐式改写保留槽解析）；subagent model_role
  角色引用归一化 vision→cost_effective / manager→powerful（幂等，经既有 seedBuiltin flush 落盘）。
  backup import preflight 收敛 2 key（旧备份含 legacy key fail-loud）。
- **思考强度配置**：`AgentInstanceConfig.thinking`（独立 map，level/custom 互斥；自定义值原样透传，
  数字仅 anthropic）；解析时"强度跟 slot 走"（回落全局默认仍生效）；三 adapter 映射
  （anthropic effort/disabled/budget_tokens、openai+gemini 兼容层 reasoning_effort、responses；
  **Codex 跟随默认保持 medium 现状**）；不做运行时降级，档位不匹配由 Provider 400、用户改档自愈。
- **上下文窗口配置**：`ModelInfo.context_window` 协议本就有字段，补 UI——详情抽屉"上下文"列内联
  编辑（清空=回退默认 200K），驱动 compaction 阈值。
- 分支 `worktree-slot-convergence-thinking-config`（PR #127，3 commits）；新增单测 41 例全绿；
  worktree 全量测试中 main 既有失败与负载 flaky 已逐个甄别标注。
- @claude review（2026-08-28）两条真实风险已修（`f5f430c6`）：①thinking 加进
  readCoreAgentSemanticSnapshot 投影（否则 thinking-only 保存被判 noop 400）；②AgentConfig
  的 getGlobalConfig 拆分容错（placeholder 级失败不再打空表单）。
- anthropic placeholder 措辞已改警示（数字 budget 在 thinking block 回传补齐前不再主动引导，
  见技术债段 ①）。
- **待做**：spec §9 手工验收三项（真实 provider effort 生效 / 128K compaction 提前 / 存量迁移演练）
  需起实例验证；改动横跨 admin/agent/web，需重建重启生效。

### wechat 群聊门控（@ + 引用放行）：已合并（PR #124 → `ffd32e55`）

- 已确认 spec 与计划发布到 `crabot-docs` main（`2631a13` / `d4d9560`）：`protocol-channel.md` 0.1.2
  §4.2 把 only_respond_to_mentions 字面扩展为「定向」语义（定向 = @ Crabot，Channel 可选扩展引用放行；
  feishu 仅 @，wechat @ + 引用）。
- 引用判定走 connector 反查补齐的 `quoted_sender_wxid === puppet.wxid` 精确对照（BOT_INTEGRATION.md
  §type=18 字段契约）；反查失败（字段缺失）直接丢弃，不做名字模糊降级。
- `feat/wechat-group-mention-gate`（PR #124）：module.yaml 开关（default false=行为不变）+ main.ts
  env 链路 + handleWechatEvent 门控（丢弃不建 session 不发布）+ 补齐协议 §6.1 MUST 的
  get_config/update_config。新增 16 用例 + 既有 62 全绿。
- @claude 四轮 review 共 7 条真实风险全部闭环、复审④ approve 后自动合并（squash `ffd32e55`）：
  ①update_config 字符串开关静默 no-op（`ce3f1feb`）②
  x-runtime-path 部分标注致 running 实例配置面板退化——用户确认撤回 spec §4.4 排除项，config RPC
  对齐 feishu 完整模式（`61c93baa`，spec 修订 docs `4c9f724`）③引用消息 agent 侧延迟巡检——
  follow-up（见技术债段）④占位文件漏删；三审 ⑤webhook_port 数字字符串（`edde5577`）⑥运行时
  配置不落盘——follow-up ⑦webhook_secret 请求回调实时读取（启动时快照修复 `72ff8a82`）。
- **人工验证待做**：真实群 ① 普通发言不触发 ② @ 触发 ③ 引用 Crabot 触发（预期延迟一个巡检周期）
  ④ 重启后开关回退 false（已知限制，见技术债③）。需重建重启 wechat channel 生效。

### 群聊响应纪律 prompt：已合并（main `d8ad16c3`）

- v3 拆分退役 Pre-Front Dispatcher 时，群聊静默判断语义（收件人判定优先 / 必须沉默 / 禁止沉默）
  未迁移到 manager prompt，生产实测群成员互聊时 agent 连发多条附和消息（插话正反馈：每次发言把
  群聊巡检间隔重置回 min）。
- 已把判据迁回：`isGroup=true` 的 manager system prompt 追加 `GROUP_CHAT_DISCIPLINE` 段
  （`manager/prompt.ts`），判据逐条来自 2026-05-19 / 2026-05-15 spec 的 dispatcher 群聊 triage，
  信号形态对齐 `formatChannelMessageLine` 渲染；另补 v3 新形态语义「刚发过言后不接话茬」。
- `isGroup` 走 `promptInputs` 通道（principal 缓存的 sessionType）；私聊 / 系统线程 / 每日反思
  装配结果与改动前逐字节一致（测试钉住）。改的是 agent 源码，需重建重启 agent 生效。

### P6 与后续 Worker 运行链：已合入

- P6 Slice 0～D 及模块关闭已由 PR #90、#92、#94、#97～#99 完成；统一 Worker Runtime、重启恢复、
  subagent 可观测性、用户级 CLI 安装、本地工具进程隔离、同步输入、activity 错误证据、内置能力归属和
  启动轻量对账随后由 PR #111、#113、#114、#117～#122、#125 完成。旧分支状态、逐轮 review 和当时
  测试数字不再保留在当前进度文件中，详见 Git 历史及对应设计。
- 当前不变量：Manager 负责决策和人类投递，Worker 负责实际执行；输入投递、原生 activity、化身状态、
  回合交付和任务关闭分别保留真实证据，不以 `idle` 或 Worker 自报替代 Manager 判断。

### Manager / Worker v3（已生产运行，背景）

- PR #76～#89 完成 CLI worker 输入/活性/权限/ManagerKey、legacy loop 退役、bg-shell durable notification、worker-scoped MCP、Admin Chat assertion、会话隔离与 v2 只读导入；生产切换见里程碑归档（`git show 49b9cb4:PROGRESS.md` 有完整细节）。

## 当前 follow-up

- **飞书其余 RPC 错误码**（PR #164 审查）：`get_message` 等旧路径仍通过 `throwError` 抛普通 Error，
  经 `formatHandlerError` 后会变成 `INTERNAL_ERROR`。后续按方法补 RPC 边界回归并修正；本次已修的
  `get_history` 路径使用 `RpcError`，不把其它 Channel 方法并入四项修复。
- **历史查询入口复用**（PR #164 审查，当前不可达）：`ContextAssembler` 的 `assembleFrontContext` /
  `assembleWorkerContext` 在生产代码中无调用方；若重新启用，需先处理远端历史查询失败被吞为空上下文的问题。

- **Manager 注入批内去重**：`enqueueHumanWakeDuringActiveEpisode` 先整批 filter 再更新去重键，
  同一批内重复的 `platform_message_id` 会重复进入 LLM 文本；跨批重发去重正常。渠道初始化攒批
  回归已复现这一既有缺口，需单独补批内重复输入回归并修复，不影响本次 lane 放行时机修复。

- **Manager 重启续跑 PR #147 review（非阻塞）**：身份绑定存储异常下恢复准入的失败收口、启动对账中
  关停时恢复 gate 的释放、磁盘异常下邮箱入队与重投的原子性，以及大上下文同步检查点写入的性能测量。
  投递成功但结果未落盘仍属于 interrupted/unknown，恢复不承诺外部副作用 exactly-once。

- **任务板 Admin Web 共管 review 遗留（均非阻塞）**：①任务板 notice 派发已失败后，重试调度本身若再读写
  `workboard.json` 失败会产生未处理 Promise；②中途注入失败后的同进程重投只依赖下次唤醒或重启；③大量
  archive 后 fence 的提示未明确要求查询 archive，列表全量读任务板也会随会话数线性放大；④补齐后台页面不轮询
  的组件测试。持久历史中移除系统提示后留下的孤立 assistant 回合仅在空 recent 的罕见状态可达，另行评估。
- **`spawn_worker.workspace` 无效可选值容错**：真实上下文评测的无关任务场景前两轮分别传入不存在路径
  和空字符串，工具拒绝后模型省略参数并成功重试，三轮最终均创建新 Worker。需独立评估 schema 或参数
  修复层是否应把无效可选值视为省略，以减少额外模型回合；不阻塞任务板与偏好分流上线。
- **启动对账 PR #125 review 遗留**：① `realignAliveIncarnation` 矛盾修复硬写 `running`（理论风险：
  矛盾+idle 场景会被 sweep 误报一次停摆，触发面窄）；② `ensureInteractionInspected` 先清标记后执行，
  探测抛错时该次重检丢失（与合入前行为一致）。
- **测试基建 `detectTmux()` 缺陷（PR#125 调查中发现，需单独立任务）**：probe session `exit 0` 立即退出使 tmux server 消亡，`kill-server` 失败被 catch 后恒返回 false → `skipIf(!tmuxAvailable)` 的真实 tmux 测试（codex/claude-code 的四轮/五轮 review PoC 组）在部分环境从不执行；强制启用后 PoC②（rollout 内容 id 校验）、PoC③（重启后 resume 撞号）实测为主仓同样挂的预存失败。这使相关回归长期静默跳过，PR#125 首轮验证的"codex 全绿"即由此产生假阴性。
- **builtin resume 后 native activity 收集静默失效（w-7e31305e 调查，诊断日志已合入 main `2d2a2714`，待部署定位断点）**：resume 后 22 分钟活动收集全部静默失败（native-activity store 零写入），恢复后靠一次性全量补收兜底；任务执行本身不受影响。span 写入（appendTurn）与收集信号（onNativeActivity）同点触发、收集成功必然写盘，故失败点在 collect 链路的某条无日志静默 return。已做：守门分支化 + 源不可用（unavailableReason）留痕 + builtin readTrace 对齐 cc/codex 语义。**下一步**：部署后复现时看 agent stderr 的 `native activity collect skipped` 日志定位具体分支，再针对性修复。附带确认：Output 工具 block 600s 是 worker 传参 `timeout_ms=600000` 所致，非 bug。

### P6 遗留 follow-up

- **Worker onboarding / 选择器**：真实 pane 内失效尚缺实现级归因；verification binding 仍按整份 Worker
  配置 revision 失效；operation 占位、断言临时文件、终态时间、403 body、孤儿 Provider、代理出口、
  operation TTL，以及选择器 fence 的 revision/barrier 测试仍需分别评估。

### 技术债与既有 follow-up（P6 后或并行确认）

- **admin-chat ack PR #135 review follow-up（2026-08-30，均非阻塞）**：①附件路径的 ✓
  打标竞态——chat_message_acked 若早于 HTTP 响应返回到达则遍历不到本地消息（刷新经历史
  恢复，量级极小）；②附件路径的 ✓ 不经重连补齐——fresh 按 message_id 去重跳过已知的
  服务端 UUID user 消息，断连期间丢的 ack 推送补不回（刷新恢复 = channel 无 reaction
  兜底）；③handleChatAcknowledge 不校验 request_ids 类型（agent 唯一调用方恒传数组，
  同模块既有风格）。
- **finish_task 守卫 PR #128 review follow-up（2026-08-29）**：①常驻型 bg-shell（如 dev
  server）在跑时 finish_task 会被守卫永久拒绝，只能靠提醒引导 worker 先 Kill——需确认这是
  期望语义，必要时写进守卫文案或文档；②打回暂无次数上限（排空修复后重试循环由 bg 通知驱动、
  天然有界），现网若观察到连续打回再收紧；③crashed 路径的 subagent 连带终止与通知抑制维持
  现状，是否改为留活自愈（subagent 完成通知经透明接续更快唤醒）待评估；④窄竞态：subagent 已
  完成、通知在途时 finish_task 放行，排队通知进 dead-letter（review 记录不改）。
- **manager 压缩 hardCap 接模型 context_window：已合并（PR #132 → `ac09fd4d`）**。worker 侧
  阈值本就按 `context_window × 0.8` 生效（未设置回退 200K）；manager 自管压缩此前是写死常量
  （fold 20K / hardCap 160K）且 bootstrap 从未传 contextWindowTokens。现 `hardCapTokens` 从
  manager 实际模型（powerful 槽位）窗口推导（floor(window×0.8)，未配置回退现状常量），
  thunk 每 episode 解析（§11 热更语义）；当时保留的空闲 20K 折叠规则由本次取消方案删除。
  spec：crabot-docs `2026-08-29-manager-compaction-model-window-design.md`（`4eece36`）。
  **需重建重启 agent 生效。**
- **槽位思考强度 PR #127 review follow-up（2026-08-28）**：① anthropic 数字 budget 档位
  （`thinking:{type:'enabled',budget_tokens:N}`）会开启经典 extended thinking，但
  anthropic-adapter 流处理只消费 text/input_json delta，thinking block 与 signature 既不产出
  也不回传——≤4.5 老模型 tool loop 第二轮大概率 400；触发需「anthropic + 老模型 + 主动填数字」
  组合且 fail-loud；placeholder 措辞已改警示（引导用户用枚举档位），block 回传支持属后续 spec。
  ② 数字 thinking_custom 的
  format 校验是保存时一次性判定：槽位无模型引用时事后换全局默认 Provider 不会重校验，
  `thinkingEffortValue` 对 number 返回 undefined → 静默退化为跟随默认（协议已知边界）。
  ③ backup import 对 legacy 槽位 key fail-loud 拒绝 vs 启动迁移丢弃+warn 的恢复体验不一致
  （有意为之，灾难恢复场景用户需手改归档 JSON，观察是否值得放宽）。
- **核心配置 revision 启动自检 fail-open：已合并**（PR #126 → `edab960a`）。PR #122 投影变更
  撞上一次性 rebaseline 申报通道锁死生产后，按 spec（crabot-docs
  `2026-08-28-config-revision-startup-fail-open-design.md`、protocol-admin 0.2.5）把启动漂移
  改为警告 + 重记账继续，marker 申报机制全链路退役；outbox 恢复/两阶段提交/seqlock/cutover
  gate 未动。部署约束：实例需重建重启后生效，升级不再需要任何申报动作。
- **wechat 群聊门控 PR #124 review follow-up（2026-08-28）**：① agent 侧注意力调度只对
  `is_mention_crab` 做即时唤醒（`attention-scheduler.ts:62` flushNow），引用放行消息要等一个巡检
  周期（2-30min）——「@ 与引用同等即时唤醒」是 protocol-agent-v3 §4.5 调度语义变更，需单独 spec
  （含引用放行是否算 replied/重置间隔）；落地前人工验收项 ③ 预期为触达但延迟一个周期。② feishu
  channel 存量问题：module.yaml 声明 `type: string` 而 `handleUpdateConfig` 只认 boolean，Admin
  热改开关静默 no-op（SchemaField enum 分支回传 string，全链路无类型还原），与本 PR 修复同款。
  ③ **channel 运行时配置不持久化**（feishu/wechat 同款存量，wechat 侧随 PR #124 打开此路径）：
  Admin `update_config` 只 RPC 落模块内存不写实例配置，模块任何重启即回退 env（wechat 门控开关
  缺省 false 回退方向不安全；feishu 默认 true 回退安全）。收口方向：update_config 成功后按
  `x-runtime-path` 反向映射回写 local-config + 明确配置真相来源，feishu/wechat 一起收口，需独立
  spec（持久化模型变更）。spec `2026-08-28-wechat-group-mention-gate-design.md` §9 已明示该限制。
  同源收口项（PR #124 三审补充）：`get_health` 读可变 config，未重启时健康视图显示未生效值，
  收口时改读启动快照；`webhook_port` 校验补 65535 上限；门控 drop 日志在大群的量评估。
- **telegram 群聊门控**：`group.only_respond_to_mentions` 协议已有契约，feishu / dingtalk 已实现，
  telegram 缺失（wechat 已随 PR #124 实现）。
- **内置能力归属完成后的后续设计**：当前能力归属 spec 实现并验收完成后，再依次处理三项独立设计：Schedule 支持受控的无 LLM operation，并用其承载 `Memory.run_maintenance("all")`；Manager 获得按 domain 枚举、复用既有权限/确认/undo/审核/脱敏语义的结构化 Crabot 管理工具面；清理活跃代码中会被误解为第三种 Agent 的遗留模块容器命名。三项均不得并入当前能力归属实现。
- **Worker/subagent trace 写点的同类硬截断**：`agent-handler.ts`（`.slice(0, 200/500)`）与 `unified-agent.ts`（`.slice(0, 300)`）对工具 span 摘要仍用整段硬截，与已修复的 manager episode span 同模式；目前无消费方受害（episode 投影不读这些 trace），若未来对其启用结构化提取应先改造为 `span-summary.ts` 的字段级截断（2026-08-27，`7cd86abf`）。
- **移除 Agent 内部 legacy `roles` seam**：`AgentLayerConfig.roles` 是 v2 前多 Agent 时代残留（正式协议从未包含），现仅作内部测试 seam/恒真分支；应替换为显式的 worker-layer 开关后删除。
- **普通 Channel 在 Manager 接收前的跨重启恢复**：未进入 Manager 的 Channel/lane 内存缓冲仍不在本次检查点覆盖范围；若需保证这一阶段跨进程投递，另行处理。2026-09-06 核对确认已提交的原始人类输入保留在 Manager history，缺失的是未完成 episode 主动续跑，见当前修复。
- 失败 Manager episode 的通用带退避 mailbox retry；跨 session 代发目标 Manager 持久注记（§4.2）；Codex provision `auth.json` 错误吞没；P8 调试工具/内部文档重写。
- Claude project-scope MCP 文件（已接受边界）；权限 schema 纪律（新增 schema 前先迁移历史 worker context）。
- Admin source manager 的完整两阶段回滚：当前 mutation 源写入失败且内存态已推进时，靠重启恢复 fail-loud 兜底；各 manager 的事务性回滚（磁盘为准）另行设计。
- claude-review workflow 已修 retry 阶梯（main `55f9f3a`）：Verify attempt 1/2 加 `continue-on-error`，否则首次未提交 review 直接跳过 attempt 2/3。
- reviewer bot 的 OAuth token 有 session 配额（约 10 轮高强度 review 后触发 "session limit"，按 UTC 时间窗口重置）；配额耗尽时 review run 会即死，等重置后重触发即可。
- `handleGetAgentConfig` 的 epoch 有界重试会整体重放 MM verify/get_module 往返（失败模式下最多 ~26 倍验证调用）；后续可把重试收缩到解析段内部。
- Admin Web SubagentEditor 的 `crab_messaging` 开关置灰（下发时被协议硬置 false，UI 与行为不一致）。
- tests 未进入 TypeScript type-check 的债务；Agent 4 个 macOS 基线失败的独立校准。

### 非主线历史候选

备份导入 Plan 2、Memory 压缩/去重/混合检索、Windows 进程树、Claude Code 容器化/沙箱等需分别重新确认，不是当前已批准计划。

## 里程碑归档

| 日期 | 里程碑 |
|---|---|
| 08-13 | P6 Slice 0 开 PR #90：核心 Agent singleton、runtime bearer identity、authenticated config pull、management-only cutover、durable config revision、降级启动自愈；两轮 @claude review 意见全部修复，全模块测试基线刷新（Admin 1139/1139 首次真正全绿）。 |
| 08-11 | PR #86（merge `9546bae`）生产 cutover：2696 条 v2 task 一次性只读导入，legacy continuation、Admin Chat assertion、会话隔离与 Claude/Codex 真机 E2E 通过。 |
| 08-09～10 | PR #84 worker-scoped MCP capability；PR #82 CLI 交互输入提交；ManagerKey 会话台账与 v2 legacy 只读导入完成。 |
| 08-01～09 | PR #80 legacy 执行/恢复控制面退役 + builtin bg-shell durable delivery；PR #77/#78 Claude Code 真机修复；worker 活性信号纠偏。 |
| 07 月 | Manager/Worker P1～P5+P7 主链完成（adapter、ledger/harness、manager loop、read model、scheduler 路由）；agent-venv、subagent 模型实时解析。 |
| 06 月及更早 | Engine V2 + Provider 直连（LiteLLM 移除）、Memory v2、原生飞书、Master Chat、备份导出、Admin UI 等；详见 `git show 49b9cb4:PROGRESS.md`。 |

## 当前架构真相源

为避免本文件复制并腐化架构说明，以下内容不再展开：

- 项目开发与流程规则：根目录 `AGENTS.md`。
- 正式模块契约：`crabot-docs/protocols/`（当前版本以各协议文件头为准）。
- 设计决策与实施计划：`crabot-docs/superpowers/specs/` 与 `plans/`。
- 开发、部署、调试说明：`AGENTS.md` 与 `crabot-docs/guides/`。

- PR: https://github.com/smilefufu/crabot/pull/252
