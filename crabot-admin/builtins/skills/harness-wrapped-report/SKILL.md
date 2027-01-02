---
name: harness-wrapped-report
description: 基于主控传入的 Crabot Harness 用量与协作画像 JSON 数据，生成零外链、多主题交互式年度/阶段 Wrapped 视觉报告页并通过 tmp_page_create 发布验收
version: 1.0.0
---

# Harness Wrapped Visual Report（执行器渲染规程）

本技能仅面向**主线执行器（Worker）**使用：当任务背景中提供了 Crabot Harness 用量与协作画像 JSON 数据，并要求制作一份交互式视觉年度报告、阶段复盘页或纪念卡片时，遵循以下规程。

## 1. 输入校验与双轨精度披露纪律

1. 核对任务上下文中传入的用量与画像 JSON（包含 `window`、`totals`、`by_model`、`by_actor`、`by_channel`、`daily_series`、`hourly_rhythm`、`persona`）。若缺少数据，明确汇报缺口并停止，**不得编造数字**。
2. **双轨精度披露（必须遵守）**：
   - 检查 `totals.precision`：它区分了接口原生精确返回的 `exact_tokens` / `exact_calls` 与 Provider 缺失 `usage` 时的本地确定性估算 `estimated_tokens` / `estimated_calls`。
   - 当 `totals.precision.has_estimated === true` 时，页面首屏与精度徽章必须如实标明精确与估算拆分及精确覆盖率（例如 `精确 X · 本地估算 Y · 精确覆盖率 Z%`），不得将估算值伪装为账单级精确计费；同时标明调用次数（`call_count`）、工具调用数（`tool_call_count`）、活跃天数（`active_days`）均为 100% 精确统计。
   - 若 `by_actor` 中包含 `memory`（记忆模块）或 `claude_code_worker` / `codex_worker` / `subagent` / `builtin_worker` / `manager`，需如实呈现各角色分工。

## 2. 页面构建规范（零外链、100% 自包含）

生成单个完整 HTML 文件（**内联全部 CSS、JS 与 SVG，严禁引用任何外部 CDN、字体、图片或脚本**），适配桌面端与移动端视口，内置 4 套可一键切换的视觉主题：
- `复古画报 Editorial`（暖纸底色、高对比衬线标题、编辑部刊号排版）
- `极客终端 Terminal`（深色暗底、等宽数字、荧光状态点与命令行标尺）
- `瓷光卡片 Bento`（浅灰瓷面网格、圆角卡片、柔和阴影与高信息密度）
- `年度小票 Receipt`（热敏小票锯齿边、虚线分隔明细、账单式汇总）

页面需包含以下四幕核心视图（支持顶部 Tab / 主题切换与平滑滚动）：

1. **01 · 总览封面（Overview）**
   - 统计时间窗（`window.start_date ~ window.end_date`、`window.timezone`）
   - Harness 总 Token、未缓存输入 / 缓存命中 / 输出拆分、缓存命中率 SVG 圆环
   - 双轨精度徽章（100% 原生精确 vs 双轨精确+估算明细）
   - 活跃天数、最长连续协作天数与当前连续天数
2. **02 · 模型与执行器阵容（Models & Harness）**
   - Top 模型 Token 占比水平条（同时标注模型 ID、供应商名称与精确/估算/混合标记）
   - 各角色分工占比（`manager`、`builtin_worker`、`subagent`、`claude_code_worker`、`codex_worker`、`memory`、`system`）与工具调用总数
3. **03 · 活跃节律（Active Rhythm）**
   - 24 小时本地时区活跃分布 SVG 柱状图与峰值协作时段高亮（`persona.peak_window`）
   - 按天趋势双色堆叠柱状图（区分原生精确与本地估算，确保每日总高不超过轨道 100%）
4. **04 · 协作画像（Collaboration Persona）**
   - 画像称号（`commander` 指挥官型 / `architect` 架构师型 / `night_owl` 深夜极客型 / `sprinter` 高密冲刺型 / `deep_thinker` 深度推演型 / `explorer` 探索者型）
   - 委托深度（`delegation_ratio`）、缓存复用率（`cache_reuse_ratio`）、工具密度（`tool_density`）、单轮均耗（`avg_tokens_per_call`）与结合真实数据的精炼复盘寄语

## 3. 发布与自检交付

1. 调用 `tmp_page_create` 发布生成的自包含 HTML 页面（同步遵循 `tmp-page` 技能约定）。
2. 验证返回链接可正常访问、页面无 JS 报错、无外链资源、数值与传入 JSON 一致。
3. 将 `tmp-page` 链接连同 3 行核心数据亮点摘要返回给调用方。
