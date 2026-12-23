"""Tool-calling chat turns with a fake streaming transport (no network)."""

from __future__ import annotations

import json

import pytest

from lectra_core import CloudLLMAdapter, LLMProviderError, ToolsUnsupportedError
from lectra_core.llm_agent import MAX_TOOL_ROUNDS

TOOLS = [
    {
        "name": "search_lectures",
        "description": "search",
        "parameters": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]},
    }
]


def _openai_call(args: str, call_id: str = "a") -> list[dict]:
    half = len(args) // 2
    return [
        {"choices": [{"delta": {"tool_calls": [
            {"index": 0, "id": call_id, "function": {"name": "search_lectures", "arguments": args[:half]}}]}}]},
        {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": args[half:]}}]}}]},
    ]


CALL = {
    "openai": _openai_call('{"query": "試験"}'),
    "anthropic": [
        {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "調べる"}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "SIG"}},
        {"type": "content_block_start", "index": 1,
         "content_block": {"type": "tool_use", "id": "a", "name": "search_lectures", "input": {}}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": '{"query": '}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": '"試験"}'}},
    ],
    "gemini": [
        {"candidates": [{"content": {"parts": [
            {"functionCall": {"name": "search_lectures", "args": {"query": "試験"}}, "thoughtSignature": "SIG"}]}}]},
    ],
}
ANSWER = {
    "openai": [{"choices": [{"delta": {"content": "第1〜5回です [C1, C9]"}}]}],
    "anthropic": [
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "第1〜5回です [C1, C9]"}},
    ],
    "gemini": [{"candidates": [{"content": {"parts": [{"text": "第1〜5回です [C1, C9]"}]}}]}],
}


def _adapter(provider: str, replies: list, model: str = "model", base_url: str = "") -> tuple[CloudLLMAdapter, list[dict]]:
    bodies: list[dict] = []

    def stream(url, headers, body, timeout, on_json):
        bodies.append(json.loads(json.dumps(body)))
        reply = replies[min(len(bodies), len(replies)) - 1]
        if isinstance(reply, Exception):
            raise reply
        for obj in json.loads(json.dumps(reply)):
            on_json(obj)

    return CloudLLMAdapter(provider, model, "KEY", base_url=base_url, stream_transport=stream), bodies


def _run_tool(seen: list):
    def run(name, args):
        seen.append((name, args))
        return {"content": "[C1] 試験範囲は第1回から第5回", "refs": ["C1"]}

    return run


@pytest.mark.parametrize("provider", ["openai", "anthropic", "gemini"])
def test_model_looks_up_lectures_then_answers_with_known_refs(provider):
    adapter, bodies = _adapter(provider, [CALL[provider], ANSWER[provider]])
    seen: list = []
    history = [{"role": "user", "content": "q"}, {"role": "assistant", "content": "a"}]
    text, cited = adapter.answer_with_tools("試験範囲は？", TOOLS, _run_tool(seen), history=history)
    assert seen == [("search_lectures", {"query": "試験"})]
    assert text == "第1〜5回です" and cited == ["C1"]

    if provider == "openai":
        call, result = bodies[1]["messages"][-2:]
        assert json.loads(call["tool_calls"][0]["function"]["arguments"]) == {"query": "試験"}
        assert result["role"] == "tool" and result["tool_call_id"] == "a" and "[C1]" in result["content"]
    elif provider == "anthropic":
        call, result = bodies[1]["messages"][-2:]
        # Signed thinking goes back unchanged.
        assert call["content"][0] == {"type": "thinking", "thinking": "調べる", "signature": "SIG"}
        assert call["content"][1]["input"] == {"query": "試験"}
        assert result["content"][0]["tool_use_id"] == "a"
        assert bodies[0]["tools"][0]["input_schema"] == TOOLS[0]["parameters"]
        assert adapter.last_thinking == "調べる"
    else:
        call, result = bodies[1]["contents"][-2:]
        assert call["parts"][0]["thoughtSignature"] == "SIG"
        response = result["parts"][0]["functionResponse"]
        assert response["name"] == "search_lectures" and "id" not in response


def test_question_without_lookup_answers_directly():
    adapter, bodies = _adapter("openai", [[{"choices": [{"delta": {"content": "講義の質問に答えられます"}}]}]])
    text, cited = adapter.answer_with_tools("何ができる？", TOOLS, lambda *_: pytest.fail("no tool needed"))
    assert text == "講義の質問に答えられます" and cited == [] and len(bodies) == 1


def test_endless_lookups_are_stopped_and_answered():
    replies = [CALL["openai"]] * MAX_TOOL_ROUNDS + [ANSWER["openai"]]
    adapter, bodies = _adapter("openai", replies)
    seen: list = []
    text, _ = adapter.answer_with_tools("q", TOOLS, _run_tool(seen))
    assert text == "第1〜5回です" and len(seen) == MAX_TOOL_ROUNDS
    assert [b["tool_choice"] for b in bodies] == ["auto"] * MAX_TOOL_ROUNDS + ["none"]


def test_lecture_text_is_bounded():
    adapter, bodies = _adapter("openai", [CALL["openai"], ANSWER["openai"]])
    adapter.max_chars = 1000
    adapter.answer_with_tools("q", TOOLS, lambda *_: {"content": "あ" * 5000 + "[C1]", "refs": ["C1"]})
    assert len(bodies[1]["messages"][-1]["content"]) < 900
    assert bodies[1]["tool_choice"] == "none"


def test_broken_arguments_are_reported_to_the_model():
    adapter, bodies = _adapter("openai", [_openai_call('{"query": '), ANSWER["openai"]])
    adapter.answer_with_tools("q", TOOLS, lambda *_: pytest.fail("must not run"))
    assert "JSON" in bodies[1]["messages"][-1]["content"]
    assert bodies[1]["messages"][-2]["tool_calls"][0]["function"]["arguments"] == "{}"


def test_model_without_tool_support_is_distinguished_and_key_is_scrubbed():
    adapter, _ = _adapter("openrouter", [LLMProviderError("HTTP 404: No endpoints found that support tool use KEY")])
    with pytest.raises(ToolsUnsupportedError) as exc:
        adapter.answer_with_tools("q", TOOLS, lambda *_: {})
    assert "KEY" not in str(exc.value)
    adapter, _ = _adapter("openai", [LLMProviderError("HTTP 429: quota")])
    with pytest.raises(LLMProviderError) as other:
        adapter.answer_with_tools("q", TOOLS, lambda *_: {})
    assert not isinstance(other.value, ToolsUnsupportedError)


def test_reasoning_option_rejected_with_tools_is_retried_without_it():
    error = LLMProviderError("HTTP 400: Function tools with reasoning_effort are not supported")
    adapter, bodies = _adapter("openai", [error, ANSWER["openai"]], model="gpt-5-mini")
    assert adapter.answer_with_tools("q", TOOLS, lambda *_: {})[0] == "第1〜5回です"
    assert [b.get("reasoning_effort") for b in bodies] == ["low", "none"]


def test_openrouter_reasoning_details_are_sent_back():
    details = [
        {"choices": [{"delta": {"reasoning": "a", "reasoning_details": [{"type": "reasoning.text", "index": 0, "text": "a"}]}}]},
        {"choices": [{"delta": {"reasoning": "b", "reasoning_details": [
            {"type": "reasoning.text", "index": 0, "text": "b", "signature": "S"}]}}]},
    ]
    adapter, bodies = _adapter("openrouter", [details + CALL["openai"], ANSWER["openai"]])
    adapter.answer_with_tools("q", TOOLS, _run_tool([]))
    assert bodies[1]["messages"][-2]["reasoning_details"] == [
        {"type": "reasoning.text", "index": 0, "text": "ab", "signature": "S"}
    ]
    assert adapter.last_thinking == "ab"


def test_live_question_starts_from_the_latest_passages_and_cites_them() -> None:
    bodies: list[dict] = []

    def stream(url, headers, body, timeout, on_json):  # type: ignore[no-untyped-def]
        bodies.append(body)
        on_json({"choices": [{"delta": {"content": "締切は明日です。[C1-C2]"}, "finish_reason": "stop"}]})

    adapter = CloudLLMAdapter("openai", "m", "k", stream_transport=stream)
    text, cited = adapter.answer_with_tools(
        "締切は？", TOOLS, lambda *_: pytest.fail("no tool needed"),
        live_passages=[{"ref": "C1", "label": "01:00", "text": "締切は明日"}],
    )
    assert (text, cited) == ("締切は明日です。", ["C1"])
    messages = bodies[0]["messages"]
    assert "録音中" in messages[0]["content"]
    assert "[C1] 01:00: 締切は明日" in messages[-1]["content"]
