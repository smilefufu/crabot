/**
 * 预置厂商定义
 *
 * 提供常见 LLM/Embedding 厂商的预配置信息
 */

import type { ModelInfo, PresetVendor } from './types.js'

/**
 * 阿里云百炼（DashScope）静态模型列表
 * DashScope OpenAI 兼容模式不支持 GET /v1/models，需要维护静态列表
 * 参考: https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope
 */
const DASHSCOPE_MODELS: ModelInfo[] = [
  // ---- LLM: 千问商业版 ----
  { model_id: 'qwen-max', display_name: 'Qwen Max', type: 'llm', supports_vision: false, context_window: 32768 },
  { model_id: 'qwen-max-latest', display_name: 'Qwen Max Latest', type: 'llm', supports_vision: false, context_window: 32768 },
  { model_id: 'qwen-plus', display_name: 'Qwen Plus', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwen-plus-latest', display_name: 'Qwen Plus Latest', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwen-turbo', display_name: 'Qwen Turbo', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwen-turbo-latest', display_name: 'Qwen Turbo Latest', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwen-long', display_name: 'Qwen Long', type: 'llm', supports_vision: false, context_window: 10000000 },
  // ---- LLM: 千问3系列 ----
  { model_id: 'qwen3-max', display_name: 'Qwen3 Max', type: 'llm', supports_vision: false, context_window: 32768 },
  { model_id: 'qwen3-max-latest', display_name: 'Qwen3 Max Latest', type: 'llm', supports_vision: false, context_window: 32768 },
  { model_id: 'qwen3-plus', display_name: 'Qwen3 Plus', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwen3-plus-latest', display_name: 'Qwen3 Plus Latest', type: 'llm', supports_vision: false, context_window: 131072 },
  // ---- LLM: 千问3.5系列 ----
  { model_id: 'qwen3.5-plus', display_name: 'Qwen3.5 Plus', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwen3.5-plus-latest', display_name: 'Qwen3.5 Plus Latest', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwen3.5-flash', display_name: 'Qwen3.5 Flash', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwen3.5-flash-latest', display_name: 'Qwen3.5 Flash Latest', type: 'llm', supports_vision: false, context_window: 131072 },
  // ---- LLM: Coder 系列 ----
  { model_id: 'qwen3-coder-plus', display_name: 'Qwen3 Coder Plus', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwen3-coder-plus-latest', display_name: 'Qwen3 Coder Plus Latest', type: 'llm', supports_vision: false, context_window: 131072 },
  // ---- LLM: 推理模型 ----
  { model_id: 'qwq-plus', display_name: 'QwQ Plus', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'qwq-plus-latest', display_name: 'QwQ Plus Latest', type: 'llm', supports_vision: false, context_window: 131072 },
  // ---- LLM: 视觉模型 ----
  { model_id: 'qwen-vl-max', display_name: 'Qwen VL Max', type: 'llm', supports_vision: true, context_window: 32768 },
  { model_id: 'qwen-vl-max-latest', display_name: 'Qwen VL Max Latest', type: 'llm', supports_vision: true, context_window: 32768 },
  { model_id: 'qwen-vl-plus', display_name: 'Qwen VL Plus', type: 'llm', supports_vision: true, context_window: 131072 },
  { model_id: 'qwen-vl-plus-latest', display_name: 'Qwen VL Plus Latest', type: 'llm', supports_vision: true, context_window: 131072 },
]

/**
 * ChatGPT 订阅模型列表（Codex 后端）
 *
 * 通过 OAuth 认证后可用的模型（ChatGPT Plus/Pro/Enterprise）
 * 请求走 Responses API：https://chatgpt.com/backend-api/codex/responses
 * 参考：openai/codex 源码及 openclaw 的 openai-codex-provider 实现
 */
// 仅包含 supported_in_api=true 的模型；spark 这类 client-only 模型不能走 Responses API
const CHATGPT_SUBSCRIPTION_MODELS: ModelInfo[] = [
  { model_id: 'gpt-5.4', display_name: 'GPT-5.4', type: 'llm', supports_vision: true, context_window: 272000 },
  { model_id: 'gpt-5.5', display_name: 'GPT-5.5', type: 'llm', supports_vision: true, context_window: 272000 },
  { model_id: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini', type: 'llm', supports_vision: true, context_window: 272000 },
  { model_id: 'gpt-5.3-codex', display_name: 'GPT-5.3 Codex', type: 'llm', supports_vision: true, context_window: 272000 },
  { model_id: 'gpt-5.2', display_name: 'GPT-5.2', type: 'llm', supports_vision: true, context_window: 272000 },
]

/**
 * 智谱 Coding Plan 静态模型列表
 * GLM Coding Plan 提供 Anthropic 兼容入口，不提供通用模型拉取接口。
 * 参考: https://docs.bigmodel.cn/cn/guide/develop/claude
 * 参考: https://docs.bigmodel.cn/cn/coding-plan/latest-model
 */
const ZHIPU_CODING_MODELS: ModelInfo[] = [
  { model_id: 'glm-5.2[1m]', display_name: 'GLM-5.2 1M', type: 'llm', supports_vision: false, context_window: 1000000 },
  { model_id: 'glm-5.2', display_name: 'GLM-5.2', type: 'llm', supports_vision: false },
  { model_id: 'glm-5-turbo', display_name: 'GLM-5 Turbo', type: 'llm', supports_vision: false },
  { model_id: 'glm-4.7', display_name: 'GLM-4.7', type: 'llm', supports_vision: false },
]

/**
 * 百炼 Coding Plan 静态模型列表
 * 百炼 Coding Plan 提供 Anthropic 兼容接口，不支持 GET /models
 */
const DASHSCOPE_CODING_MODELS: ModelInfo[] = [
  { model_id: 'qwen3.6-plus', display_name: 'Qwen3.6 Plus', type: 'llm', supports_vision: true, context_window: 131072 },
  { model_id: 'kimi-k2.5', display_name: 'Kimi K2.5', type: 'llm', supports_vision: true, context_window: 131072 },
  { model_id: 'glm-5', display_name: 'GLM-5', type: 'llm', supports_vision: false, context_window: 131072 },
  { model_id: 'MiniMax-M2.5', display_name: 'MiniMax M2.5', type: 'llm', supports_vision: false, context_window: 131072 },
]

/**
 * 小栖科技（wowpy）常用可看图模型名称前缀（匹配时大小写不敏感）。
 * 其 /v1/models 响应不携带视觉能力字段，实测 deepseek-flash 支持图像理解。
 */
const WOWPY_VISION_ID_PREFIXES: string[] = [
  'deepseek',
  'gpt-4o', 'gpt-4.1', 'gpt-4.5', 'gpt-5', 'o1', 'o3', 'o4',
  'claude-3', 'claude-4', 'claude-sonnet', 'claude-opus', 'claude-haiku',
  'gemini-',
  'qwen-vl', 'qwen2-vl', 'qwen2.5-vl', 'qwen3-vl', 'qwen3.5', 'qwen3.6', 'qvq',
  'glm-4v', 'glm-4.5v', 'glm-4.6v',
  'kimi-k2.5', 'kimi-k3', 'moonshot-v1-vision',
  'doubao-1.5-vision', 'doubao-seed',
  'grok-2-vision', 'grok-3', 'grok-4',
]

export const BUILTIN_PRESET_VENDORS: readonly PresetVendor[] = [
  {
    id: 'chatgpt-subscription',
    name: 'ChatGPT 订阅',
    i18n: { en: { name: 'ChatGPT Subscription' } },
    format: 'openai-responses',
    endpoint: 'https://chatgpt.com/backend-api/codex',
    models_api: '/models',
    docs_url: 'https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan',
    default_models: CHATGPT_SUBSCRIPTION_MODELS,
    auth_type: 'oauth',
  },
  {
    id: 'ollama',
    name: 'Ollama',
    format: 'openai',
    endpoint: 'http://localhost:11434/v1',
    models_api: '/models',
    docs_url: 'https://ollama.ai/docs',
    allows_custom_endpoint: true,
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    i18n: { en: { name: 'SiliconFlow' } },
    format: 'openai',
    endpoint: 'https://api.siliconflow.cn/v1',
    models_api: '/models',
    docs_url: 'https://siliconflow.cn/docs',
    api_key_help_url: 'https://siliconflow.cn/account/ak',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    format: 'openai',
    endpoint: 'https://api.openai.com/v1',
    models_api: '/models',
    docs_url: 'https://platform.openai.com/docs',
    api_key_help_url: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'dashscope',
    name: '阿里云百炼',
    i18n: { en: { name: 'Alibaba Cloud Bailian' } },
    format: 'openai',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    // DashScope OpenAI 兼容模式不支持 GET /models 端点，使用静态模型列表
    docs_url: 'https://help.aliyun.com/zh/model-studio/',
    api_key_help_url: 'https://bailian.console.aliyun.com/?apiKey=1',
    default_models: DASHSCOPE_MODELS,
  },
  {
    id: 'dashscope-coding',
    name: '百炼 Coding Plan',
    i18n: { en: { name: 'Bailian Coding Plan' } },
    format: 'anthropic',
    endpoint: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
    docs_url: 'https://help.aliyun.com/zh/model-studio/',
    api_key_help_url: 'https://bailian.console.aliyun.com/?apiKey=1',
    default_models: DASHSCOPE_CODING_MODELS,
  },
  {
    id: 'zhipu-coding',
    name: '智谱 Coding Plan',
    i18n: { en: { name: 'Zhipu Coding Plan' } },
    format: 'anthropic',
    endpoint: 'https://open.bigmodel.cn/api/anthropic',
    docs_url: 'https://docs.bigmodel.cn/cn/guide/develop/claude',
    api_key_help_url: 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
    default_models: ZHIPU_CODING_MODELS,
  },
  {
    id: 'kimi-coding',
    name: 'Kimi Coding Plan',
    format: 'anthropic',
    endpoint: 'https://api.kimi.com/coding',
    docs_url: 'https://platform.moonshot.cn/docs/guide/agent-support',
    api_key_help_url: 'https://platform.kimi.com/console/api-keys',
    // Coding Plan 端点提供 GET /v1/models（x-api-key / Bearer 均可），模型列表走接口实时获取，
    // 失败时无内置兜底（与 openai/deepseek 等 preset 一致，refresh 失败保留已有目录）
    models_api: '/v1/models',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    format: 'openai',
    endpoint: 'https://api.deepseek.com',
    models_api: '/models',
    docs_url: 'https://api-docs.deepseek.com/',
    api_key_help_url: 'https://platform.deepseek.com/api_keys',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    format: 'openai',
    endpoint: 'https://openrouter.ai/api/v1',
    models_api: '/models',
    docs_url: 'https://openrouter.ai/docs',
    api_key_help_url: 'https://openrouter.ai/keys',
  },
  {
    id: 'wowpy',
    name: '小栖科技',
    i18n: { en: { name: 'Xiaoqi Tech (wowpy)' } },
    format: 'openai',
    endpoint: 'https://token.wowpy.cn/v1',
    models_api: '/models',
    api_key_help_url: 'https://token.wowpy.cn/',
    default_context_window: 500_000,
    vision_id_prefixes: [...WOWPY_VISION_ID_PREFIXES],
  },
  // xinshu：同一服务同时暴露 OpenAI 和 Anthropic 两种协议，但同一把 key 在后台
  // 只绑一种协议；用户根据自己 key 的协议类型选其一即可。两个 vendor 共用 /v1/models
  // 拉取（统一 OpenAI 风格响应），所以填一个 key 就能自动导入模型列表。
  //
  // 未提供的能力保留待确认，不按整个 claude-* / gpt-* 系列推断。
  {
    id: 'xinshu-openai',
    name: 'xinshu (OpenAI 格式)',
    i18n: { en: { name: 'xinshu (OpenAI Format)' } },
    format: 'openai',
    endpoint: 'https://gpt.xinshu.ai/v1',
    models_api: '/models',
    recommended: true,
  },
  {
    id: 'xinshu-anthropic',
    name: 'xinshu (Anthropic 格式)',
    i18n: { en: { name: 'xinshu (Anthropic Format)' } },
    format: 'anthropic',
    // endpoint 是裸 host：Anthropic SDK 会自动拼 /v1/messages
    endpoint: 'https://gpt.xinshu.ai',
    // 模型列表是 OpenAI 风格的 /v1/models（即使是 Anthropic 协议的 key），
    // 所以 models_api 自带 /v1 前缀，拼出来仍是 https://gpt.xinshu.ai/v1/models
    models_api: '/v1/models',
    recommended: true,
  },
]
