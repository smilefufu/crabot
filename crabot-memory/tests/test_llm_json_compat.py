"""Weak-model JSON extraction, prompt contract, and 400 downgrade tests."""
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from eval.judge import JudgeVerdict, judge_one
from src.long_term_v2.chain_of_note import _PROMPT as CON_PROMPT, chain_of_note
from src.long_term_v2.query_preprocess import preprocess_query
from src.utils.llm_client import LLMClient, extract_json


class FakeHttp400Error(Exception):
    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


class FakeResponsesStream:
    def __init__(self, final_text: str):
        response = SimpleNamespace(output_text=final_text)
        self._events = [SimpleNamespace(type="response.completed", response=response)]

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return None

    async def __aiter__(self):
        for e in self._events:
            yield e


def test_extract_json_handles_weak_model_outputs():
    # Think tags + markdown fence + trailing comma
    raw = '<think>分析 {draft}</think>\n结果如下：\n```json\n{"action": "CREATE", "reason": "ok",}\n```'
    assert extract_json(raw) == {"action": "CREATE", "reason": "ok"}

    # Earlier broken/unrelated brace block before valid JSON
    raw_multi = '说明：{草稿}\n输出：{"canonical": "张三", "complexity": "simple", "needs_hyde": False, "hyde_doc": None}'
    assert extract_json(raw_multi) == {
        "canonical": "张三",
        "complexity": "simple",
        "needs_hyde": False,
        "hyde_doc": None,
    }

    # Unquoted keys & single quotes (including nested empty array so inner [] does not hijack)
    raw_unquoted = "{verdict: 'allow', uncertain: False, note: None, issues: []}"
    assert extract_json(raw_unquoted) == {
        "verdict": "allow",
        "uncertain": False,
        "note": None,
        "issues": [],
    }
    raw_nested = "{notes: [{id: 'm1', label: 'relevant', rationale: 'direct answer'}]}"
    assert extract_json(raw_nested) == {
        "notes": [{"id": "m1", "label": "relevant", "rationale": "direct answer"}]
    }

    # Unescaped inner double quotes
    raw_inner_quotes = '{"notes": [{"id": "m1", "label": "relevant", "rationale": "他说"可以"就行"}]}'
    assert extract_json(raw_inner_quotes) == {
        "notes": [{"id": "m1", "label": "relevant", "rationale": '他说"可以"就行'}]
    }

    # Truncated JSON missing closing brackets
    assert extract_json('{"keywords": ["alpha", "beta"') == {"keywords": ["alpha", "beta"]}

    # Plain prose or empty text must return None
    assert extract_json("") is None
    assert extract_json("<think>only thoughts</think>") is None
    assert extract_json("I think this is fine without any JSON") is None
    assert extract_json("See {just words} and [section 1]") is None


@pytest.mark.asyncio
async def test_openai_400_downgrades_and_caches_capability():
    seen_kwargs = []

    async def fake_create(**kwargs):
        seen_kwargs.append(dict(kwargs))
        if "response_format" in kwargs:
            raise FakeHttp400Error("response_format is not supported in thinking mode", status_code=400)
        msg = SimpleNamespace(content='{"action": "SKIP", "reason": "dup"}')
        return SimpleNamespace(choices=[SimpleNamespace(message=msg)])

    client = LLMClient(api_key="k", base_url="https://compat.example/v1", model="weak-reasoner", format="openai")
    client._client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=fake_create)))

    messages = [{"role": "system", "content": "Return JSON"}, {"role": "user", "content": "check"}]
    out1 = await client.chat_completion(messages, response_format={"type": "json_object"}, max_retries=1)
    assert extract_json(out1) == {"action": "SKIP", "reason": "dup"}
    assert len(seen_kwargs) == 2
    assert seen_kwargs[0]["response_format"] == {"type": "json_object"}
    assert "response_format" not in seen_kwargs[1]

    # Cached: second call skips response_format immediately
    out2 = await client.chat_completion(messages, response_format={"type": "json_object"}, max_retries=1)
    assert extract_json(out2) == {"action": "SKIP", "reason": "dup"}
    assert len(seen_kwargs) == 3
    assert "response_format" not in seen_kwargs[2]


@pytest.mark.asyncio
async def test_openai_non_downgradeable_400_does_not_retry_or_cache():
    for msg in ("insufficient_quota", "maximum context length exceeded", "content_filter"):
        calls = 0

        async def fake_create(**_kwargs):
            nonlocal calls
            calls += 1
            raise FakeHttp400Error(msg, status_code=400)

        client = LLMClient(api_key="k", base_url="https://api.openai.com/v1", model="gpt-4o", format="openai")
        client._client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=fake_create)))

        with pytest.raises(RuntimeError):
            await client.chat_completion(
                [{"role": "system", "content": "Return JSON"}, {"role": "user", "content": "hi"}],
                response_format={"type": "json_object"},
                max_retries=1,
            )
        assert calls == 1
        assert client._capability_key() not in client._json_format_unsupported


@pytest.mark.asyncio
async def test_responses_official_sets_text_json_and_downgrades_on_400():
    seen_kwargs = []

    def stream_factory(**kwargs):
        seen_kwargs.append(dict(kwargs))
        if "text" in kwargs:
            raise FakeHttp400Error("text.format is unsupported", status_code=400)
        return FakeResponsesStream('{"verdict": "pass"}')

    client = LLMClient(api_key="k", base_url="https://api.openai.com/v1", model="gpt-5", format="openai-responses")
    client._client = SimpleNamespace(responses=SimpleNamespace(stream=stream_factory))

    out1 = await client.chat_completion(
        [{"role": "user", "content": "evaluate"}],
        response_format={"type": "json_object"},
        max_retries=1,
    )
    assert extract_json(out1) == {"verdict": "pass"}
    assert seen_kwargs[0]["text"] == {"format": {"type": "json_object"}}
    assert "text" not in seen_kwargs[1]
    assert "json" in seen_kwargs[1]["instructions"].lower()

    await client.chat_completion(
        [{"role": "user", "content": "evaluate again"}],
        response_format={"type": "json_object"},
        max_retries=1,
    )
    assert len(seen_kwargs) == 3
    assert "text" not in seen_kwargs[2]


@pytest.mark.asyncio
async def test_extract_keywords_and_compress_short_term_support_object_and_array_shapes():
    client = LLMClient(api_key="k", base_url="https://api.openai.com/v1", model="gpt-4o", format="openai")
    captured_prompts = []

    async def fake_chat(messages, **_kwargs):
        captured_prompts.append(messages[0]["content"])
        if len(captured_prompts) == 1:
            return '```json\n{"keywords": ["redis", "cache",],}\n```'
        if len(captured_prompts) == 2:
            return '["legacy", "kw"]'
        if len(captured_prompts) == 3:
            return '{"facts": ["张三在上海工作",]}'
        return '["legacy fact"]'

    client.chat_completion = AsyncMock(side_effect=fake_chat)

    assert await client.extract_keywords("Redis cache") == ["redis", "cache"]
    assert '{"keywords"' in captured_prompts[0]
    assert await client.extract_keywords("Redis cache") == ["legacy", "kw"]

    entries = [{"event_time": "2026-12-27", "content": "张三去上海"}]
    assert await client.compress_short_term(entries) == ["张三在上海工作"]
    assert '{"facts"' in captured_prompts[2]
    assert await client.compress_short_term(entries) == ["legacy fact"]


@pytest.mark.asyncio
async def test_memory_callers_pass_json_object_response_format_and_valid_con_prompt():
    # Chain-of-Note prompt uses valid quoted JSON keys
    assert '{"notes": [{"id":' in CON_PROMPT

    captured = []

    class CaptureLLM:
        def __init__(self, reply: str):
            self.reply = reply

        async def chat_completion(self, messages, **kwargs):
            captured.append({"messages": messages, "kwargs": kwargs})
            return self.reply

    pq = await preprocess_query(
        "他们昨天说了什么？",
        recent_entities=[{"id": "p1", "name": "张三"}],
        llm=CaptureLLM('<think>思考</think>{"canonical": "张三昨天说了什么？", "complexity": "simple"}'),
    )
    assert pq.canonical == "张三昨天说了什么？"
    assert captured[-1]["kwargs"].get("response_format") == {"type": "json_object"}

    docs = [{"id": "d1", "brief": "张三在北京"}]
    con = await chain_of_note(
        "张三在哪",
        docs,
        llm=CaptureLLM("{notes: [{id: 'd1', label: 'relevant', rationale: '直接回答'}]}"),
    )
    assert [d["id"] for d in con] == ["d1"]
    assert captured[-1]["kwargs"].get("response_format") == {"type": "json_object"}

    verdict = await judge_one(
        query="q",
        ground_truth="g",
        acceptable=["g"],
        candidate_answer="g",
        llm=CaptureLLM('```json\n{"verdict": "pass", "rationale": "他说"对""}\n```'),
    )
    assert verdict == JudgeVerdict.PASS
    assert captured[-1]["kwargs"].get("response_format") == {"type": "json_object"}
