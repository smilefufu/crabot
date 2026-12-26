---
name: harness-wrapped-report
description: 按需基于 Crabot Harness 模型 Token 用量与协作画像自我认知（inspect_crabot view=usage），生成交互式视觉年度报告、阶段复盘卡片或定时用量简报
---

# Harness Wrapped Report（按需年度/阶段视觉报告与用量推送）

当用户向 Crabot 询问**模型 Token 用量、协作画像、阶段复盘、每日/每周用量推送**，或要求生成一份**花哨的年度报告 / Wrapped 纪念卡片**时，遵循本技能规程。

## 1. 读取权威底座数据（自我认知）

1. 主控加载 `crabot` 工具族后，调用只读自省工具：
   - 指定预设周期：`inspect_crabot({ view: "usage", period: "today" | "7d" | "30d" | "year" | "all" })`
   - 或自选起止日期：`inspect_crabot({ view: "usage", start: "YYYY-MM-DD", end: "YYYY-MM-DD" })`
2. **双轨精度披露纪律（必须遵守）**：
   - 返回结构中的 `totals.precision` 区分了 LLM 接口原生返回的精确值（`exact_tokens` / `exact_calls`）与 Provider 未返回 `usage` 时的本地分词估算值（`estimated_tokens` / `estimated_calls`）。
   - 当 `totals.precision.has_estimated === true` 时，汇报或渲染页面时必须如实标明精确覆盖率（如 `精确 X + 本地估算 Y（精确覆盖率 Z%）`），不得把估算值伪装成账单级精确计费；调用次数（`call_count`）、工具调用数（`tool_call_count`）、活跃天数（`active_days`）均为 100% 精确统计。

## 2. 按场景分流交付

### 场景 A：日常问答或每日/每周定时简报推送

- **即时问答**：直接用简洁表格或要点总结总 Token、缓存命中率、主力模型排行、执行器分工占比（Manager vs Worker）以及协作画像标签（`persona`）。
- **设置每日/每周定时推送**：使用 `create_schedule` 创建一条 `instruction` 计划任务（如每天 21:00 或每周一 09:00），指令内容写明：“调用 `inspect_crabot({ view: 'usage', period: 'today' })`（周报用 `'7d'`）读取 Harness Token 用量与协作画像，发送精炼简报。”

### 场景 B：按需生成花哨的年度/阶段视觉报告（Wrapped 交互页与分享卡）

当用户明确希望要一份“花哨报告 / 年度报告 / Wrapped / 纪念卡片 / 可视化复盘”时：

1. 主控先用 `inspect_crabot({ view: "usage", period: "year" })`（或用户指定的日期区间）取出完整 JSON 数据。
2. 委托执行器（`spawn_worker`）调用 `tmp_page_create` 生成一个**零外链、100% 自包含（HTML + 内联 CSS + SVG）的交互式视觉报告页**，包含以下四幕卡片与主题切换器（`复古画报 Editorial` / `极客终端 Terminal` / `瓷光卡片 Bento` / `年度小票 Receipt`）：
   - **01 · 总览封面（Overview）**：统计时间窗、Harness 总 Token、未缓存输入 / 缓存命中 / 输出拆分、缓存命中率圆环、双轨精度徽章、活跃天数与最长连续协作天数。
   - **02 · 模型与执行器阵容（Models & Harness）**：Top 模型 Token 占比横条、主控（Manager）与各执行器（Builtin / Claude Code / Codex / Subagent）分工比例、工具调用总数。
   - **03 · 活跃节律（Active Rhythm）**：24 小时本地时区活跃分布柱状图、峰值协作时段（`persona.peak_window`）、按天趋势火花线。
   - **04 · 协作画像（Collaboration Persona）**：画像称号（指挥官型 / 架构师型 / 深夜极客型 / 高密冲刺型 / 深度推演型 / 探索者型）、委托深度、缓存复用率、单轮思考密度与专属寄语。
3. 执行器核验页面可访问后，由主控将 `tmp-page` 链接连同 3 行核心亮点摘要发给用户。
