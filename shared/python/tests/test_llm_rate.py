from __future__ import annotations

import pytest

from lectra_core import CloudLLMAdapter, LLMProviderError, RateLimiter, ToolsUnsupportedError


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0
        self.waits: list[int] = []

    def limiter(self, per_minute, recent=(), **kw) -> RateLimiter:
        return RateLimiter(per_minute, recent, on_wait=self.waits.append, clock=lambda: self.now, sleep=self.sleep, **kw)

    def sleep(self, seconds: float) -> None:
        self.now += seconds


def test_no_minute_ever_holds_more_than_the_limit():
    clock = Clock()
    sent: list[float] = []
    limiter = clock.limiter(6, on_sent=sent.append)
    for _ in range(20):
        clock.now += 1.5  # the reply takes a moment
        limiter.acquire()
    assert all(b - a > 60 for a, b in zip(sent, sent[6:]))
    assert clock.waits and max(clock.waits) <= 61


def test_requests_before_a_restart_count_and_unlimited_never_waits():
    clock = Clock()
    clock.limiter(6, [990.0] * 6 + [900.0]).acquire()
    assert clock.now == pytest.approx(1051.0)
    clock = Clock()
    clock.limiter(6, [990.0] * 5 + [5000.0] * 3).acquire()  # times from the future are ignored
    unlimited = clock.limiter(None, [999.0] * 50)
    for _ in range(50):
        unlimited.acquire()
    assert clock.now == 1000.0


def _adapter(replies, limiter=None):
    calls: list[dict] = []

    def stream(url, headers, body, timeout, on_json):
        calls.append(body)
        reply = replies[min(len(calls), len(replies)) - 1]
        if isinstance(reply, Exception):
            raise reply
        on_json(reply)

    adapter = CloudLLMAdapter("custom", "m", "K", base_url="https://llm.example/v1", stream_transport=stream)
    adapter.limiter = limiter
    return adapter, calls


ANSWER = {"choices": [{"delta": {"content": "ok"}}]}
CALL = {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "a", "function": {"name": "t", "arguments": "{}"}}]}}]}


def test_429_waits_once_only_when_a_per_minute_limit_is_known():
    clock = Clock()
    error = LLMProviderError("HTTP 429: too many requests")
    adapter, calls = _adapter([error, ANSWER], clock.limiter(6))
    assert adapter.answer("q", [])[0] == "ok"
    assert len(calls) == 2 and clock.now >= 1060

    adapter, calls = _adapter([error], clock.limiter(6))
    with pytest.raises(LLMProviderError):
        adapter.answer("q", [])
    assert len(calls) == 2

    adapter, calls = _adapter([error], clock.limiter(None))
    with pytest.raises(LLMProviderError):
        adapter.answer("q", [])
    assert len(calls) == 1


def test_one_question_fits_in_a_tight_limit():
    clock = Clock()
    adapter, calls = _adapter([CALL, CALL, CALL, ANSWER], clock.limiter(6))
    assert adapter.answer_with_tools("q", [], lambda *_: {"content": "x"})[0] == "ok"
    assert len(calls) == 4 and calls[-1]["tool_choice"] == "none"
    assert clock.waits == []


def test_refused_features_are_not_tried_again():
    adapter, calls = _adapter([LLMProviderError("HTTP 400: tools are not supported"), ANSWER])
    for _ in range(2):
        with pytest.raises(ToolsUnsupportedError):
            adapter.answer_with_tools("q", [], lambda *_: {})
    assert len(calls) == 1
