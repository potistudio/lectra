from __future__ import annotations

import pytest

from lectra_core import CloudLLMAdapter, LLMProviderError
from lectra_core.llm_usage import UsageMeter


@pytest.mark.parametrize(
    "chunks, expected",
    [
        ([{"choices": [], "usage": None}, {"choices": [], "usage": {"prompt_tokens": 90, "completion_tokens": 7}}], (90, 7)),
        (
            [
                {"type": "message_start", "message": {"usage": {"input_tokens": 10, "cache_read_input_tokens": 80, "output_tokens": 1}}},
                {"type": "message_delta", "usage": {"output_tokens": 7}},
            ],
            (90, 7),
        ),
        (
            [
                {"usageMetadata": {"promptTokenCount": 90, "thoughtsTokenCount": 4}},
                {"usageMetadata": {"promptTokenCount": 90, "candidatesTokenCount": 3, "thoughtsTokenCount": 4}},
            ],
            (90, 7),
        ),
    ],
)
def test_cumulative_counts_are_kept_once_and_requests_are_added(chunks, expected):
    meter = UsageMeter()
    assert meter.total() is None
    for n in (1, 2):
        meter.begin_request()
        for chunk in chunks:
            meter.feed(chunk)
        assert meter.total() == {"input_tokens": expected[0] * n, "output_tokens": expected[1] * n}


def test_server_without_usage_option_still_answers():
    bodies = []

    def stream(url, headers, body, timeout, on_json):
        bodies.append(body)
        if "stream_options" in body:
            raise LLMProviderError("HTTP 400: Unrecognized request argument: stream_options")
        on_json({"choices": [{"delta": {"content": "ok"}}]})

    adapter = CloudLLMAdapter("custom", "m", "K", base_url="https://llm.example/v1", stream_transport=stream)
    assert adapter.answer("q", [])[0] == "ok"
    assert len(bodies) == 2 and adapter.usage.total() is None


def test_progress_carries_usage():
    def stream(url, headers, body, timeout, on_json):
        on_json({"choices": [{"delta": {"content": "ok"}}]})
        on_json({"choices": [], "usage": {"prompt_tokens": 5, "completion_tokens": 2}})

    events: list[dict] = []
    CloudLLMAdapter("openai", "m", "K", stream_transport=stream).answer("q", [], events.append)
    assert "usage" not in events[0]
    assert events[-2]["usage"] == {"input_tokens": 5, "output_tokens": 2}
