"""Durable, desensitized dual-track usage ledger writer for crabot-memory.

Writes monthly JSONL records to ``<DATA_DIR>/agent/usage-ledger/memory-YYYY-MM.jsonl``
so the independent Python ``crabot-memory`` process never contends with ``crabot-agent``
writing ``events-YYYY-MM.jsonl``. ``HarnessUsageLedger`` merges both streams into
``by_actor`` (as ``actor_kind="memory"``) and total usage summaries.

Zero prompt text, zero memory content, zero paths, and zero credentials are persisted.
All I/O errors are caught and logged as warnings so ledger persistence never disrupts
memory LLM calls.
"""

from __future__ import annotations

import json
import logging
import math
import os
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)


def _safe_non_neg_int(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0:
        return int(round(value))
    return 0


def _get_field(obj: Any, name: str) -> Any:
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj.get(name)
    return getattr(obj, name, None)


def estimate_text_tokens(text: str) -> int:
    """Deterministic local CJK/ASCII token estimator aligned with crabot-agent."""
    if not text:
        return 0
    cjk = 0
    other = 0
    for ch in text:
        code = ord(ch)
        if (
            0x4E00 <= code <= 0x9FFF
            or 0x3400 <= code <= 0x4DBF
            or 0x3040 <= code <= 0x30FF
            or 0xAC00 <= code <= 0xD7AF
        ):
            cjk += 1
        else:
            other += 1
    estimated = math.ceil(cjk * 1.5 + other / 3.8)
    return max(1, estimated)


def estimate_messages_tokens(messages: List[Dict[str, Any]]) -> int:
    total = 0
    for msg in messages:
        content = msg.get("content")
        if isinstance(content, str):
            text = content
        elif content is not None:
            try:
                text = json.dumps(content, ensure_ascii=False)
            except Exception:
                text = str(content)
        else:
            text = ""
        total += 4 + estimate_text_tokens(text)
    return max(1, total)


def resolve_memory_usage_ledger_dir() -> Optional[Path]:
    """Resolve `$DATA_DIR/agent/usage-ledger` when running under a configured data root."""
    explicit = os.environ.get("CRABOT_USAGE_LEDGER_DIR", "").strip()
    if explicit:
        return Path(explicit).resolve()

    agent_dir = os.environ.get("CRABOT_AGENT_DATA_DIR", "").strip()
    if agent_dir:
        return Path(agent_dir).resolve() / "usage-ledger"

    data_dir = os.environ.get("DATA_DIR", "").strip()
    if data_dir:
        return Path(data_dir).resolve() / "agent" / "usage-ledger"

    memory_dir = os.environ.get("CRABOT_MEMORY_DATA_DIR", "").strip()
    if memory_dir:
        return Path(memory_dir).resolve().parent / "agent" / "usage-ledger"

    return None


def extract_provider_usage(
    fmt: str,
    raw_usage: Any,
) -> Optional[Tuple[int, int, int, int]]:
    """Extract `(input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)`.

    Returns ``None`` when the provider omitted usage or returned all-zero dummy counts.
    """
    if raw_usage is None:
        return None

    if fmt == "anthropic":
        input_tokens = _safe_non_neg_int(_get_field(raw_usage, "input_tokens"))
        output_tokens = _safe_non_neg_int(_get_field(raw_usage, "output_tokens"))
        cache_read = _safe_non_neg_int(_get_field(raw_usage, "cache_read_input_tokens"))
        cache_create = _safe_non_neg_int(_get_field(raw_usage, "cache_creation_input_tokens"))
    elif fmt == "openai-responses":
        gross_in = _safe_non_neg_int(_get_field(raw_usage, "input_tokens"))
        output_tokens = _safe_non_neg_int(_get_field(raw_usage, "output_tokens"))
        details = _get_field(raw_usage, "input_tokens_details")
        cache_read = _safe_non_neg_int(_get_field(details, "cached_tokens"))
        input_tokens = max(0, gross_in - cache_read)
        cache_create = 0
    else:
        # openai / gemini chat.completions
        gross_in = _safe_non_neg_int(
            _get_field(raw_usage, "prompt_tokens") or _get_field(raw_usage, "input_tokens")
        )
        output_tokens = _safe_non_neg_int(
            _get_field(raw_usage, "completion_tokens") or _get_field(raw_usage, "output_tokens")
        )
        details = _get_field(raw_usage, "prompt_tokens_details") or _get_field(
            raw_usage, "input_tokens_details"
        )
        cache_read = _safe_non_neg_int(_get_field(details, "cached_tokens"))
        input_tokens = max(0, gross_in - cache_read)
        cache_create = _safe_non_neg_int(_get_field(raw_usage, "cache_creation_input_tokens"))

    if input_tokens + output_tokens + cache_read + cache_create <= 0:
        return None
    return (input_tokens, output_tokens, cache_read, cache_create)


def record_memory_llm_usage(
    *,
    fmt: str,
    model_id: str,
    messages: List[Dict[str, Any]],
    output_text: str,
    raw_usage: Any,
    started_monotonic: float,
    ledger_dir: Optional[Path] = None,
) -> Optional[Dict[str, Any]]:
    """Append one desensitized memory LLM usage record to `memory-YYYY-MM.jsonl`.

    Best-effort: never raises to callers.
    """
    try:
        target_dir = ledger_dir if ledger_dir is not None else resolve_memory_usage_ledger_dir()
        if target_dir is None:
            return None

        extracted = extract_provider_usage(fmt, raw_usage)
        if extracted is not None:
            input_tokens, output_tokens, cache_read, cache_create = extracted
            usage_source = "provider"
        else:
            input_tokens = estimate_messages_tokens(messages)
            output_tokens = estimate_text_tokens(output_text) if output_text else 1
            cache_read = 0
            cache_create = 0
            usage_source = "estimated"

        total_tokens = input_tokens + output_tokens + cache_read + cache_create
        now_dt = datetime.now(timezone.utc)
        ts = now_dt.isoformat().replace("+00:00", "Z")
        month_key = now_dt.strftime("%Y-%m")
        duration_ms = max(0, int(round((time.monotonic() - started_monotonic) * 1000)))

        record: Dict[str, Any] = {
            "v": 1,
            "id": f"mem:{uuid.uuid4()}",
            "ts": ts,
            "duration_ms": duration_ms,
            "actor_kind": "memory",
            "purpose": "memory",
            "format": fmt or "openai",
            "model_id": model_id or "unknown",
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cache_read_tokens": cache_read,
            "cache_creation_tokens": cache_create,
            "total_tokens": total_tokens,
            "usage_source": usage_source,
            "tool_calls": 0,
        }

        target_dir.mkdir(parents=True, exist_ok=True)
        target_file = target_dir / f"memory-{month_key}.jsonl"
        with target_file.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
        return record
    except Exception as exc:
        logger.warning("Failed to persist crabot-memory usage ledger record: %s", exc)
        return None
