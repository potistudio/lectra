"""Process-isolated local inference worker for Lectra Desktop (SPEC-01 §2.1, §4, §5).

Runs out-of-process over JSON-lines stdio IPC so a worker crash never stops active recording.
Requires no server PC, no account, and works fully offline once models are installed.

IPC isolation: when run as a process, the original stdout file descriptor is reserved for the
JSON-lines protocol and fd 1 / ``sys.stdout`` are redirected to stderr, so stray ``print()``
calls or native-library output can never corrupt a response line.

Summaries record the provider and model that actually ran. ``summarize`` params choose the
summarizer: ``provider`` = ``local-extractive`` (default) | ``ollama`` (``model_id``, loopback
``ollama_url``) | ``openai`` / ``anthropic`` / ``gemini`` / ``openrouter`` (``model_id``,
``api_key``; refused unless ``policy.cloud_ai_allowed``). An LLM failure is reported as
``LLM_UNAVAILABLE``; the worker never silently substitutes another summarizer.

Protocol (one JSON object per line):
    request : {"id": "...", "method": "health|summarize|embed", "params": {...}}
    response: {"id": "...", "ok": true, "result": {...}, "meta": {...}?}
            | {"id": "...", "ok": false, "error": {"code": "...", "message": "..."}}
"""

from __future__ import annotations

import json
import os
import sys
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
    OllamaLLMAdapter,
    PolicyViolationError,
    SessionPolicy,
    SummaryRequest,
    TranscriptRevision,
    assert_policy_allowed,
    validate_citations,
)
from lectra_core.llm_providers import DEFAULT_OLLAMA_URL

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
    def __init__(self, models_dir: Path | None = None) -> None:
        self.models_dir = models_dir or default_models_dir()
        self.llm = LocalExtractiveLLMAdapter()
        self.embedder = LocalHashEmbeddingAdapter()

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
                    "file_present": bool(file_name) and (d / str(file_name)).is_file()
                    if m.get("install_method") != "ollama"
                    else None,
                }
            )
        return out

    # ------------------------------------------------------------------ requests

    @staticmethod
    def _policy(params: dict[str, Any]) -> SessionPolicy:
        return SessionPolicy.model_validate(params.get("policy") or {})

    def _guard_cloud(self, params: dict[str, Any]) -> None:
        # This worker only runs local inference; any request flagged as cloud must be permitted.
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
        if provider == "ollama":
            return OllamaLLMAdapter(model_id, base_url=str(params.get("ollama_url") or DEFAULT_OLLAMA_URL))
        if provider in CLOUD_PROVIDERS:
            # Checked before the key is even used: no cloud call without session permission.
            assert_policy_allowed(self._policy(params), PolicyAction.CLOUD_AI)
            return CloudLLMAdapter(provider, model_id, str(params.get("api_key") or ""))
        raise RequestError("INVALID_PARAMS", f"unknown summary provider: {provider}")

    def _summarize(self, params: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        self._guard_cloud(params)
        revision = TranscriptRevision.model_validate(params["revision"])
        try:
            adapter = self._summary_adapter(params)
        except LLMProviderError as exc:
            raise RequestError("LLM_UNAVAILABLE", str(exc)) from None
        sum_req = SummaryRequest(
            session_id=UUID(params["session_id"]),
            revision=revision,
            template_id=params.get("template_id", "lecture_summary"),
            custom_prompt=params.get("custom_prompt"),
            provider=adapter.provider_name,
            model_id=getattr(adapter, "model_id", None) or adapter.provider_name,
            is_cloud_provider=adapter.is_cloud or bool(params.get("is_cloud_provider", False)),
            policy=self._policy(params),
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
                result, meta = self._summarize(params)
                return {"id": req_id, "ok": True, "result": result, "meta": meta}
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
    worker = LocalInferenceWorker()
    for line in stdin:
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
