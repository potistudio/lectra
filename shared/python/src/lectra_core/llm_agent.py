"""Tool-calling turns for the lecture chat (cloud APIs).

The model decides which lectures to look at: every turn it either asks for read-only lecture tools
or writes the final answer. The tools themselves run in the desktop (which applies the session
policy); this module only speaks each provider's wire format.

A provider's own assistant message is sent back unchanged in the next turn, because Gemini (thought
signatures), Anthropic (signed thinking blocks) and OpenRouter (reasoning details) reject a tool
result whose preceding turn was altered.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote

# (tool name, arguments) -> {"content": "...", "refs": ["C1", ...]}
ToolRunner = Callable[[str, dict], dict]
# (thinking so far, text so far) of the current turn
DeltaSink = Callable[[str, str], None]

MAX_TOOL_ROUNDS = 8
MAX_CALLS_PER_ROUND = 6

OPENAI_COMPATIBLE = ("openai", "openrouter", "cerebras", "custom")


@dataclass
class ToolCall:
    call_id: str
    name: str
    # None: the model sent arguments that are not a JSON object.
    arguments: dict | None


@dataclass
class Turn:
    text: str
    thinking: str
    calls: list[ToolCall] = field(default_factory=list)
    # Provider-native assistant message, sent back as is.
    message: dict = field(default_factory=dict)


def _parse_arguments(raw: str) -> dict | None:
    if not raw.strip():
        return {}
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _error_text(obj: dict) -> str | None:
    err = obj.get("error")
    if not err:
        return None
    return str(err.get("message") if isinstance(err, dict) else err)


class OpenAITurnReader:
    def __init__(self, provider: str, on_delta: DeltaSink) -> None:
        self.provider = provider
        self.on_delta = on_delta
        self.error: str | None = None
        self.text = ""
        self.thinking = ""
        self._reasoning_content = ""
        self._reasoning_details: list[dict] = []
        self._calls: list[dict] = []
        self._by_index: dict[Any, dict] = {}

    def feed(self, obj: dict) -> None:
        self.error = self.error or _error_text(obj)
        choice = (obj.get("choices") or [{}])[0]
        delta = choice.get("delta") or {}
        reasoning = str(delta.get("reasoning_content") or "")
        self._reasoning_content += reasoning
        self.thinking += reasoning or str(delta.get("reasoning") or "")
        self.text += str(delta.get("content") or "")
        for detail in delta.get("reasoning_details") or []:
            self._add_detail(detail)
        for call in delta.get("tool_calls") or []:
            self._add_call(call)
        self.on_delta(self.thinking, self.text)

    def _add_detail(self, detail: dict) -> None:
        """Chunks of one reasoning block share type and index: join their text again."""
        last = self._reasoning_details[-1] if self._reasoning_details else None
        same = last is not None and all(last.get(k) == detail.get(k) for k in ("type", "index"))
        if not same or detail.get("type") == "reasoning.encrypted":
            self._reasoning_details.append(dict(detail))
            return
        for key, value in detail.items():
            if key in ("text", "summary") and value:
                last[key] = (last.get(key) or "") + value
            elif value is not None:
                last[key] = value

    def _add_call(self, chunk: dict) -> None:
        # Some compatible servers send whole calls without an index.
        index = chunk.get("index")
        call = self._by_index.get(index) if index is not None else None
        if call is None:
            call = {"id": "", "type": "function", "function": {"name": "", "arguments": ""}}
            self._calls.append(call)
            if index is not None:
                self._by_index[index] = call
        fn = chunk.get("function") or {}
        call["id"] = call["id"] or str(chunk.get("id") or "")
        call["function"]["name"] = call["function"]["name"] or str(fn.get("name") or "")
        call["function"]["arguments"] += str(fn.get("arguments") or "")
        for key, value in chunk.items():
            if key not in ("index", "id", "type", "function"):
                call[key] = value  # e.g. Gemini's thought signature behind a compatible API

    def finish(self) -> Turn:
        calls = []
        for i, call in enumerate(self._calls):
            call["id"] = call["id"] or f"call_{i}"
            parsed = _parse_arguments(call["function"]["arguments"])
            calls.append(ToolCall(call["id"], call["function"]["name"], parsed))
            if parsed is None or not call["function"]["arguments"].strip():
                call["function"]["arguments"] = "{}"  # providers reject invalid JSON in the history
        message: dict = {"role": "assistant", "content": self.text or None}
        if self._calls:
            message["tool_calls"] = self._calls
        if self.provider == "openrouter" and self._reasoning_details:
            message["reasoning_details"] = self._reasoning_details
        if self.provider == "custom" and self._reasoning_content:
            message["reasoning_content"] = self._reasoning_content
        return Turn(self.text, self.thinking, calls, message)


class AnthropicTurnReader:
    def __init__(self, on_delta: DeltaSink) -> None:
        self.on_delta = on_delta
        self.error: str | None = None
        self.text = ""
        self.thinking = ""
        self._blocks: dict[int, dict] = {}
        self._json: dict[int, str] = {}

    def feed(self, obj: dict) -> None:
        self.error = self.error or _error_text(obj)
        kind = obj.get("type")
        index = int(obj.get("index") or 0)
        if kind == "content_block_start":
            self._blocks[index] = dict(obj.get("content_block") or {})
        elif kind == "content_block_delta":
            delta = obj.get("delta") or {}
            block = self._blocks.setdefault(index, {"type": "text", "text": ""})
            dtype = delta.get("type")
            if dtype == "text_delta":
                block["text"] = block.get("text", "") + str(delta.get("text") or "")
                self.text += str(delta.get("text") or "")
            elif dtype == "thinking_delta":
                block["thinking"] = block.get("thinking", "") + str(delta.get("thinking") or "")
                self.thinking += str(delta.get("thinking") or "")
            elif dtype == "signature_delta":
                block["signature"] = block.get("signature", "") + str(delta.get("signature") or "")
            elif dtype == "input_json_delta":
                self._json[index] = self._json.get(index, "") + str(delta.get("partial_json") or "")
            self.on_delta(self.thinking, self.text)

    def finish(self) -> Turn:
        calls = []
        content = []
        for index in sorted(self._blocks):
            block = self._blocks[index]
            if block.get("type") == "tool_use":
                raw = self._json.get(index, "")
                args = _parse_arguments(raw) if raw else dict(block.get("input") or {})
                block["input"] = args or {}
                calls.append(ToolCall(str(block.get("id") or ""), str(block.get("name") or ""), args))
            elif block.get("type") == "text" and not block.get("text"):
                continue  # empty text blocks are rejected
            content.append(block)
        return Turn(self.text, self.thinking, calls, {"role": "assistant", "content": content})


class GeminiTurnReader:
    def __init__(self, on_delta: DeltaSink) -> None:
        self.on_delta = on_delta
        self.error: str | None = None
        self.text = ""
        self.thinking = ""
        self._parts: list[dict] = []

    def feed(self, obj: dict) -> None:
        self.error = self.error or _error_text(obj)
        candidate = (obj.get("candidates") or [{}])[0] or {}
        for part in (candidate.get("content") or {}).get("parts") or []:
            if not isinstance(part, dict):
                continue
            self._parts.append(part)
            text = str(part.get("text") or "")
            if part.get("thought"):
                self.thinking += text
            else:
                self.text += text
        self.on_delta(self.thinking, self.text)

    def finish(self) -> Turn:
        calls = []
        for i, part in enumerate(self._parts):
            fn = part.get("functionCall")
            if fn:
                args = fn.get("args") or {}
                calls.append(ToolCall(str(fn.get("id") or f"call_{i}"), str(fn.get("name") or ""),
                                      args if isinstance(args, dict) else None))
        return Turn(self.text, self.thinking, calls, {"role": "model", "parts": self._parts})


class Conversation:
    """Messages of one question in the provider's format."""

    def __init__(self, provider: str, model_id: str, system: str, history: list[dict], question: str) -> None:
        self.provider = provider
        self.model_id = model_id
        self.system = system
        turns = [*history, {"role": "user", "content": question}]
        if provider == "gemini":
            self.messages: list[dict] = [
                {"role": "model" if m["role"] == "assistant" else "user", "parts": [{"text": m["content"]}]}
                for m in turns
            ]
        elif provider == "anthropic":
            self.messages = [dict(m) for m in turns]
        else:
            self.messages = [{"role": "system", "content": system}, *(dict(m) for m in turns)]

    def url(self, openai_url: str) -> str:
        if self.provider == "gemini":
            model = quote(self.model_id, safe="")
            return f"https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse"
        if self.provider == "anthropic":
            return "https://api.anthropic.com/v1/messages"
        return openai_url

    def headers(self, key: str) -> dict[str, str]:
        if self.provider == "gemini":
            return {"x-goog-api-key": key}
        if self.provider == "anthropic":
            return {"x-api-key": key, "anthropic-version": "2023-06-01"}
        return {"Authorization": f"Bearer {key}"}

    def body(self, tools: list[dict], allow_tools: bool) -> dict:
        """Request for the next turn. Tools stay declared even when no longer allowed: the earlier
        calls in the messages refer to them."""
        if self.provider == "gemini":
            return {
                "systemInstruction": {"parts": [{"text": self.system}]},
                "contents": self.messages,
                "tools": [{"functionDeclarations": tools}],
                "toolConfig": {"functionCallingConfig": {"mode": "AUTO" if allow_tools else "NONE"}},
            }
        if self.provider == "anthropic":
            return {
                "model": self.model_id,
                "max_tokens": 8192,
                "system": self.system,
                "messages": self.messages,
                "tools": [
                    {"name": t["name"], "description": t["description"], "input_schema": t["parameters"]}
                    for t in tools
                ],
                "tool_choice": {"type": "auto" if allow_tools else "none"},
                "stream": True,
            }
        return {
            "model": self.model_id,
            "messages": self.messages,
            "tools": [{"type": "function", "function": t} for t in tools],
            "tool_choice": "auto" if allow_tools else "none",
            "stream": True,
        }

    def reader(self, on_delta: DeltaSink) -> OpenAITurnReader | AnthropicTurnReader | GeminiTurnReader:
        if self.provider == "gemini":
            return GeminiTurnReader(on_delta)
        if self.provider == "anthropic":
            return AnthropicTurnReader(on_delta)
        return OpenAITurnReader(self.provider, on_delta)

    def add_results(self, turn: Turn, results: list[tuple[ToolCall, str]]) -> None:
        self.messages.append(turn.message)
        if self.provider == "gemini":
            parts = []
            for call, content in results:
                response: dict = {"name": call.name, "response": {"result": content}}
                if not call.call_id.startswith("call_"):
                    response["id"] = call.call_id
                parts.append({"functionResponse": response})
            self.messages.append({"role": "user", "parts": parts})
        elif self.provider == "anthropic":
            self.messages.append(
                {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": call.call_id, "content": content}
                        for call, content in results
                    ],
                }
            )
        else:
            self.messages.extend(
                {"role": "tool", "tool_call_id": call.call_id, "content": content} for call, content in results
            )


def reasoning_options(provider: str, model_id: str, is_openai_reasoning: bool) -> list[dict]:
    """Request options to try in order; later ones are used when a model rejects the earlier."""
    model = model_id.lower()
    if provider == "gemini":
        options = [{"generationConfig": {"thinkingConfig": {"includeThoughts": True}}}, {}]
        if model.startswith(("gemini-3", "gemini-4")):
            low = {"thinkingLevel": "low", "includeThoughts": True}
            options.insert(0, {"generationConfig": {"thinkingConfig": low}})
        return options
    if provider == "openai" and is_openai_reasoning:
        # Some models only accept tools on this API with reasoning turned off.
        return [{"reasoning_effort": "low"}, {"reasoning_effort": "none"}, {}]
    if provider == "cerebras":
        return [{"reasoning_format": "parsed"}, {}]
    return [{}]
