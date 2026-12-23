"""Process-isolated local inference worker for Lectra Desktop (SPEC-01 §2.1, §4, §5).

Runs out-of-process over JSON-lines stdio IPC so a worker crash never stops active recording.
Requires no server PC, no account, and works fully offline once models are installed.

IPC isolation: when run as a process, the original stdout file descriptor is reserved for the
JSON-lines protocol and fd 1 / ``sys.stdout`` are redirected to stderr, so stray ``print()``
calls or native-library output can never corrupt a response line.

Summaries record the provider and model that actually ran. ``summarize`` params choose the
summarizer: ``provider`` = ``local-extractive`` (default) | ``llamacpp`` (built-in server:
``model_id``, loopback ``base_url``, ``api_key``) | ``openai`` / ``anthropic`` / ``gemini`` / ``openrouter`` / ``cerebras`` / ``custom`` (``model_id``,
``api_key``; refused unless ``policy.cloud_ai_allowed``). An LLM failure is reported as
``LLM_UNAVAILABLE``; the worker never silently substitutes another summarizer.

Protocol (one JSON object per line):
    request : {"id": "...", "method": "health|summarize|answer|embed|test_cloud", "params": {...}}
    event   : {"id": "...", "event": "progress", "data": {"stage": "...", "text": "...", ...}}
              (zero or more, before the response; live generation progress, never the result)
    response: {"id": "...", "ok": true, "result": {...}, "meta": {...}?}
            | {"id": "...", "ok": false, "error": {"code": "...", "message": "..."}}

``answer`` (RAG chat): params ``question``, ``passages`` (``[{"ref": "C1", "label": "...",
"text": "..."}]``) and the same provider fields as ``summarize``; result ``{"answer": "...",
"cited": ["C1", ...], "provider": "...", "model_id": "...", "usage": {"input_tokens": 1,
"output_tokens": 1} | null}`` (tokens as reported by the provider, summed over all its requests).

With ``tools`` (``[{"name", "description", "parameters"}]``, cloud providers only) the model looks
things up itself instead of being given passages. The desktop runs each tool while the request is
open, one at a time:
    worker  : {"id": "...", "event": "tool_call", "data": {"name": "...", "arguments": {...}}}
    desktop : {"id": "...", "tool_result": {"content": "...", "refs": ["C1", ...]}}
Cloud requests may carry ``rate_limit`` (``{"per_minute": 6 | null, "recent": [epoch seconds]}``): the
worker waits instead of exceeding it (progress stage ``rate_wait`` with ``wait_seconds``). Every cloud
request sent is reported, so the desktop still knows about it after a worker restart:
    worker  : {"id": "...", "event": "request_sent", "data": {"provider": "...", "at": 1.0}}
``TOOLS_UNSUPPORTED`` means the chosen model cannot call tools (ask again with ``passages``).
"""

from __future__ import annotations

import json
import os
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any
from uuid import UUID

from lectra_core import (
    CLOUD_PROVIDERS,
    CloudLLMAdapter,
    LLMAdapter,
    LLMProviderError,
    LocalExtractiveLLMAdapter,
    LocalHashEmbeddingAdapter,
    PolicyAction,
    LlamaCppLLMAdapter,
    PolicyViolationError,
    RateLimiter,
    SessionPolicy,
    SummaryRequest,
    ToolsUnsupportedError,
    TranscriptRevision,
    assert_policy_allowed,
    validate_citations,
)

PROTOCOL_VERSION = "jsonl-v1"
WORKER_VERSION = "0.3.0"
MANIFEST_FILE = "model.json"


class RequestError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def read_manifest(model_dir: Path) -> dict[str, Any] | None:
    try:
        data = json.loads((model_dir / MANIFEST_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def default_models_dir() -> Path:
    env = os.environ.get("LECTRA_MODELS_DIR")
    if env:
        return Path(env)
    return Path.home() / ".lectra" / "models"


class LocalInferenceWorker:
    def __init__(
        self,
        models_dir: Path | None = None,
        emit: Callable[[dict[str, Any]], None] | None = None,
        read_line: Callable[[], str] | None = None,
    ) -> None:
        self.models_dir = models_dir or default_models_dir()
        self.llm = LocalExtractiveLLMAdapter()
        self.embedder = LocalHashEmbeddingAdapter()
        # Writes one protocol line (progress events). None: progress is dropped.
        self.emit = emit
        # Reads the next protocol line ("" at EOF): tool results of the open request.
        self.read_line = read_line

    def _progress_sink(self, req_id: Any) -> Callable[[dict], None] | None:
        """Progress events for ``req_id``, throttled (stage changes always go out)."""
        if self.emit is None:
            return None
        emit = self.emit
        state: dict[str, Any] = {"t": 0.0, "stage": None}

        def sink(data: dict) -> None:
            now = time.monotonic()
            key = (data.get("stage"), data.get("part"))
            if key == state["stage"] and now - state["t"] < 0.06:
                return
            state["t"], state["stage"] = now, key
            try:
                emit({"id": req_id, "event": "progress", "data": data})
            except (OSError, ValueError):
                pass  # progress is best effort; the response still goes out

        return sink

    def _run_tool(self, req_id: Any, name: str, arguments: dict) -> dict:
        """Have the desktop run a tool and wait for its result."""
        if self.emit is None or self.read_line is None:
            raise RequestError("INVALID_PARAMS", "tools need the stdio protocol")
        self.emit({"id": req_id, "event": "tool_call", "data": {"name": name, "arguments": arguments}})
        line = self.read_line()
        try:
            reply = json.loads(line) if line else None
        except ValueError:
            reply = None
        result = reply.get("tool_result") if isinstance(reply, dict) and reply.get("id") == req_id else None
        if not isinstance(result, dict):
            raise RequestError("PROTOCOL_ERROR", "expected a tool_result for the open request")
        return result

    def _limit_rate(self, adapter: LLMAdapter, params: dict[str, Any], req_id: Any) -> None:
        if not isinstance(adapter, CloudLLMAdapter):
            return
        limit = params.get("rate_limit") or {}
        progress = self._progress_sink(req_id)
        meta = {"provider": adapter.provider_name, "model_id": adapter.model_id, "is_cloud": True}

        def on_sent(at: float) -> None:
            if self.emit is not None:
                data = {"provider": adapter.provider_name, "at": at}
                self.emit({"id": req_id, "event": "request_sent", "data": data})

        def on_wait(seconds: int) -> None:
            if progress is not None:
                progress({**meta, "stage": "rate_wait", "wait_seconds": seconds})

        adapter.limiter = RateLimiter(
            limit.get("per_minute"), limit.get("recent") or [], on_sent=on_sent, on_wait=on_wait
        )

    def installed_models(self) -> list[dict[str, Any]]:
        """Models recorded by the desktop model manager (``<models_dir>/<dir>/model.json``)."""
        out: list[dict[str, Any]] = []
        if not self.models_dir.is_dir():
            return out
        for d in sorted(p for p in self.models_dir.iterdir() if p.is_dir()):
            m = read_manifest(d)
            if not m or not isinstance(m.get("model_id"), str):
                continue
            file_name = m.get("file_name")
            out.append(
                {
                    "model_id": m["model_id"],
                    "kind": m.get("kind"),
                    "install_method": m.get("install_method"),
                    "verification": m.get("verification"),
                    "quantization": m.get("quantization"),
                    "dir": d.name,
                    "file_present": bool(file_name) and (d / str(file_name)).is_file(),
                }
            )
        return out

    # ------------------------------------------------------------------ requests

    @staticmethod
    def _policy(params: dict[str, Any]) -> SessionPolicy:
        return SessionPolicy.model_validate(params.get("policy") or {})

    def _guard_cloud(self, params: dict[str, Any]) -> None:
        # A request flagged as cloud must be permitted by the policy the desktop sent with it.
        if bool(params.get("is_cloud_provider", False)):
            assert_policy_allowed(self._policy(params), PolicyAction.CLOUD_AI)

    def _health(self) -> dict[str, Any]:
        return {
            "llm_provider": self.llm.provider_name,
            "embedding_model": self.embedder.model_id,
            "models_dir": str(self.models_dir),
            "installed_models": self.installed_models(),
            "offline": True,
            "protocol": PROTOCOL_VERSION,
            "worker_version": WORKER_VERSION,
        }

    def _summary_adapter(self, params: dict[str, Any]) -> LLMAdapter:
        provider = params.get("provider") or LocalExtractiveLLMAdapter.provider_name
        model_id = str(params.get("model_id") or "")
        if provider in ("local", LocalExtractiveLLMAdapter.provider_name):
            return self.llm
        if provider == LlamaCppLLMAdapter.provider_name:
            try:
                return LlamaCppLLMAdapter(
                    model_id, base_url=str(params.get("base_url") or ""), api_key=str(params.get("api_key") or "")
                )
            except LLMProviderError as exc:
                raise RequestError("INVALID_PARAMS", str(exc)) from None
        if provider in CLOUD_PROVIDERS:
            # Checked before the key is even used: no cloud call unless the policy sent by the desktop allows it.
            assert_policy_allowed(self._policy(params), PolicyAction.CLOUD_AI)
            try:
                return CloudLLMAdapter(
                    provider,
                    model_id,
                    str(params.get("api_key") or ""),
                    base_url=str(params.get("base_url") or ""),
                )
            except LLMProviderError as exc:
                raise RequestError("INVALID_PARAMS", str(exc)) from None
        raise RequestError("INVALID_PARAMS", f"unknown summary provider: {provider}")

    def _summarize(self, params: dict[str, Any], req_id: Any = None) -> tuple[dict[str, Any], dict[str, Any]]:
        self._guard_cloud(params)
        revision = TranscriptRevision.model_validate(params["revision"])
        try:
            adapter = self._summary_adapter(params)
        except LLMProviderError as exc:
            raise RequestError("LLM_UNAVAILABLE", str(exc)) from None
        self._limit_rate(adapter, params, req_id)
        sum_req = SummaryRequest(
            session_id=UUID(params["session_id"]),
            revision=revision,
            template_id=params.get("template_id", "lecture_summary"),
            custom_prompt=params.get("custom_prompt"),
            provider=adapter.provider_name,
            model_id=getattr(adapter, "model_id", None) or adapter.provider_name,
            is_cloud_provider=adapter.is_cloud or bool(params.get("is_cloud_provider", False)),
            policy=self._policy(params),
            on_progress=self._progress_sink(req_id),
        )
        if sum_req.template_id == "custom" and not (sum_req.custom_prompt or "").strip():
            raise RequestError("INVALID_PARAMS", "custom summary requires a prompt")
        if sum_req.custom_prompt and adapter.provider_name == LocalExtractiveLLMAdapter.provider_name:
            raise RequestError("LLM_UNAVAILABLE", "custom summary requires an instruction-following model")
        try:
            summary = adapter.summarize(sum_req)
        except LLMProviderError as exc:
            raise RequestError("LLM_UNAVAILABLE", str(exc)) from None
        # Defense in depth: every citation must map to a real segment of the input revision.
        validate_citations(revision, summary.citations)
        meta = {
            "adapter": {
                "provider": summary.provider,
                "model_id": summary.model_id,
                "is_cloud": adapter.is_cloud,
                "fallback": False,
            }
        }
        return summary.model_dump(mode="json"), meta

    def _answer(self, params: dict[str, Any], req_id: Any = None) -> dict[str, Any]:
        self._guard_cloud(params)
        question = str(params.get("question") or "").strip()
        passages = params.get("passages") or []
        if not question:
            raise RequestError("INVALID_PARAMS", "question is required")
        if not isinstance(passages, list) or not all(
            isinstance(p, dict) and isinstance(p.get("ref"), str) and isinstance(p.get("text"), str) for p in passages
        ):
            raise RequestError("INVALID_PARAMS", "passages must be a list of {ref, text}")
        tools = params.get("tools") or []
        if not isinstance(tools, list) or not all(
            isinstance(t, dict) and isinstance(t.get("name"), str) and isinstance(t.get("parameters"), dict)
            for t in tools
        ):
            raise RequestError("INVALID_PARAMS", "tools must be a list of {name, description, parameters}")
        try:
            adapter = self._summary_adapter(params)
        except LLMProviderError as exc:
            raise RequestError("LLM_UNAVAILABLE", str(exc)) from None
        self._limit_rate(adapter, params, req_id)
        if not hasattr(adapter, "answer"):
            raise RequestError("LLM_UNAVAILABLE", "answering questions requires an instruction-following model")
        try:
            history = params.get("history") or []
            if not isinstance(history, list) or not all(
                isinstance(m, dict) and m.get("role") in ("user", "assistant") and isinstance(m.get("content"), str)
                for m in history
            ):
                raise RequestError("INVALID_PARAMS", "invalid history")
            kwargs = {"history": [{"role": m["role"], "content": m["content"]} for m in history]} if history else {}
            if tools:
                if not isinstance(adapter, CloudLLMAdapter):
                    raise RequestError("INVALID_PARAMS", "tools are only available with cloud providers")
                if params.get("live"):
                    kwargs["live_passages"] = passages
                answer, cited = adapter.answer_with_tools(
                    question, tools, lambda name, args: self._run_tool(req_id, name, args),
                    self._progress_sink(req_id), **kwargs,
                )
            else:
                answer, cited = adapter.answer(question, passages, self._progress_sink(req_id), **kwargs)
        except ToolsUnsupportedError as exc:
            raise RequestError("TOOLS_UNSUPPORTED", str(exc)) from None
        except LLMProviderError as exc:
            raise RequestError("LLM_UNAVAILABLE", str(exc)) from None
        thinking = str(getattr(adapter, "last_thinking", "") or "").strip() or None
        return {
            "answer": answer,
            "cited": cited,
            "provider": adapter.provider_name,
            "model_id": getattr(adapter, "model_id", adapter.provider_name),
            "thinking": thinking,
            "usage": adapter.usage.total(),
        }

    def _embed(self, params: dict[str, Any]) -> dict[str, Any]:
        self._guard_cloud(params)
        texts = params.get("texts") or []
        if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
            raise RequestError("INVALID_PARAMS", "texts must be a list of strings")
        vectors = self.embedder.embed(list(texts))
        return {"model_id": self.embedder.model_id, "dimensions": self.embedder.dimensions, "vectors": vectors}

    def handle_request(self, req: Any) -> dict[str, Any]:
        if not isinstance(req, dict):
            return {"id": None, "ok": False, "error": {"code": "INVALID_REQUEST", "message": "request must be a JSON object"}}
        req_id = req.get("id")
        method = req.get("method")
        params = req.get("params") or {}

        try:
            if not isinstance(params, dict):
                raise RequestError("INVALID_PARAMS", "params must be an object")
            if method == "health":
                return {"id": req_id, "ok": True, "result": self._health()}
            if method == "summarize":
                result, meta = self._summarize(params, req_id)
                return {"id": req_id, "ok": True, "result": result, "meta": meta}
            if method == "test_cloud":
                self._guard_cloud(params)
                adapter = self._summary_adapter(params)
                if not isinstance(adapter, CloudLLMAdapter):
                    raise RequestError("INVALID_PARAMS", "cloud provider required")
                self._limit_rate(adapter, params, req_id)
                adapter.limiter.acquire()
                adapter.test_connection()
                return {"id": req_id, "ok": True, "result": {"ok": True}}
            if method == "answer":
                return {"id": req_id, "ok": True, "result": self._answer(params, req_id)}
            if method == "embed":
                return {"id": req_id, "ok": True, "result": self._embed(params)}
            return {
                "id": req_id,
                "ok": False,
                "error": {"code": "UNKNOWN_METHOD", "message": f"Unknown method: {method}"},
            }
        except PolicyViolationError as exc:
            return {"id": req_id, "ok": False, "error": {"code": "POLICY_DENIED", "message": str(exc)}}
        except RequestError as exc:
            return {"id": req_id, "ok": False, "error": {"code": exc.code, "message": str(exc)}}
        except KeyError as exc:
            return {"id": req_id, "ok": False, "error": {"code": "INVALID_PARAMS", "message": f"missing parameter {exc}"}}
        except Exception as exc:  # noqa: BLE001 - worker must answer, never die on a bad request
            return {"id": req_id, "ok": False, "error": {"code": "WORKER_ERROR", "message": f"{type(exc).__name__}: {exc}"}}


def isolate_ipc_stdout() -> Any:
    """Reserve the real stdout for IPC and point fd 1 / ``sys.stdout`` at stderr.

    Returns a text stream writing to a private duplicate of the original stdout. Anything else
    that writes to stdout afterwards (``print``, C extensions writing to fd 1, progress bars)
    lands on stderr, which the desktop app drains and redacts.
    """
    sys.stdout.flush()
    ipc_fd = os.dup(1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return os.fdopen(ipc_fd, "w", encoding="utf-8", buffering=1, newline="\n")


def serve_stdio(stdin: Any = None, stdout: Any = None) -> None:
    if stdin is None:
        # The protocol is UTF-8 JSON lines. Python decodes piped stdin with the locale encoding
        # (cp932 on Japanese Windows), which corrupts non-ASCII requests.
        sys.stdin.reconfigure(encoding="utf-8")
        stdin = sys.stdin
    if stdout is None:
        try:
            stdout = isolate_ipc_stdout()
        except (OSError, ValueError, AttributeError):  # pragma: no cover - exotic hosts
            stdout = sys.stdout
    def emit(obj: dict[str, Any]) -> None:
        stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        stdout.flush()

    lines = iter(stdin)
    worker = LocalInferenceWorker(emit=emit, read_line=lambda: next(lines, ""))
    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue
        try:
            request = json.loads(stripped)
        except json.JSONDecodeError as exc:
            response: dict[str, Any] = {
                "id": None,
                "ok": False,
                "error": {"code": "INVALID_JSON", "message": f"line is not valid JSON: {exc.msg}"},
            }
        else:
            response = worker.handle_request(request)
        stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
        stdout.flush()


if __name__ == "__main__":
    serve_stdio()
