"""Ollama / cloud summarization adapters with a fake transport (no network)."""

from __future__ import annotations

from datetime import datetime, timezone
from uuid import uuid4

import pytest

from lectra_core import (
    CloudLLMAdapter,
    LLMProviderError,
    OllamaLLMAdapter,
    PolicyViolationError,
    Segment,
    SessionPolicy,
    SummaryRequest,
    TranscriptRevision,
    resolve_citations,
)
from lectra_core import llm_providers


def _revision(n: int = 3, text: str = "発話") -> TranscriptRevision:
    sid = uuid4()
    return TranscriptRevision(
        revision_id=uuid4(),
        session_id=sid,
        created_at=datetime.now(timezone.utc),
        origin="asr",
        mode="verbatim",
        segments=[
            Segment(segment_id=uuid4(), start_ms=i * 61_000, end_ms=i * 61_000 + 5_000, verbatim=f"{text}{i + 1}")
            for i in range(n)
        ],
    )


def _request(rev: TranscriptRevision, cloud_allowed: bool = False) -> SummaryRequest:
    return SummaryRequest(
        session_id=rev.session_id,
        revision=rev,
        template_id="講義要約",
        policy=SessionPolicy(cloud_ai_allowed=cloud_allowed),
    )


class FakeTransport:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls: list[tuple[str, dict, dict]] = []

    def __call__(self, url, headers, body, timeout):
        self.calls.append((url, dict(headers), dict(body)))
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


def test_resolve_citations_maps_markers_and_drops_unknown_numbers():
    rev = _revision(3)
    text, cites = resolve_citations("- A [S1]\n- B [S2, S3]\n- C [S9]\n- D [S2-S3]", rev)
    assert "[00:00]" in text and "[01:01, 02:02]" in text
    assert "S9" not in text and "[S" not in text
    assert [c.segment_id for c in cites] == [s.segment_id for s in rev.segments]


def test_ollama_summary_records_real_provider_and_citations():
    rev = _revision(3)
    t = FakeTransport([{"message": {"content": "<think>x</think>## 概要\n- 内容 [S2]"}}])
    summary = OllamaLLMAdapter("qwen3.5:9b", transport=t).summarize(_request(rev))
    assert summary.provider == "ollama" and summary.model_id == "qwen3.5:9b"
    assert "think" not in summary.markdown and "[01:01]" in summary.markdown
    assert [c.segment_id for c in summary.citations] == [rev.segments[1].segment_id]
    url, _, body = t.calls[0]
    assert url == "http://127.0.0.1:11434/api/chat"
    assert "[S1] [00:00] 発話1" in body["messages"][1]["content"]


def test_ollama_retries_without_think_flag():
    rev = _revision(1)
    t = FakeTransport([LLMProviderError('HTTP 400: "m" does not support thinking'), {"message": {"content": "- a [S1]"}}])
    OllamaLLMAdapter("gemma3:4b", transport=t).summarize(_request(rev))
    assert "think" in t.calls[0][2] and "think" not in t.calls[1][2]


def test_ollama_refuses_non_loopback_url():
    with pytest.raises(LLMProviderError):
        OllamaLLMAdapter("m", base_url="http://example.com:11434")


def test_long_transcript_is_summarized_in_parts_then_merged(monkeypatch):
    monkeypatch.setattr(OllamaLLMAdapter, "max_chars", 40)
    rev = _revision(6, text="とても長い講義の発話です")
    replies = [{"message": {"content": f"- メモ [S{i}]"}} for i in range(1, 7)] + [{"message": {"content": "## 概要\n- まとめ [S1, S6]"}}]
    t = FakeTransport(replies)
    prompt = "登場人物だけを取り出してください。"
    request = SummaryRequest(session_id=rev.session_id, revision=rev, template_id="custom", custom_prompt=prompt)
    summary = OllamaLLMAdapter("m", transport=t).summarize(request)
    assert len(t.calls) > 2
    assert all(prompt in body["messages"][1]["content"] for _, _, body in t.calls)
    assert "メモ" in t.calls[-1][2]["messages"][1]["content"]
    assert len(summary.citations) == 2


def test_cloud_adapter_requires_session_permission():
    rev = _revision(1)
    adapter = CloudLLMAdapter("openai", "gpt-4.1-mini", "sk-test", transport=FakeTransport([]))
    with pytest.raises(PolicyViolationError):
        adapter.summarize(_request(rev, cloud_allowed=False))


@pytest.mark.parametrize(
    "provider,reply,url_part,header",
    [
        ("openai", {"choices": [{"message": {"content": "- a [S1]"}}]}, "api.openai.com", "Authorization"),
        ("openrouter", {"choices": [{"message": {"content": "- a [S1]"}}]}, "openrouter.ai", "Authorization"),
        ("anthropic", {"content": [{"type": "text", "text": "- a [S1]"}]}, "api.anthropic.com", "x-api-key"),
        ("gemini", {"candidates": [{"content": {"parts": [{"text": "- a [S1]"}]}}]}, "generativelanguage", "x-goog-api-key"),
    ],
)
def test_cloud_providers_request_shapes(provider, reply, url_part, header):
    rev = _revision(1)
    t = FakeTransport([reply])
    summary = CloudLLMAdapter(provider, "model-x", "KEY123", transport=t).summarize(_request(rev, cloud_allowed=True))
    url, headers, _ = t.calls[0]
    assert url_part in url and "KEY123" in headers[header]
    assert summary.provider == provider and summary.model_id == "model-x"
    assert len(summary.citations) == 1


def test_cloud_errors_never_contain_the_api_key():
    rev = _revision(1)
    t = FakeTransport([LLMProviderError("HTTP 401: bad key KEY123")])
    with pytest.raises(LLMProviderError) as exc:
        CloudLLMAdapter("openai", "m", "KEY123", transport=t).summarize(_request(rev, cloud_allowed=True))
    assert "KEY123" not in str(exc.value)


def test_empty_answer_is_an_error():
    rev = _revision(1)
    t = FakeTransport([{"message": {"content": "<think>only</think>"}}])
    with pytest.raises(LLMProviderError):
        OllamaLLMAdapter("m", transport=t).summarize(_request(rev))


def test_unknown_template_uses_lecture_summary_instruction():
    assert llm_providers.TEMPLATE_INSTRUCTIONS.get("lecture_summary")
