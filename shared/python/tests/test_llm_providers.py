"""Built-in llama.cpp / cloud summarization adapters with a fake transport (no network)."""

from __future__ import annotations

from datetime import datetime, timezone
from uuid import uuid4

import pytest

from lectra_core import (
    NO_ASSIGNMENT_MESSAGE,
    CloudLLMAdapter,
    LLMProviderError,
    LlamaCppLLMAdapter,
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


LOCAL_URL = "http://127.0.0.1:5001"


def _chat(content: str) -> dict:
    return {"choices": [{"message": {"content": content}}]}


def _local(model_id: str = "m", **kw) -> LlamaCppLLMAdapter:
    return LlamaCppLLMAdapter(model_id, base_url=LOCAL_URL, **kw)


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


class ScriptedTransport:
    """Replies by looking at the user prompt (order independent)."""

    def __init__(self, reply_for):
        self.reply_for = reply_for
        self.calls: list[tuple[str, dict, dict]] = []

    def __call__(self, url, headers, body, timeout):
        self.calls.append((url, dict(headers), dict(body)))
        return _chat(self.reply_for(body["messages"][1]["content"]))


def test_resolve_citations_maps_markers_and_drops_unknown_numbers():
    rev = _revision(3)
    text, cites = resolve_citations("- A [S1]\n- B [S2, S3]\n- C [S9]\n- D [S2-S3]", rev)
    assert text.splitlines() == ["- A [00:00]", "- B [01:01, 02:02]", "- C", "- D [01:01, 02:02]"]
    assert [c.segment_id for c in cites] == [s.segment_id for s in rev.segments]


def test_local_summary_records_real_provider_and_citations():
    rev = _revision(3)
    t = FakeTransport([_chat("<think>x</think>## 概要\n- 内容 [S2]")])
    summary = _local("qwen3.5-9b-gguf", transport=t).summarize(_request(rev))
    assert summary.provider == "llamacpp" and summary.model_id == "qwen3.5-9b-gguf"
    assert "think" not in summary.markdown and "[01:01]" in summary.markdown
    assert [c.segment_id for c in summary.citations] == [rev.segments[1].segment_id]
    url, _, body = t.calls[0]
    assert url == "http://127.0.0.1:5001/v1/chat/completions"
    # Timestamps are not shown to the model (it copied them into the prose).
    assert "[S1] 発話1" in body["messages"][1]["content"]
    assert "00:00" not in body["messages"][1]["content"]


def test_long_transcript_is_summarized_in_parts_then_merged(monkeypatch):
    monkeypatch.setattr(LlamaCppLLMAdapter, "max_chars", 40)
    rev = _revision(6, text="とても長い講義の発話です")
    t = ScriptedTransport(lambda user: "## 概要\n- まとめ [S1, S6]" if "# メモ" in user else "- メモ [S1]")
    prompt = "登場人物だけを取り出してください。"
    request = SummaryRequest(session_id=rev.session_id, revision=rev, template_id="custom", custom_prompt=prompt)
    summary = _local(transport=t).summarize(request)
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
    t = FakeTransport([_chat("<think>only</think>")])
    with pytest.raises(LLMProviderError):
        _local(transport=t).summarize(_request(rev))


def test_unknown_template_uses_lecture_summary_instruction():
    assert llm_providers.TEMPLATE_INSTRUCTIONS.get("lecture_summary")


def test_inline_markers_and_stray_times_move_to_one_trailing_reference():
    rev = _revision(3)
    text, cites = resolve_citations("- 定義 [S1] と（05:13）例 [S3] を説明。[12:34]\n本文", rev)
    assert text.splitlines() == ["- 定義と例を説明。 [00:00, 02:02]", "本文"]
    assert len(cites) == 2


def _assignment_revision(texts: list[str]) -> TranscriptRevision:
    rev = _revision(len(texts))
    for seg, text in zip(rev.segments, texts):
        seg.verbatim = text
    return rev


def test_assignment_template_without_mentions_answers_without_calling_the_model():
    rev = _assignment_revision(["今日は光合成の仕組みを見ます", "葉緑体の構造です", "以上です"])
    t = FakeTransport([])
    request = SummaryRequest(session_id=rev.session_id, revision=rev, template_id="課題・試験情報")
    summary = _local(transport=t).summarize(request)
    assert t.calls == []
    assert summary.markdown.strip() == NO_ASSIGNMENT_MESSAGE
    assert summary.citations == []


def test_assignment_template_sends_only_coursework_talk():
    texts = ["光合成の話をします"] * 5 + ["レポートは来週の金曜までに manaba で提出してください", "では続き"] + ["葉緑体の話"] * 5
    rev = _assignment_revision(texts)
    t = ScriptedTransport(lambda user: "## 課題・試験情報\n- レポート提出 [S6]\n  - 締切: 来週金曜 [S6]")
    request = SummaryRequest(session_id=rev.session_id, revision=rev, template_id="課題・試験情報")
    summary = _local(transport=t).summarize(request)
    user = t.calls[0][2]["messages"][1]["content"]
    assert "[S6] レポート" in user and "[S5]" in user and "[S7]" in user
    assert "[S1]" not in user and "[S12]" not in user
    assert "講義内容の要約・解説は一切書かない" in user
    assert [c.segment_id for c in summary.citations] == [rev.segments[5].segment_id]


def test_assignment_model_saying_no_mention_is_normalized():
    rev = _assignment_revision(["試験の話は来週します"])
    t = ScriptedTransport(lambda user: "課題・試験に関する言及はありません。")
    request = SummaryRequest(session_id=rev.session_id, revision=rev, template_id="課題・試験情報")
    assert _local(transport=t).summarize(request).markdown.strip() == NO_ASSIGNMENT_MESSAGE


def test_each_template_has_its_own_part_instruction(monkeypatch):
    monkeypatch.setattr(LlamaCppLLMAdapter, "max_chars", 30)
    rev = _revision(4, text="長い講義の発話です。重要な定義")
    t = ScriptedTransport(lambda user: "## 重要語句\n- **定義**: 説明 [S1]" if "# メモ" in user else "- 定義 [S1]")
    request = SummaryRequest(session_id=rev.session_id, revision=rev, template_id="重要語句")
    _local(transport=t).summarize(request)
    first = t.calls[0][2]["messages"][1]["content"]
    assert "重要な用語・概念" in first and "話題・定義・例" not in first


def test_local_streams_progress_with_text_and_thinking():
    rev = _revision(2)
    events: list[dict] = []

    def stream(url, headers, body, timeout, on_json):
        assert body["stream"] is True
        on_json({"choices": [{"delta": {"reasoning_content": "考え中"}}]})
        on_json({"choices": [{"delta": {"content": "## 概要\n"}}]})
        on_json({"choices": [{"delta": {"content": "- 内容 [S1]"}, "finish_reason": "stop"}]})

    adapter = _local(transport=FakeTransport([]), stream_transport=stream)
    request = SummaryRequest(session_id=rev.session_id, revision=rev, template_id="講義要約", on_progress=events.append)
    summary = adapter.summarize(request)
    assert "- 内容 [00:00]" in summary.markdown
    assert events[0]["stage"] == "generate"
    assert any(e.get("thinking") == "考え中" for e in events)
    assert any("- 内容 [S1]" in e.get("text", "") for e in events)
    assert events[-1] == {"stage": "done"}


def test_answer_cites_only_known_passages():
    t = ScriptedTransport(lambda user: "- 試験範囲は第1〜5回 [C1, C9]（12:00）\n- 持ち込み不可 [C2]")
    passages = [{"ref": "C1", "label": "第5回 · 10:00", "text": "試験範囲は第1回から5回"}, {"ref": "C2", "label": "x", "text": "持ち込みは不可"}]
    text, used = _local(transport=t).answer("試験範囲は？", passages)
    assert used == ["C1", "C2"]
    assert "[C" not in text and "12:00" not in text
    assert "引用データ" in t.calls[0][2]["messages"][1]["content"]


@pytest.mark.parametrize("marker", ["[C1-C3]", "[C1-3]", "[C1〜C3]", "[C1, 2, C3]"])
def test_answer_cites_every_passage_of_a_range(marker):
    t = ScriptedTransport(lambda user: f"- 範囲 {marker}")
    passages = [{"ref": f"C{n}", "label": "x", "text": "y"} for n in (1, 2, 3, 4)]
    text, used = _local(transport=t).answer("範囲は？", passages)
    assert used == ["C1", "C2", "C3"] and "[C" not in text


def test_answer_without_passages_still_asks_the_model():
    t = ScriptedTransport(lambda user: "講義の要点整理などができます [C1]")
    text, used = _local(transport=t).answer("何ができる？", [])
    assert text == "講義の要点整理などができます" and used == []
    assert "該当する講義の記録はありません" in t.calls[0][2]["messages"][1]["content"]


def test_llamacpp_summary_uses_openai_api_with_key_and_no_thinking():
    rev = _revision(2)
    t = FakeTransport([{"choices": [{"message": {"content": "## 概要\n- 内容 [S2]"}}]}])
    adapter = LlamaCppLLMAdapter("qwen3.5-9b-gguf", base_url="http://127.0.0.1:5001", api_key="k123", transport=t)
    summary = adapter.summarize(_request(rev))
    assert summary.provider == "llamacpp" and summary.model_id == "qwen3.5-9b-gguf"
    assert "[01:01]" in summary.markdown
    url, headers, body = t.calls[0]
    assert url == "http://127.0.0.1:5001/v1/chat/completions"
    assert headers == {"Authorization": "Bearer k123"}
    assert body["chat_template_kwargs"] == {"enable_thinking": False} and body["stream"] is False


def test_llamacpp_refuses_non_loopback_url_and_scrubs_key():
    with pytest.raises(LLMProviderError):
        LlamaCppLLMAdapter("m", base_url="http://example.com:5001")
    t = FakeTransport([LLMProviderError("HTTP 401: bad key k123")])
    adapter = LlamaCppLLMAdapter("m", base_url="http://127.0.0.1:5001", api_key="k123", transport=t)
    with pytest.raises(LLMProviderError) as exc:
        adapter.summarize(_request(_revision(1)))
    assert "k123" not in str(exc.value)


def test_llamacpp_streams_server_sent_events():
    rev = _revision(2)
    events: list[dict] = []

    def stream(url, headers, body, timeout, on_json):
        assert body["stream"] is True
        on_json({"choices": [{"delta": {"reasoning_content": "考え中"}}]})
        on_json({"choices": [{"delta": {"content": "## 概要\n"}}]})
        on_json({"choices": [{"delta": {"content": "- 内容 [S1]"}, "finish_reason": "stop"}]})

    adapter = LlamaCppLLMAdapter("m", base_url="http://127.0.0.1:5001", transport=FakeTransport([]), stream_transport=stream)
    request = SummaryRequest(session_id=rev.session_id, revision=rev, template_id="講義要約", on_progress=events.append)
    assert "- 内容 [00:00]" in adapter.summarize(request).markdown
    assert any(e.get("thinking") == "考え中" for e in events)


def test_stream_reader_accepts_sse_lines(monkeypatch):
    lines = [b'data: {"choices": [{"delta": {"content": "a"}}]}\n', b"\n", b"data: [DONE]\n"]

    class Resp:
        def __enter__(self):
            return iter(lines)

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(llm_providers.urllib.request, "urlopen", lambda req, timeout: Resp())
    seen: list[dict] = []
    llm_providers.http_post_ndjson("http://127.0.0.1:1/x", {}, {}, 1.0, seen.append)
    assert seen == [{"choices": [{"delta": {"content": "a"}}]}]


def test_gemini_streams_sse_and_separates_thought_parts():
    rev = _revision(2)
    events: list[dict] = []
    seen_url: list[str] = []

    def stream(url, headers, body, timeout, on_json):
        seen_url.append(url)
        assert headers == {"x-goog-api-key": "KEY123"}
        on_json({"candidates": [{"content": {"parts": [{"text": "思考中...", "thought": True}]}}]})
        on_json({"candidates": [{"content": {"parts": [{"text": "## 概要\n"}]}}]})
        on_json({"candidates": [{"content": {"parts": [{"text": "- 要点 [S1]"}]}, "finishReason": "STOP"}]})

    adapter = CloudLLMAdapter("gemini", "gemini-2.5-flash", "KEY123", transport=FakeTransport([]), stream_transport=stream)
    req = SummaryRequest(
        session_id=rev.session_id,
        revision=rev,
        template_id="講義要約",
        policy=SessionPolicy(cloud_ai_allowed=True),
        on_progress=events.append,
    )
    summary = adapter.summarize(req)
    assert seen_url == [
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
    ]
    assert "思考中" not in summary.markdown
    assert "- 要点 [00:00]" in summary.markdown
    assert any(e.get("thinking") == "思考中..." for e in events)
    assert any("- 要点 [S1]" in e.get("text", "") for e in events)
    assert events[-1] == {"stage": "done"}


def test_openai_and_anthropic_cloud_streaming():
    rev = _revision(1)

    def openai_stream(url, headers, body, timeout, on_json):
        assert url == "https://api.openai.com/v1/chat/completions"
        assert body["stream"] is True
        on_json({"choices": [{"delta": {"content": "- OpenAI [S1]"}, "finish_reason": "stop"}]})

    s1 = CloudLLMAdapter("openai", "gpt-4.1-mini", "K", transport=FakeTransport([]), stream_transport=openai_stream).summarize(
        _request(rev, cloud_allowed=True)
    )
    assert "- OpenAI [00:00]" in s1.markdown

    def anthropic_stream(url, headers, body, timeout, on_json):
        assert url == "https://api.anthropic.com/v1/messages"
        assert body["stream"] is True
        on_json({"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "t"}})
        on_json({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "- Claude [S1]"}})
        on_json({"type": "message_stop"})

    events: list[dict] = []
    req = SummaryRequest(
        session_id=rev.session_id,
        revision=rev,
        template_id="講義要約",
        policy=SessionPolicy(cloud_ai_allowed=True),
        on_progress=events.append,
    )
    s2 = CloudLLMAdapter("anthropic", "claude-sonnet-5-5", "K", transport=FakeTransport([]), stream_transport=anthropic_stream).summarize(req)
    assert "- Claude [00:00]" in s2.markdown
    assert any(e.get("thinking") == "t" for e in events)


def test_http_post_ndjson_retries_on_503_once_before_succeeding(monkeypatch):
    import io
    import urllib.error

    attempts = [0]
    sleeps: list[float] = []

    class Resp:
        def __enter__(self):
            return iter([b'data: {"candidates": [{"content": {"parts": [{"text": "ok"}]}}]}\n'])

        def __exit__(self, *a):
            return False

    def fake_urlopen(req, timeout):
        attempts[0] += 1
        if attempts[0] == 1:
            raise urllib.error.HTTPError(
                req.full_url,
                503,
                "Service Unavailable",
                hdrs={},
                fp=io.BytesIO(b'{"error":{"message":"high demand"}}'),
            )
        return Resp()

    monkeypatch.setattr(llm_providers.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(llm_providers.time, "sleep", sleeps.append)
    seen: list[dict] = []
    llm_providers.http_post_ndjson("https://generativelanguage.googleapis.com/x", {}, {}, 10.0, seen.append)
    assert attempts[0] == 2
    assert sleeps == [3.0]
    assert len(seen) == 1


def test_http_post_never_retries_429_or_timeout(monkeypatch):
    import io
    import urllib.error

    attempts = [0]
    sleeps: list[float] = []

    def fake_429(req, timeout):
        attempts[0] += 1
        raise urllib.error.HTTPError(
            req.full_url,
            429,
            "Too Many Requests",
            hdrs={"Retry-After": "2"},
            fp=io.BytesIO(b'{"error":{"message":"quota exceeded"}}'),
        )

    monkeypatch.setattr(llm_providers.urllib.request, "urlopen", fake_429)
    monkeypatch.setattr(llm_providers.time, "sleep", sleeps.append)
    with pytest.raises(LLMProviderError, match="HTTP 429"):
        llm_providers.http_post_ndjson("https://generativelanguage.googleapis.com/x", {}, {}, 10.0, lambda _: None)
    assert attempts[0] == 1
    assert sleeps == []

    attempts[0] = 0

    def fake_timeout(req, timeout):
        attempts[0] += 1
        raise TimeoutError("timed out")

    monkeypatch.setattr(llm_providers.urllib.request, "urlopen", fake_timeout)
    with pytest.raises(LLMProviderError):
        llm_providers.http_post_ndjson("https://generativelanguage.googleapis.com/x", {}, {}, 10.0, lambda _: None)
    assert attempts[0] == 1
    assert sleeps == []


def test_gemini_requests_thoughts_and_falls_back_when_unsupported():
    rev = _revision(1)
    bodies: list[dict] = []

    def stream(url, headers, body, timeout, on_json):
        bodies.append(body)
        if "generationConfig" in body:
            raise LLMProviderError("HTTP 400: thinkingConfig is not supported for this model")
        on_json({"candidates": [{"content": {"parts": [{"text": "- 結果 [S1]"}]}, "finishReason": "STOP"}]})

    adapter = CloudLLMAdapter("gemini", "gemini-legacy", "KEY", transport=FakeTransport([]), stream_transport=stream)
    summary = adapter.summarize(_request(rev, cloud_allowed=True))
    assert len(bodies) == 2
    assert bodies[0]["generationConfig"] == {"thinkingConfig": {"includeThoughts": True}}
    assert "generationConfig" not in bodies[1]
    assert "- 結果 [00:00]" in summary.markdown


def test_answer_records_last_thinking_from_stream():
    def stream(url, headers, body, timeout, on_json):
        on_json({"candidates": [{"content": {"parts": [{"text": "根拠を確認", "thought": True}]}}]})
        on_json({"candidates": [{"content": {"parts": [{"text": "- 答え [C1]"}]}, "finishReason": "STOP"}]})

    adapter = CloudLLMAdapter("gemini", "gemini-2.5-flash", "KEY", transport=FakeTransport([]), stream_transport=stream)
    events: list[dict] = []
    answer, cited = adapter.answer("質問", [{"ref": "C1", "label": "講義", "text": "本文"}], events.append)
    assert answer == "- 答え" and cited == ["C1"]
    assert adapter.last_thinking == "根拠を確認"
    assert any(e.get("is_cloud") is True and e.get("provider") == "gemini" for e in events)


@pytest.mark.parametrize("provider", ["gemini", "anthropic", "openai"])
def test_history_and_connection_probe(provider):
    bodies = []

    def transport(url, headers, body, timeout):
        bodies.append(body)
        return {"choices": [{"message": {"content": "OK"}}], "content": [{"type": "text", "text": "OK"}],
                "candidates": [{"content": {"parts": [{"text": "OK"}]}}]}

    adapter = CloudLLMAdapter(provider, "model", "fake", transport=transport)
    history = [{"role": "user", "content": "first"}, {"role": "assistant", "content": "second"}]
    adapter.answer("more", [{"ref": "C1", "text": "lecture"}], history=history)
    if provider == "gemini":
        assert [m["role"] for m in bodies[0]["contents"]] == ["user", "model", "user"]
    else:
        assert bodies[0]["messages"][-3:-1] == history
    adapter.test_connection()
    assert "Reply OK" in str(bodies[1]) and "first" not in str(bodies[1])


def test_gemini4_uses_low_thinking_level_with_fallback():
    seen: list[dict] = []

    def stream_transport(url, headers, body, timeout, on_json):
        seen.append(body)
        if len(seen) == 1:
            raise LLMProviderError("HTTP 400: thinkingLevel not supported")
        on_json({"candidates": [{"content": {"parts": [{"text": "thought", "thought": True}, {"text": "answer"}]}}]})

    adapter = CloudLLMAdapter("gemini", "gemini-4-hydrogen", "key", stream_transport=stream_transport)
    out = adapter.chat("sys", "usr")
    assert out == "answer"
    assert seen[0]["generationConfig"]["thinkingConfig"] == {"thinkingLevel": "low", "includeThoughts": True}
    assert seen[1]["generationConfig"]["thinkingConfig"] == {"includeThoughts": True}


def test_openrouter_test_connection_succeeds():
    calls: list[tuple[str, dict]] = []

    def transport(url, headers, body, timeout):
        calls.append((url, body))
        return {"choices": [{"message": {"content": "OK"}}]}

    adapter = CloudLLMAdapter("openrouter", "google/gemini-2.5-flash", "key", transport=transport)
    adapter.test_connection()
    assert calls[0][0] == "https://openrouter.ai/api/v1/chat/completions"
    assert calls[0][1]["max_tokens"] == 32


def test_openai_reasoning_model_uses_low_effort_with_fallback():
    seen: list[dict] = []

    def stream_transport(url, headers, body, timeout, on_json):
        seen.append(body)
        if len(seen) == 1:
            raise LLMProviderError("HTTP 400: reasoning_effort unsupported")
        on_json({"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]})

    adapter = CloudLLMAdapter("openai", "gpt-5-mini", "key", stream_transport=stream_transport)
    assert adapter.chat("sys", "usr") == "ok"
    assert seen[0]["reasoning_effort"] == "low"
    assert "reasoning_effort" not in seen[1]


def test_anthropic_history_drops_empty_turns_and_keeps_alternation():
    seen: list[dict] = []

    def stream_transport(url, headers, body, timeout, on_json):
        seen.append(body)
        on_json({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "ok"}})

    adapter = CloudLLMAdapter("anthropic", "claude-sonnet-4-5", "key", stream_transport=stream_transport)
    history = [
        {"role": "assistant", "content": "leading stray"},
        {"role": "user", "content": "q1"},
        {"role": "assistant", "content": ""},  # cancelled/failed turn
        {"role": "user", "content": "q2"},
        {"role": "assistant", "content": "a2"},
        {"role": "user", "content": "orphan q3"},
    ]
    assert adapter.chat("sys", "current q", history=history) == "ok"
    roles = [m["role"] for m in seen[0]["messages"]]
    assert roles == ["user", "assistant", "user"]
    assert seen[0]["messages"][0]["content"] == "q1\n\nq2"
    assert seen[0]["messages"][1]["content"] == "a2"
    assert seen[0]["messages"][2]["content"] == "current q"


def test_cerebras_streams_parsed_reasoning_and_tests_connection():
    seen_stream: list[tuple[str, dict]] = []
    deltas: list[tuple[str, str]] = []

    def stream_transport(url, headers, body, timeout, on_json):
        seen_stream.append((url, body))
        on_json({"choices": [{"delta": {"reasoning": "思考中"}}]})
        on_json({"choices": [{"delta": {"content": "## 概要\n- 要点"}, "finish_reason": "stop"}]})

    seen_probe: list[tuple[str, dict]] = []

    def transport(url, headers, body, timeout):
        seen_probe.append((url, body))
        return {"choices": [{"message": {"content": "OK"}}]}

    adapter = CloudLLMAdapter("cerebras", "qwen-3.8-27b", "csk-test", transport=transport, stream_transport=stream_transport)
    assert adapter.max_chars == llm_providers.CEREBRAS_MAX_CHARS
    out = adapter.chat("sys", "usr", on_delta=lambda t, c: deltas.append((t, c)))
    assert out == "## 概要\n- 要点"
    assert seen_stream[0][0] == "https://api.cerebras.ai/v1/chat/completions"
    assert seen_stream[0][1]["reasoning_format"] == "parsed"
    assert any(t == "思考中" for t, _ in deltas)

    adapter.test_connection()
    assert seen_probe[0][0] == "https://api.cerebras.ai/v1/chat/completions"
    assert seen_probe[0][1]["max_completion_tokens"] == 64


def test_cerebras_falls_back_when_reasoning_format_unsupported():
    seen: list[dict] = []

    def stream_transport(url, headers, body, timeout, on_json):
        seen.append(body)
        if len(seen) == 1:
            raise LLMProviderError("HTTP 400: reasoning_format not supported for this model")
        on_json({"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]})

    adapter = CloudLLMAdapter("cerebras", "llama3.1-8b", "csk-test", stream_transport=stream_transport)
    assert adapter.chat("sys", "usr") == "ok"
    assert seen[0]["reasoning_format"] == "parsed"
    assert "reasoning_format" not in seen[1]


def test_custom_openai_compatible_provider_chat_and_connection():
    seen_stream: list[tuple[str, dict, dict]] = []
    seen_probe: list[tuple[str, dict, dict]] = []

    def stream_transport(url, headers, body, timeout, on_json):
        seen_stream.append((url, headers, body))
        on_json({"choices": [{"delta": {"content": "## 要約\n- 完了"}, "finish_reason": "stop"}]})

    def transport(url, headers, body, timeout):
        seen_probe.append((url, headers, body))
        return {"choices": [{"message": {"content": "OK"}}]}

    adapter = CloudLLMAdapter(
        "custom",
        "text-standard",
        "sk-dhu-test",
        base_url="https://api.reality-science.com/v1/",
        transport=transport,
        stream_transport=stream_transport,
    )
    out = adapter.chat("sys", "usr")
    assert out == "## 要約\n- 完了"
    assert seen_stream[0][0] == "https://api.reality-science.com/v1/chat/completions"
    assert seen_stream[0][1]["Authorization"] == "Bearer sk-dhu-test"
    assert seen_stream[0][2]["model"] == "text-standard"

    adapter.test_connection()
    assert seen_probe[0][0] == "https://api.reality-science.com/v1/chat/completions"
    assert seen_probe[0][2]["max_tokens"] == 32

    # Already-suffixed /chat/completions is normalized without duplicating the path.
    adapter_full = CloudLLMAdapter(
        "custom",
        "text-basic",
        "sk-dhu-test",
        base_url="https://api.reality-science.com/v1/chat/completions",
        transport=transport,
    )
    assert adapter_full._openai_compatible_url() == "https://api.reality-science.com/v1/chat/completions"


def test_custom_provider_rejects_invalid_or_disallowed_base_url():
    with pytest.raises(LLMProviderError):
        CloudLLMAdapter("custom", "text-standard", "sk-test", base_url="")
    with pytest.raises(LLMProviderError):
        CloudLLMAdapter("custom", "text-standard", "sk-test", base_url="ftp://example.com/v1")
    with pytest.raises(LLMProviderError):
        CloudLLMAdapter("custom", "text-standard", "sk-test", base_url="https://user:pass@example.com/v1")
    with pytest.raises(LLMProviderError):
        CloudLLMAdapter("openai", "gpt-4.1-mini", "sk-test", base_url="https://example.com/v1")


def test_spaces_of_the_text_survive_marker_removal():
    t = ScriptedTransport(lambda user: "「植物生理学 第5回 光合成」の範囲 [C1] です。\n- 定義 [C1] と例 [C1] 。\n- uses light [C1] and water [C1]")
    text, _ = _local(transport=t).answer("q", [{"ref": "C1", "label": "x", "text": "y"}])
    assert text == "「植物生理学 第5回 光合成」の範囲です。\n- 定義と例。\n- uses light and water"
