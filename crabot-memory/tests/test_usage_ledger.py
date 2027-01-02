"""Tests for crabot-memory dual-track usage ledger persistence in LLMClient."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from src.utils.llm_client import LLMClient


class _FakeResponsesStream:
    def __init__(self, text: str, usage: object = None):
        self._events = [
            SimpleNamespace(
                type="response.completed",
                response=SimpleNamespace(output_text=text, usage=usage),
            )
        ]

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return None

    async def __aiter__(self):
        for event in self._events:
            yield event


def _read_ledger_records(data_dir: Path) -> list[dict]:
    ledger_dir = data_dir / "agent" / "usage-ledger"
    files = sorted(ledger_dir.glob("memory-*.jsonl"))
    records: list[dict] = []
    for file in files:
        for line in file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                records.append(json.loads(line))
    return records


@pytest.mark.asyncio
async def test_memory_llm_client_records_exact_usage_across_formats(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.delenv("CRABOT_AGENT_DATA_DIR", raising=False)
    monkeypatch.delenv("CRABOT_USAGE_LEDGER_DIR", raising=False)

    # 1. OpenAI chat completions with cached tokens
    openai_client = LLMClient(api_key="k", base_url="https://api.openai.com/v1", model="gpt-4o-mini", format="openai")
    openai_resp = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content='{"keywords":["alpha"]}'))],
        usage=SimpleNamespace(
            prompt_tokens=1000,
            completion_tokens=40,
            prompt_tokens_details=SimpleNamespace(cached_tokens=600),
        ),
    )
    openai_client._client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=AsyncMock(return_value=openai_resp)))
    )
    await openai_client.chat_completion(
        [{"role": "user", "content": "SECRET_MEMORY_PROMPT_TEXT_DO_NOT_STORE"}],
        max_retries=1,
    )

    # 2. Anthropic messages with cache read & creation
    anthropic_client = LLMClient(api_key="k", base_url="https://api.anthropic.com", model="claude-haiku", format="anthropic")
    anthropic_resp = SimpleNamespace(
        content=[SimpleNamespace(type="text", text="ok")],
        usage=SimpleNamespace(
            input_tokens=300,
            output_tokens=20,
            cache_read_input_tokens=500,
            cache_creation_input_tokens=100,
        ),
    )
    anthropic_client._client = SimpleNamespace(
        messages=SimpleNamespace(create=AsyncMock(return_value=anthropic_resp))
    )
    await anthropic_client.chat_completion([{"role": "user", "content": "hi"}], max_retries=1)

    # 3. OpenAI Responses API with cached tokens
    responses_client = LLMClient(api_key="k", base_url="https://api.openai.com/v1", model="gpt-5-mini", format="openai-responses")
    responses_usage = SimpleNamespace(
        input_tokens=800,
        output_tokens=50,
        input_tokens_details=SimpleNamespace(cached_tokens=200),
    )
    responses_client._client = SimpleNamespace(
        responses=SimpleNamespace(stream=MagicMock(return_value=_FakeResponsesStream("resp-ok", responses_usage)))
    )
    await responses_client.chat_completion([{"role": "user", "content": "hi"}], max_retries=1)

    records = _read_ledger_records(tmp_path)
    assert len(records) == 3

    # Verify desensitization (no prompt text persisted)
    raw_dump = json.dumps(records)
    assert "SECRET_MEMORY_PROMPT_TEXT_DO_NOT_STORE" not in raw_dump

    # OpenAI: gross 1000 - cached 600 = 400 uncached, 600 cached, 40 output => total 1040
    assert records[0]["actor_kind"] == "memory"
    assert records[0]["purpose"] == "memory"
    assert records[0]["usage_source"] == "provider"
    assert records[0]["input_tokens"] == 400
    assert records[0]["cache_read_tokens"] == 600
    assert records[0]["output_tokens"] == 40
    assert records[0]["total_tokens"] == 1040

    # Anthropic: 300 + 20 + 500 + 100 = 920
    assert records[1]["actor_kind"] == "memory"
    assert records[1]["usage_source"] == "provider"
    assert records[1]["input_tokens"] == 300
    assert records[1]["cache_read_tokens"] == 500
    assert records[1]["cache_creation_tokens"] == 100
    assert records[1]["total_tokens"] == 920

    # Responses: gross 800 - cached 200 = 600 uncached, 200 cached, 50 output => total 850
    assert records[2]["actor_kind"] == "memory"
    assert records[2]["usage_source"] == "provider"
    assert records[2]["input_tokens"] == 600
    assert records[2]["cache_read_tokens"] == 200
    assert records[2]["output_tokens"] == 50
    assert records[2]["total_tokens"] == 850


@pytest.mark.asyncio
async def test_memory_llm_client_falls_back_to_local_estimation_when_usage_missing(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.delenv("CRABOT_AGENT_DATA_DIR", raising=False)
    monkeypatch.delenv("CRABOT_USAGE_LEDGER_DIR", raising=False)

    client = LLMClient(api_key="k", base_url="http://127.0.0.1:8045/v1", model="local-relay", format="openai")
    resp_without_usage = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content="这是一段没有返回 usage 的记忆压缩结果。"))]
    )
    client._client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=AsyncMock(return_value=resp_without_usage)))
    )
    out = await client.chat_completion(
        [{"role": "user", "content": "请帮我把今天的三条事件压缩成紧凑记忆事实。"}],
        max_retries=1,
    )
    assert out == "这是一段没有返回 usage 的记忆压缩结果。"

    records = _read_ledger_records(tmp_path)
    assert len(records) == 1
    assert records[0]["actor_kind"] == "memory"
    assert records[0]["usage_source"] == "estimated"
    assert records[0]["input_tokens"] > 10
    assert records[0]["output_tokens"] > 10
    assert records[0]["total_tokens"] == records[0]["input_tokens"] + records[0]["output_tokens"]
