"""LLM 客户端 — 路由到 4 种 format（与 admin / agent 端口对齐）：
openai / anthropic / gemini（走 OpenAI 兼容端点）/ openai-responses。
"""
import ast
import json
import logging
import re
import time
from typing import List, Dict, Any, Optional, Tuple

from .._config_ref import get_llm_config
from .usage_ledger import record_memory_llm_usage

logger = logging.getLogger(__name__)


# OpenAI Responses API 终态事件中的非 completed 路径需要单独区分，
# 不然会被通用 except 吞成"重试 3 次失败"。两类错误的处理意图也不一样：
# - incomplete：同输入再跑还是会被截断（max_output_tokens / content_filter），不该重试
# - failed：error.code 决定是否重试（server_error / rate_limit_exceeded 可以，invalid_prompt 等不行）
class LLMResponseIncompleteError(Exception):
    """OpenAI Responses API 返回 response.incomplete。"""

    def __init__(self, reason: Optional[str], message: str = ""):
        self.reason = reason
        super().__init__(message or f"response.incomplete: reason={reason}")


class LLMResponseFailedError(Exception):
    """OpenAI Responses API 返回 response.failed。"""

    # 与 OpenAI 官方 error code 命名一致；非这两个码视为不可重试（如 invalid_prompt）
    RETRYABLE_CODES = frozenset({"server_error", "rate_limit_exceeded"})

    def __init__(self, code: Optional[str], message: str = ""):
        self.code = code
        super().__init__(message or f"response.failed: code={code}")

    @property
    def retryable(self) -> bool:
        return self.code in self.RETRYABLE_CODES


class LLMClient:
    """异步 LLM 客户端，支持 openai / anthropic / gemini / openai-responses。"""

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        model: Optional[str] = None,
        format: Optional[str] = None,
        account_id: Optional[str] = None,
    ):
        self._api_key = api_key
        self._base_url = base_url
        self._model = model
        self._format = format or "openai"
        # 仅 openai-responses + ChatGPT Codex OAuth 用，作为 ChatGPT-Account-Id header
        self._account_id = account_id or ""
        self._client: Any = None
        self._json_format_unsupported: Dict[tuple[str, str, str], None] = {}

    _MAX_UNSUPPORTED_CACHE = 256

    def _capability_key(self) -> tuple[str, str, str]:
        return (self._format, (self._base_url or "").strip().rstrip("/"), self.model.strip())

    def _mark_json_format_unsupported(self, cap_key: tuple[str, str, str]) -> None:
        if cap_key in self._json_format_unsupported:
            return
        if len(self._json_format_unsupported) >= self._MAX_UNSUPPORTED_CACHE:
            oldest = next(iter(self._json_format_unsupported))
            del self._json_format_unsupported[oldest]
        self._json_format_unsupported[cap_key] = None

    @staticmethod
    def _messages_have_json_hint(messages: List[Dict[str, str]]) -> bool:
        return any("json" in (m.get("content") or "").lower() for m in messages)

    @staticmethod
    def _can_downgrade_json_format_error(err: Exception) -> bool:
        status = getattr(err, "status_code", None)
        if status is None:
            status = getattr(getattr(err, "response", None), "status_code", None)
        if status not in (400, 422):
            return False
        text = str(err)
        if re.search(
            r"invalid_api_key|invalid_authentication|api[_ ]?key[_ ]?not[_ ]?valid|api_key_invalid|"
            r"insufficient_quota|quota_exceeded|balance_exhausted|credit_exhausted|billing_not_active|"
            r"insufficient.*(?:balance|credit)|content_filter|data_inspection_failed|"
            r"context.{0,24}(?:length|window|limit|exceed)|maximum\s+context|too\s+many\s+tokens|"
            r"prompt.{0,24}too\s+(?:long|large)",
            text,
            re.IGNORECASE,
        ):
            return False
        return True

    def reconfigure(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        model: Optional[str] = None,
        format: Optional[str] = None,
        account_id: Optional[str] = None,
    ) -> None:
        """热更新配置，下次调用时自动重建客户端"""
        if api_key is not None:
            self._api_key = api_key
        if base_url is not None:
            self._base_url = base_url
        if model is not None:
            self._model = model
        if format is not None:
            self._format = format
        if account_id is not None:
            self._account_id = account_id
        self._client = None
        logger.info("LLMClient reconfigured: format=%s model=%s base_url=%s", self._format, self._model, self._base_url)

    def _ensure_client(self) -> Any:
        if self._client is None:
            if self._format == "anthropic":
                from anthropic import AsyncAnthropic
                self._client = AsyncAnthropic(
                    api_key=self._api_key,
                    base_url=self._base_url if self._base_url else None,
                )
            else:
                # openai / gemini / openai-responses 都用 OpenAI Python SDK
                # （gemini 走 OpenAI 兼容端点；responses 走 SDK 自带的 .responses 资源）
                from openai import AsyncOpenAI
                self._client = AsyncOpenAI(
                    api_key=self._api_key,
                    base_url=self._base_url,
                )
        return self._client

    @property
    def model(self) -> str:
        return self._model or "gpt-4o-mini"

    async def chat_completion(
        self,
        messages: List[Dict[str, str]],
        temperature: float = 0.1,
        response_format: Optional[Dict[str, str]] = None,
        max_retries: int = 3,
    ) -> str:
        """聊天补全，带重试。按 format 路由到对应 API。"""
        client = self._ensure_client()

        last_err: Optional[Exception] = None
        for attempt in range(max_retries):
            started_monotonic = time.monotonic()
            try:
                if self._format == "anthropic":
                    content, raw_usage = await self._call_anthropic(client, messages, temperature, needs_json=response_format is not None)
                elif self._format == "openai-responses":
                    content, raw_usage = await self._call_responses(client, messages, temperature, needs_json=response_format is not None)
                else:
                    # 'openai' 和 'gemini' 都走 OpenAI Chat Completions
                    content, raw_usage = await self._call_openai(client, messages, temperature, response_format)
                record_memory_llm_usage(
                    fmt=self._format,
                    model_id=self.model,
                    messages=messages,
                    output_text=content,
                    raw_usage=raw_usage,
                    started_monotonic=started_monotonic,
                )
                return content
            except LLMResponseIncompleteError as e:
                # 同输入重跑还是会被同样原因截断，提前抛出避免无意义的 3 次重试
                logger.warning("LLM call hit response.incomplete (reason=%s): %s", e.reason, e)
                raise
            except LLMResponseFailedError as e:
                if not e.retryable:
                    logger.warning("LLM call hit response.failed (code=%s, non-retryable): %s", e.code, e)
                    raise
                last_err = e
                logger.warning("LLM call attempt %d/%d failed (code=%s): %s", attempt + 1, max_retries, e.code, e)
            except Exception as e:
                last_err = e
                logger.warning("LLM call attempt %d/%d failed: %s", attempt + 1, max_retries, e)

        raise RuntimeError(f"LLM call failed after {max_retries} attempts: {last_err}")

    @property
    def _json_response_format(self) -> Optional[Dict[str, str]]:
        """JSON 输出意图标记。

        统一返回 ``{"type": "json_object"}`` 让调用方表达"我要 JSON"的意图；
        chat_completion 内部按 format 决定如何落实：
        - openai / gemini：直接传给 chat.completions 的 response_format
        - anthropic / openai-responses：仅用作 needs_json 标志，靠 prompt 或 API 特有字段实现
        """
        return {"type": "json_object"}

    async def _call_openai(
        self,
        client: Any,
        messages: List[Dict[str, str]],
        temperature: float,
        response_format: Optional[Dict[str, str]],
    ) -> Tuple[str, Any]:
        kwargs: Dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
        }
        cap_key = self._capability_key()
        use_json_format = bool(
            response_format
            and cap_key not in self._json_format_unsupported
            and self._messages_have_json_hint(messages)
        )
        if use_json_format:
            kwargs["response_format"] = response_format

        try:
            resp = await client.chat.completions.create(**kwargs)
        except Exception as err:
            if not (use_json_format and self._can_downgrade_json_format_error(err)):
                raise
            kwargs.pop("response_format", None)
            resp = await client.chat.completions.create(**kwargs)
            self._mark_json_format_unsupported(cap_key)
        return resp.choices[0].message.content or "", getattr(resp, "usage", None)

    async def _call_anthropic(
        self,
        client: Any,
        messages: List[Dict[str, str]],
        temperature: float,
        needs_json: bool = False,
    ) -> Tuple[str, Any]:
        # 从 messages 中分离 system prompt 和 user messages
        system_prompt = ""
        user_messages = []
        for msg in messages:
            if msg["role"] == "system":
                system_prompt = msg["content"]
            else:
                user_messages.append(msg)

        # Anthropic 不支持 response_format，通过 prompt 指令确保 JSON 输出
        if needs_json and "json" not in system_prompt.lower():
            system_prompt += "\n\nIMPORTANT: You must respond with valid JSON only, no other text."

        kwargs: Dict[str, Any] = {
            "model": self.model,
            "messages": user_messages,
            "temperature": temperature,
            "max_tokens": 4096,
        }
        if system_prompt:
            kwargs["system"] = system_prompt

        resp = await client.messages.create(**kwargs)
        raw_usage = getattr(resp, "usage", None)
        for block in resp.content:
            if block.type == "text":
                return block.text, raw_usage
        return "", raw_usage

    async def _call_responses(
        self,
        client: Any,
        messages: List[Dict[str, str]],
        temperature: float,
        needs_json: bool = False,
    ) -> Tuple[str, Any]:
        """OpenAI Responses API 调用（流式）。

        ChatGPT Codex 后端**强制要求 stream=true**（非流式直接 400 "Stream must be set to true"），
        OpenAI 官方端点也兼容流式。两边统一走流式，省一个分支。

        兼容端点：
        - OpenAI 官方 ``https://api.openai.com/v1``
        - ChatGPT Codex 后端 ``https://chatgpt.com/backend-api/codex``（OAuth + 特殊 header）

        Codex 端点要求：
        - HTTP header ``ChatGPT-Account-Id``（用 self._account_id）
        - body 含 ``reasoning`` 和 ``include`` 字段
        """
        # Responses API: system → instructions（顶层字段），user/assistant → input 列表
        system_parts: List[str] = []
        input_messages: List[Dict[str, Any]] = []
        for msg in messages:
            role = msg["role"]
            content = msg["content"]
            if role == "system":
                system_parts.append(content)
                continue
            input_messages.append({
                "type": "message",
                "role": role,
                "content": content,
            })

        instructions = "\n\n".join(system_parts) if system_parts else None

        # Codex 不支持 text.format JSON 强约束，统一走 prompt 兜底
        if needs_json:
            if instructions is None:
                instructions = "IMPORTANT: You must respond with valid JSON only, no other text."
            elif "json" not in instructions.lower():
                instructions += "\n\nIMPORTANT: You must respond with valid JSON only, no other text."

        # account_id 只在 ChatGPT Codex OAuth 场景下被设置（admin.buildConnectionInfo 里只对
        # OAuth provider 注入），所以它是 Codex 后端的可靠信号。
        is_codex = bool(self._account_id)
        cap_key = self._capability_key()
        # SDK 的 responses.stream(...) 内部固定 stream=True，不能再传 stream kwarg
        kwargs: Dict[str, Any] = {
            "model": self.model,
            "input": input_messages,
            "store": False,
        }
        # ChatGPT Codex 后端不支持 temperature（"Unsupported parameter: temperature"）；
        # OpenAI 官方 Responses API 支持。与 Agent OpenAIResponsesAdapter 对 max_output_tokens 的
        # 处理同模式：Codex 不支持的字段按 is_codex 跳过。
        if not is_codex:
            kwargs["temperature"] = temperature
        if instructions:
            kwargs["instructions"] = instructions
        use_text_json = (
            not is_codex
            and needs_json
            and cap_key not in self._json_format_unsupported
            and ("json" in (instructions or "").lower() or self._messages_have_json_hint(messages))
        )
        if use_text_json:
            kwargs["text"] = {"format": {"type": "json_object"}}
        if is_codex:
            kwargs["reasoning"] = {"effort": "medium", "summary": "auto"}
            kwargs["include"] = ["reasoning.encrypted_content"]
            kwargs["extra_headers"] = {"ChatGPT-Account-Id": self._account_id}

        async def _consume(req_kwargs: Dict[str, Any]) -> Tuple[str, Any]:
            # 手动迭代终态事件——不能用 get_final_response()，SDK 只把 response.completed
            # 写入 _completed_response，遇 incomplete/failed 抛通用 RuntimeError 把真因丢了。
            terminal: Optional[tuple[str, Any]] = None  # (kind, payload)，三种终态互斥

            async with client.responses.stream(**req_kwargs) as stream:
                async for event in stream:
                    etype = getattr(event, "type", None)
                    if etype == "response.completed":
                        terminal = ("completed", getattr(event, "response", None))
                    elif etype == "response.incomplete":
                        resp = getattr(event, "response", None)
                        details = getattr(resp, "incomplete_details", None) if resp else None
                        terminal = ("incomplete", getattr(details, "reason", None) if details else None)
                    elif etype == "response.failed":
                        resp = getattr(event, "response", None)
                        err = getattr(resp, "error", None) if resp else None
                        terminal = (
                            "failed",
                            (
                                getattr(err, "code", None) if err else None,
                                getattr(err, "message", "") if err else "",
                            ),
                        )

            if terminal is None:
                raise RuntimeError("openai-responses stream ended without a terminal event")

            kind, payload = terminal
            if kind == "failed":
                code, message = payload
                raise LLMResponseFailedError(code, message)
            if kind == "incomplete":
                raise LLMResponseIncompleteError(payload)
            return getattr(payload, "output_text", "") or "", getattr(payload, "usage", None)

        try:
            return await _consume(kwargs)
        except Exception as err:
            if not (use_text_json and self._can_downgrade_json_format_error(err)):
                raise
            downgraded_kwargs = dict(kwargs)
            downgraded_kwargs.pop("text", None)
            out = await _consume(downgraded_kwargs)
            self._mark_json_format_unsupported(cap_key)
            return out

    async def extract_keywords(self, text: str) -> List[str]:
        """从文本中提取关键词"""
        messages = [
            {
                "role": "system",
                "content": 'Extract 3-8 keywords from the text. Return JSON only: {"keywords": ["..."]}',
            },
            {"role": "user", "content": text},
        ]
        resp = await self.chat_completion(
            messages,
            temperature=0.0,
            response_format=self._json_response_format,
        )
        data = extract_json(resp)
        if isinstance(data, dict):
            return data.get("keywords", [])
        if isinstance(data, list):
            return data
        return []

    async def judge_dedup(
        self,
        new_content: str,
        existing_content: str,
    ) -> Dict[str, Any]:
        """判断新记忆与已有记忆的去重策略"""
        messages = [
            {
                "role": "system",
                "content": (
                    "Compare the new memory with the existing memory.\n"
                    "Decide the action:\n"
                    '- "CREATE": completely different, create new\n'
                    '- "UPDATE": same topic but new info, update existing\n'
                    '- "MERGE": overlapping info, merge into one\n'
                    '- "SKIP": duplicate, skip\n'
                    'Return JSON: {"action": "CREATE|UPDATE|MERGE|SKIP", "reason": "..."}'
                ),
            },
            {
                "role": "user",
                "content": f"New:\n{new_content}\n\nExisting:\n{existing_content}",
            },
        ]
        resp = await self.chat_completion(
            messages,
            temperature=0.0,
            response_format=self._json_response_format,
        )
        data = extract_json(resp)
        if isinstance(data, dict) and "action" in data:
            return data
        return {"action": "CREATE", "reason": "parse_failed"}

    async def compress_short_term(self, entries: List[Dict[str, str]]) -> List[str]:
        """将多条短期记忆压缩为更少的紧凑事实单元"""
        entries_text = "\n".join(
            f"[{e.get('event_time', '?')}] {e['content']}"
            for e in entries
        )
        messages = [
            {
                "role": "system",
                "content": (
                    "You are a memory compression engine. Given a list of timestamped events, "
                    "compress them into fewer fact statements. Rules:\n"
                    "1. Resolve pronouns to actual names\n"
                    "2. Convert relative times to absolute times\n"
                    "3. Merge related events into single factual statements\n"
                    "4. Preserve all unique information, remove redundancy\n"
                    "5. Each output fact should be a single clear sentence\n"
                    'Return JSON only: {"facts": ["..."]}'
                ),
            },
            {"role": "user", "content": entries_text},
        ]
        resp = await self.chat_completion(
            messages, temperature=0.1, response_format=self._json_response_format,
        )
        data = extract_json(resp)
        if isinstance(data, list):
            return [str(item) for item in data]
        if isinstance(data, dict) and "facts" in data:
            return [str(item) for item in data["facts"]]
        return [entries_text]

    async def merge_contents(self, content_a: str, content_b: str) -> str:
        """合并两段记忆内容"""
        messages = [
            {
                "role": "system",
                "content": (
                    "Merge the following two memory entries into one coherent entry. "
                    "Preserve all unique information. Remove duplicates. "
                    "Return only the merged text, no JSON."
                ),
            },
            {"role": "user", "content": f"Entry A:\n{content_a}\n\nEntry B:\n{content_b}"},
        ]
        return await self.chat_completion(messages, temperature=0.1)


_THINK_TAG_RE = re.compile(r"<(?:think|thinking)\b[^>]*>[\s\S]*?</(?:think|thinking)>", re.IGNORECASE)
_GREEDY_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*)\s*```", re.IGNORECASE)
_GLOBAL_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)\s*```", re.IGNORECASE)
_IDENT_RE = re.compile(r"[A-Za-z_$][A-Za-z0-9_$-]*")
_HEX4_RE = re.compile(r"^[0-9a-fA-F]{4}$")
_VALID_JSON_ESCAPES = frozenset(('"', "\\", "/", "b", "f", "n", "r", "t"))
_BAREWORD_MAP = {
    "True": "true",
    "False": "false",
    "None": "null",
    "undefined": "null",
    "true": "true",
    "false": "false",
    "null": "null",
}
_BAREWORD_VALUES = ("true", "false", "null", "True", "False", "None")
_MAX_SCAN_STARTS = 128


def _skip_ws_and_comments(text: str, pos: int) -> int:
    n = len(text)
    while pos < n:
        ch = text[pos]
        if ch in " \t\r\n":
            pos += 1
        elif text.startswith("//", pos):
            nl = text.find("\n", pos + 2)
            pos = n if nl == -1 else nl + 1
        elif text.startswith("/*", pos):
            end = text.find("*/", pos + 2)
            pos = n if end == -1 else end + 2
        else:
            break
    return pos


def _strip_trailing_comma(out: List[str]) -> None:
    idx = len(out) - 1
    while idx >= 0 and out[idx].strip() == "":
        idx -= 1
    if idx >= 0 and out[idx] == ",":
        del out[idx:]


def _looks_like_value_or_key_after_comma(
    text: str, pos: int, stack: List[str],
) -> bool:
    k = _skip_ws_and_comments(text, pos)
    if k >= len(text):
        return True
    nxt = text[k]
    if nxt in ('"', "'", "{", "[", "}", "]", "-"):
        return True
    if nxt.isdigit():
        return True
    if stack and stack[-1] == "{":
        m = _IDENT_RE.match(text, k)
        if m:
            after = _skip_ws_and_comments(text, m.end())
            if after < len(text) and text[after] == ":":
                return True
        return False
    for bw in _BAREWORD_VALUES:
        if text.startswith(bw, k):
            end = k + len(bw)
            if end >= len(text) or not (text[end].isalnum() or text[end] == "_"):
                return True
    return False


def _repair_json_candidate(cand: str) -> str:
    """Repair common weak-model syntax errors in a JSON object/array candidate."""
    n = len(cand)
    out: List[str] = []
    stack: List[str] = []
    states: List[str] = []
    in_string = False
    quote_char = ""
    pending_escape = False
    i = 0

    while i < n:
        ch = cand[i]
        if in_string:
            if pending_escape:
                pending_escape = False
                if ch in _VALID_JSON_ESCAPES:
                    out.append("\\" + ch)
                elif quote_char == "'" and ch == "'":
                    out.append("'")
                elif ch == "u" and i + 4 < n and _HEX4_RE.match(cand[i + 1 : i + 5]):
                    out.append("\\u" + cand[i + 1 : i + 5])
                    i += 5
                    continue
                else:
                    out.append("\\\\" + ch)
                i += 1
                continue

            if ch == "\\":
                if i + 1 >= n:
                    out.append("\\\\")
                else:
                    pending_escape = True
                i += 1
                continue

            if ch == quote_char:
                j = _skip_ws_and_comments(cand, i + 1)
                if j >= n:
                    out.append('"')
                    in_string = False
                    i += 1
                    continue

                nxt = cand[j]
                if stack and stack[-1] == "{" and states[-1] == "key":
                    if nxt == ":":
                        out.append('"')
                        in_string = False
                        states[-1] = "colon"
                    else:
                        out.append('\\"')
                    i += 1
                    continue

                if nxt in ("}", "]"):
                    out.append('"')
                    in_string = False
                elif nxt == "," and _looks_like_value_or_key_after_comma(cand, j + 1, stack):
                    out.append('"')
                    in_string = False
                else:
                    out.append('\\"')
                i += 1
                continue

            if quote_char == "'" and ch == '"':
                out.append('\\"')
            elif ch == "\n":
                out.append("\\n")
            elif ch == "\r":
                out.append("\\r")
            elif ch == "\t":
                out.append("\\t")
            elif ord(ch) < 0x20:
                out.append(f"\\u{ord(ch):04x}")
            else:
                out.append(ch)
            i += 1
            continue

        # Outside string
        if ch in " \t\r\n":
            out.append(ch)
            i += 1
            continue
        if cand.startswith("//", i):
            nl = cand.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue
        if cand.startswith("/*", i):
            end = cand.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        if ch in ('"', "'"):
            in_string = True
            quote_char = ch
            out.append('"')
            i += 1
            continue
        if ch in ("{", "["):
            stack.append(ch)
            states.append("key" if ch == "{" else "value")
            out.append(ch)
            i += 1
            continue
        if ch in ("}", "]"):
            expected = "{" if ch == "}" else "["
            _strip_trailing_comma(out)
            if stack and stack[-1] == expected:
                stack.pop()
                states.pop()
            out.append(ch)
            i += 1
            if not stack:
                break
            continue
        if ch == ",":
            out.append(",")
            if stack:
                states[-1] = "key" if stack[-1] == "{" else "value"
            i += 1
            continue
        if ch == ":":
            out.append(":")
            if stack and stack[-1] == "{":
                states[-1] = "value"
            i += 1
            continue

        ident = _IDENT_RE.match(cand, i)
        if ident:
            word = ident.group(0)
            end = ident.end()
            after = _skip_ws_and_comments(cand, end)
            if stack and stack[-1] == "{" and states[-1] == "key" and after < n and cand[after] == ":":
                out.append(json.dumps(word))
                states[-1] = "colon"
            elif word in _BAREWORD_MAP:
                out.append(_BAREWORD_MAP[word])
            else:
                out.append(word)
            i = end
            continue

        out.append(ch)
        i += 1

    if in_string:
        if pending_escape:
            out.append("\\\\")
        out.append('"')
    while stack:
        _strip_trailing_comma(out)
        open_br = stack.pop()
        out.append("}" if open_br == "{" else "]")

    return "".join(out)


def _collect_json_candidates(cleaned: str) -> List[tuple[str, bool]]:
    candidates: List[tuple[str, bool]] = []
    seen: set[tuple[str, bool]] = set()

    def push(raw: str, truncated: bool = False) -> None:
        t = raw.strip()
        if not t or t[0] not in ("{", "["):
            return
        key = (t, truncated)
        if key in seen:
            return
        seen.add(key)
        candidates.append(key)

    push(cleaned)

    greedy = _GREEDY_FENCE_RE.search(cleaned)
    if greedy and greedy.group(1):
        push(greedy.group(1))

    for match in _GLOBAL_FENCE_RE.finditer(cleaned):
        if match.group(1):
            push(match.group(1))

    balanced_objs: List[str] = []
    balanced_arrs: List[str] = []
    tail_objs: List[str] = []
    tail_arrs: List[str] = []

    scan_starts = 0
    start = 0
    while start < len(cleaned) and scan_starts < _MAX_SCAN_STARTS:
        opener = cleaned[start]
        if opener not in ("{", "["):
            start += 1
            continue
        scan_starts += 1

        stack = [opener]
        in_str = False
        quote_ch = ""
        esc = False
        closed_at = -1

        for idx in range(start + 1, len(cleaned)):
            ch = cleaned[idx]
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == quote_ch:
                    in_str = False
                continue
            if ch in ('"', "'"):
                in_str = True
                quote_ch = ch
                continue
            if ch in ("{", "["):
                stack.append(ch)
                continue
            if ch in ("}", "]"):
                expected = "{" if ch == "}" else "["
                if stack[-1] != expected:
                    break
                stack.pop()
                if not stack:
                    closed_at = idx
                    break

        if closed_at >= 0:
            snippet = cleaned[start : closed_at + 1]
            (balanced_objs if opener == "{" else balanced_arrs).append(snippet)
            start = closed_at + 1
            continue
        if stack:
            snippet = cleaned[start:]
            (tail_objs if opener == "{" else tail_arrs).append(snippet)
        start += 1

    for snippet in (*balanced_objs, *balanced_arrs):
        push(snippet, False)

    obj_start, obj_end = cleaned.find("{"), cleaned.rfind("}")
    arr_start, arr_end = cleaned.find("["), cleaned.rfind("]")
    if obj_start >= 0 and obj_end > obj_start and (arr_start < 0 or obj_start < arr_start or obj_end > arr_end):
        push(cleaned[obj_start : obj_end + 1], False)
    if arr_start >= 0 and arr_end > arr_start and (obj_start < 0 or arr_start < obj_start or arr_end > obj_end):
        push(cleaned[arr_start : arr_end + 1], False)

    for snippet in (*tail_objs, *tail_arrs):
        push(snippet, True)

    return candidates


def extract_json(text: str) -> Any:
    """从 LLM 输出中容错提取并修复 JSON 对象或数组；纯自然语言或不可解析文本返回 None。"""
    if not text:
        return None
    cleaned = _THINK_TAG_RE.sub("", text).strip()
    if not cleaned:
        return None

    candidates = _collect_json_candidates(cleaned)
    if not candidates:
        return None

    for cand, truncated in candidates:
        if truncated:
            continue
        try:
            parsed = json.loads(cand)
            if isinstance(parsed, (dict, list)):
                return parsed
        except (json.JSONDecodeError, TypeError, ValueError):
            pass

    for cand, _ in candidates:
        try:
            literal = ast.literal_eval(cand)
            if isinstance(literal, (dict, list)):
                return literal
        except (SyntaxError, ValueError):
            pass

        try:
            repaired = _repair_json_candidate(cand)
            parsed = json.loads(repaired)
            if isinstance(parsed, dict):
                inner = cand.strip()[1:-1].strip()
                if inner and ":" not in cand:
                    continue
                return parsed
            if isinstance(parsed, list):
                return parsed
        except (json.JSONDecodeError, TypeError, ValueError):
            pass

    return None
