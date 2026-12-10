"""Process-isolated local inference worker for Lectra Desktop (SPEC-01 §2.1, §4, §5).

Runs out-of-process over JSON-lines stdio IPC so a worker crash never stops active recording.
Requires no server PC, no account, and works fully offline once models are installed.

IPC isolation: when run as a process, the original stdout file descriptor is reserved for the
JSON-lines protocol and fd 1 / ``sys.stdout`` are redirected to stderr, so stray ``print()``
calls or native-library output (CTranslate2, tqdm, ...) can never corrupt a response line.

Provenance: responses record the adapter/model that actually ran (``meta.adapter``). When the
offline stub or the extractive summarizer is used, the revision/summary says so instead of
claiming the requested model (e.g. never ``qwen2.5`` for an extractive fallback summary).

Protocol (one JSON object per line):
    request : {"id": "...", "method": "health|transcribe|summarize|embed|list_adapters|self_test", "params": {...}}
    response: {"id": "...", "ok": true, "result": {...}, "meta": {...}?}
            | {"id": "...", "ok": false, "error": {"code": "...", "message": "..."}}

ASR adapters are pluggable. Each adapter is described by metadata (model, size, runtime module,
weights location). If the runtime or weights are not installed, the worker reports that
honestly: with ``allow_fallback=false`` it returns ``ASR_RUNTIME_UNAVAILABLE``; with
``allow_fallback=true`` it uses the deterministic offline stub and flags ``fallback: true`` in
``meta.adapter`` so placeholder text is never mistaken for a real transcript.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import wave
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

from lectra_core import (
    ASRAdapter,
    ASRRequest,
    LocalDeterministicASRAdapter,
    LocalExtractiveLLMAdapter,
    LocalHashEmbeddingAdapter,
    PolicyAction,
    PolicyViolationError,
    Segment,
    SessionPolicy,
    SummaryRequest,
    TranscriptRevision,
    Word,
    assert_policy_allowed,
    validate_citations,
)

PROTOCOL_VERSION = "jsonl-v1"
WORKER_VERSION = "0.3.0"
MANIFEST_FILE = "model.json"
SELF_TEST_MAX_MS = 30_000


class AdapterUnavailableError(RuntimeError):
    """The requested ASR runtime/weights are not installed (or the binding is not implemented)."""


class RequestError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class ASRAdapterSpec:
    model_id: str
    family: str
    parameters: str
    runtime_modules: tuple[str, ...]
    weights_dirname: str
    binding_implemented: bool
    supports_word_timestamps: bool
    notes: str


# Metadata only; nothing here downloads anything. Weights live in <models_dir>/<weights_dirname>.
ASR_ADAPTER_SPECS: dict[str, ASRAdapterSpec] = {
    "cohere-transcribe-2.0": ASRAdapterSpec(
        model_id="cohere-transcribe-2.0",
        family="cohere-transcribe",
        parameters="2B",
        runtime_modules=("mlx_audio",),
        weights_dirname="cohere-transcribe-2.0",
        binding_implemented=True,
        supports_word_timestamps=False,
        notes="Default candidate (SPEC-01 §4). MLX weights (mlx-community 8bit/6bit/bf16) run through the optional `mlx-audio` runtime on Apple Silicon.",
    ),
    "cohere-transcribe-2.0-nano": ASRAdapterSpec(
        model_id="cohere-transcribe-2.0-nano",
        family="cohere-transcribe",
        parameters="450M",
        runtime_modules=("mlx_audio",),
        weights_dirname="cohere-transcribe-2.0-nano",
        binding_implemented=True,
        supports_word_timestamps=False,
        notes="Lightweight candidate for low-memory machines. Runs through the optional `mlx-audio` runtime on Apple Silicon.",
    ),
    "faster-whisper-large-v3": ASRAdapterSpec(
        model_id="faster-whisper-large-v3",
        family="whisper",
        parameters="1.55B",
        runtime_modules=("faster_whisper",),
        weights_dirname="faster-whisper-large-v3",
        binding_implemented=True,
        supports_word_timestamps=True,
        notes="faster-whisper large-v3 as installed by the desktop model manager (CTranslate2 directory).",
    ),
    "faster-whisper": ASRAdapterSpec(
        model_id="faster-whisper",
        family="whisper",
        parameters="model-dependent (CTranslate2)",
        runtime_modules=("faster_whisper",),
        weights_dirname="faster-whisper",
        binding_implemented=True,
        supports_word_timestamps=True,
        notes="Plugin ASR via faster-whisper (CTranslate2). Weights must be a local CTranslate2 model directory.",
    ),
}


def _module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def _weights_present(weights_path: Path) -> bool:
    """True when the directory holds real weight files (manifest / partial downloads excluded)."""
    if not weights_path.is_dir():
        return False
    return any(
        p.is_file() and p.name != MANIFEST_FILE and not p.name.endswith((".part", ".tmp"))
        for p in weights_path.iterdir()
    )


def read_manifest(model_dir: Path) -> dict[str, Any] | None:
    try:
        data = json.loads((model_dir / MANIFEST_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def inspect_wav(path: Path) -> dict[str, Any]:
    """Validate a short PCM WAV (stdlib only). Never raises."""
    info: dict[str, Any] = {"valid": False, "path_name": path.name, "error": None}
    try:
        with wave.open(str(path), "rb") as w:
            frames = w.getnframes()
            rate = w.getframerate()
            info.update(
                sample_rate=rate,
                channels=w.getnchannels(),
                sample_width_bytes=w.getsampwidth(),
                frames=frames,
                duration_ms=int(frames * 1000 / rate) if rate else 0,
            )
    except (OSError, EOFError, wave.Error) as exc:
        info["error"] = f"invalid WAV: {exc}"
        return info
    if not info["frames"] or not info["sample_rate"]:
        info["error"] = "WAV has no audio frames"
    elif info["duration_ms"] > SELF_TEST_MAX_MS:
        info["error"] = f"self-test audio must be <= {SELF_TEST_MAX_MS} ms"
    else:
        info["valid"] = True
    return info


def default_models_dir() -> Path:
    env = os.environ.get("LECTRA_MODELS_DIR")
    if env:
        return Path(env)
    return Path.home() / ".lectra" / "models"


class FasterWhisperASRAdapter(ASRAdapter):
    """Real local ASR through faster-whisper. Imported lazily; only used when installed."""

    runtime_name = "faster-whisper"

    def __init__(self, weights_path: Path, device: str = "auto", compute_type: str = "default") -> None:
        self.weights_path = weights_path
        self.device = device
        self.compute_type = compute_type
        self._model: Any = None

    def _load(self) -> Any:
        if self._model is None:
            from faster_whisper import WhisperModel  # type: ignore[import-not-found]

            self._model = WhisperModel(str(self.weights_path), device=self.device, compute_type=self.compute_type)
        return self._model

    def transcribe(self, request: ASRRequest) -> TranscriptRevision:
        model = self._load()
        language = None if request.language == "auto" else request.language
        raw_segments, info = model.transcribe(
            str(request.audio_path), language=language, word_timestamps=True, vad_filter=True
        )
        detected = language or getattr(info, "language", None)
        off = request.chunk_offset_ms
        segments: list[Segment] = []
        for seg in raw_segments:
            words = [
                Word(
                    text=w.word,
                    start_ms=off + int(round(w.start * 1000)),
                    end_ms=off + int(round(w.end * 1000)),
                    confidence=float(w.probability) if getattr(w, "probability", None) is not None else None,
                )
                for w in (getattr(seg, "words", None) or [])
            ]
            segments.append(
                Segment(
                    segment_id=uuid4(),
                    start_ms=off + int(round(seg.start * 1000)),
                    end_ms=off + int(round(seg.end * 1000)),
                    speaker_kind="unknown",
                    language=detected,
                    verbatim=seg.text.strip(),
                    words=words,
                )
            )
        return TranscriptRevision(
            revision_id=uuid4(),
            session_id=request.session_id,
            created_at=datetime.now(timezone.utc),
            origin="clean_asr" if request.mode == "clean" else "asr",
            model_id=request.model_id,
            model_revision=self.weights_path.name,
            runtime=self.runtime_name,
            transcript_mode=request.mode,
            segments=segments,
        )


def _field(obj: Any, name: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


class MlxAudioASRAdapter(ASRAdapter):
    """Cohere Transcribe 2.0 (MLX weights) through ``mlx-audio``. Imported lazily.

    Only selected when ``mlx_audio`` is importable and the desktop model manager installed the
    weights + companion files (config/tokenizer) into ``<models_dir>/<model_dir>/``.
    """

    runtime_name = "mlx-audio"

    def __init__(self, weights_path: Path) -> None:
        self.weights_path = weights_path
        self._model: Any = None

    def _load(self) -> Any:
        if self._model is None:
            from mlx_audio.stt import load  # type: ignore[import-not-found]

            self._model = load(str(self.weights_path))
        return self._model

    def _generate(self, model: Any, audio_path: Path, language: str | None) -> Any:
        if language:
            try:
                return model.generate(str(audio_path), language=language)
            except TypeError:  # model.generate without a language kwarg
                pass
        return model.generate(str(audio_path))

    def transcribe(self, request: ASRRequest) -> TranscriptRevision:
        model = self._load()
        language = None if request.language == "auto" else request.language
        output = self._generate(model, request.audio_path, language)
        detected = language or _field(output, "language")
        if isinstance(detected, (list, tuple)):
            detected = detected[0] if detected else None
        off = request.chunk_offset_ms
        raw_segments = _field(output, "segments") or []
        segments: list[Segment] = []
        for seg in raw_segments:
            text = str(_field(seg, "text", "") or "").strip()
            if not text:
                continue
            start = float(_field(seg, "start", 0.0) or 0.0)
            end = float(_field(seg, "end", start) or start)
            segments.append(
                Segment(
                    segment_id=uuid4(),
                    start_ms=off + int(round(start * 1000)),
                    end_ms=off + int(round(max(end, start) * 1000)),
                    speaker_kind="unknown",
                    language=detected if isinstance(detected, str) else None,
                    verbatim=text,
                    words=[],
                )
            )
        if not segments:
            text = str(_field(output, "text", "") or "").strip()
            if text:
                duration_ms = int(inspect_wav(request.audio_path).get("duration_ms") or 0)
                segments.append(
                    Segment(
                        segment_id=uuid4(),
                        start_ms=off,
                        end_ms=off + duration_ms,
                        speaker_kind="unknown",
                        language=detected if isinstance(detected, str) else None,
                        verbatim=text,
                        words=[],
                    )
                )
        manifest = read_manifest(self.weights_path) or {}
        return TranscriptRevision(
            revision_id=uuid4(),
            session_id=request.session_id,
            created_at=datetime.now(timezone.utc),
            origin="clean_asr" if request.mode == "clean" else "asr",
            model_id=request.model_id,
            model_revision=str(manifest.get("quantization") or self.weights_path.name),
            runtime=self.runtime_name,
            transcript_mode=request.mode,
            segments=segments,
        )


class LocalInferenceWorker:
    def __init__(self, models_dir: Path | None = None) -> None:
        self.models_dir = models_dir or default_models_dir()
        self.asr = LocalDeterministicASRAdapter()
        self.llm = LocalExtractiveLLMAdapter()
        self.embedder = LocalHashEmbeddingAdapter()
        self._asr_cache: dict[str, ASRAdapter] = {}

    # ------------------------------------------------------------------ adapters

    def describe_adapter(self, model_id: str) -> dict[str, Any]:
        spec = ASR_ADAPTER_SPECS.get(model_id)
        if spec is None:
            return {
                "model_id": model_id,
                "known": False,
                "available": False,
                "reason": f"unknown ASR model '{model_id}'",
            }
        runtime_module = next((m for m in spec.runtime_modules if _module_available(m)), None)
        weights_path = self.models_dir / spec.weights_dirname
        weights_present = _weights_present(weights_path)
        manifest = read_manifest(weights_path)
        reasons: list[str] = []
        if runtime_module is None:
            reasons.append(f"runtime not installed (one of: {', '.join(spec.runtime_modules)})")
        if not weights_present:
            reasons.append(f"weights not found in {weights_path}")
        if not spec.binding_implemented:
            reasons.append("adapter binding not implemented yet")
        return {
            **asdict(spec),
            "runtime_modules": list(spec.runtime_modules),
            "known": True,
            "runtime_module": runtime_module,
            "weights_path": str(weights_path),
            "weights_present": weights_present,
            "manifest": {
                "verification": manifest.get("verification"),
                "sha256": manifest.get("sha256"),
                "installed_at": manifest.get("installed_at"),
                "quantization": manifest.get("quantization"),
                "repo_id": manifest.get("repo_id"),
            }
            if manifest
            else None,
            "available": not reasons,
            "reason": "; ".join(reasons) or None,
        }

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

    def list_adapters(self) -> list[dict[str, Any]]:
        return [self.describe_adapter(mid) for mid in ASR_ADAPTER_SPECS]

    def select_asr_adapter(self, model_id: str, allow_fallback: bool) -> tuple[ASRAdapter, dict[str, Any]]:
        info = self.describe_adapter(model_id)
        if info["available"]:
            adapter = self._asr_cache.get(model_id)
            if adapter is None:
                family = ASR_ADAPTER_SPECS[model_id].family
                if family == "whisper":
                    adapter = FasterWhisperASRAdapter(Path(info["weights_path"]))
                elif family == "cohere-transcribe":
                    adapter = MlxAudioASRAdapter(Path(info["weights_path"]))
                else:  # pragma: no cover - guarded by binding_implemented
                    raise AdapterUnavailableError(f"no binding for {model_id}")
                self._asr_cache[model_id] = adapter
            return adapter, {"requested": model_id, "selected": model_id, "fallback": False, "reason": None}
        if not allow_fallback:
            raise AdapterUnavailableError(f"{model_id}: {info['reason']}")
        return self.asr, {
            "requested": model_id,
            "selected": self.asr.runtime_name,
            "fallback": True,
            "reason": info["reason"],
        }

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
            "asr_runtime": self.asr.runtime_name,
            "llm_provider": self.llm.provider_name,
            "embedding_model": self.embedder.model_id,
            "asr_adapters": self.list_adapters(),
            "models_dir": str(self.models_dir),
            "installed_models": self.installed_models(),
            "offline": True,
            "protocol": PROTOCOL_VERSION,
            "worker_version": WORKER_VERSION,
        }

    def _transcribe(self, params: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        self._guard_cloud(params)
        audio_path = Path(params["audio_path"])
        if not audio_path.is_file():
            raise RequestError("AUDIO_NOT_FOUND", f"audio file not found: {audio_path.name}")
        model_id = params.get("model_id", "cohere-transcribe-2.0")
        mode = params.get("mode", "verbatim")
        if mode not in ("verbatim", "clean"):
            raise RequestError("INVALID_PARAMS", f"unsupported mode '{mode}'")
        adapter, selection = self.select_asr_adapter(model_id, bool(params.get("allow_fallback", False)))
        asr_req = ASRRequest(
            session_id=UUID(params["session_id"]),
            audio_path=audio_path,
            model_id=model_id,
            language=params.get("language", "auto"),
            mode=mode,
            chunk_offset_ms=int(params.get("chunk_offset_ms", 0)),
        )
        revision = adapter.transcribe(asr_req)
        if selection["fallback"]:
            # Honest provenance: the stub ran, not the requested model.
            revision = revision.model_copy(
                update={"model_id": selection["selected"], "runtime": getattr(adapter, "runtime_name", None)}
            )
        return revision.model_dump(mode="json"), {"adapter": selection}

    def _self_test(self, params: dict[str, Any]) -> dict[str, Any]:
        """Run a short scratch WAV through adapter selection (and the real runtime if present).

        ``passed`` is true only when the real model transcribed the audio. When the runtime or
        weights are missing the offline stub still exercises the pipeline, flagged
        ``fallback_used``, so a missing model is reported clearly instead of as a crash.
        """
        audio_path = Path(params["audio_path"])
        model_id = str(params.get("model_id", "cohere-transcribe-2.0"))
        reasons: list[str] = []
        audio = inspect_wav(audio_path) if audio_path.is_file() else {"valid": False, "error": "audio file not found"}
        adapter_info = self.describe_adapter(model_id)
        result: dict[str, Any] = {
            "model_id": model_id,
            "audio": audio,
            "adapter": adapter_info,
            "runtime_available": adapter_info.get("runtime_module") is not None if adapter_info.get("known") else False,
            "weights_present": bool(adapter_info.get("weights_present")),
            "fallback_used": False,
            "segment_count": 0,
            "transcript_preview": None,
            "pipeline_ok": False,
            "passed": False,
            "reasons": reasons,
        }
        if not audio["valid"]:
            reasons.append(str(audio.get("error")))
            return result
        if not adapter_info.get("available"):
            reasons.append(str(adapter_info.get("reason")))
        try:
            adapter, selection = self.select_asr_adapter(model_id, allow_fallback=True)
            rev = adapter.transcribe(
                ASRRequest(
                    session_id=uuid4(),
                    audio_path=audio_path,
                    model_id=model_id,
                    language=str(params.get("language", "auto")),
                    mode="verbatim",
                    chunk_offset_ms=0,
                )
            )
        except Exception as exc:  # noqa: BLE001 - report runtime failures, never crash
            reasons.append(f"runtime error: {type(exc).__name__}: {exc}")
            return result
        result["fallback_used"] = bool(selection["fallback"])
        result["segment_count"] = len(rev.segments)
        preview = " ".join(s.verbatim for s in rev.segments).strip()
        result["transcript_preview"] = preview[:200] or None
        result["pipeline_ok"] = True
        result["passed"] = not selection["fallback"]
        return result

    def _summarize(self, params: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        self._guard_cloud(params)
        revision = TranscriptRevision.model_validate(params["revision"])
        requested_model = params.get("model_id")
        requested_provider = params.get("provider")
        # Only the local extractive summarizer is bundled; record it as such (M9). A requested
        # LLM (e.g. an Ollama tag) is reported in meta, never written as the summary's model.
        actual_provider = self.llm.provider_name
        actual_model = getattr(self.llm, "model_id", None) or actual_provider
        sum_req = SummaryRequest(
            session_id=UUID(params["session_id"]),
            revision=revision,
            template_id=params.get("template_id", "lecture_summary"),
            provider=actual_provider,
            model_id=actual_model,
            is_cloud_provider=bool(params.get("is_cloud_provider", False)),
            policy=self._policy(params),
        )
        summary = self.llm.summarize(sum_req)
        # Defense in depth: every citation must map to a real segment of the input revision.
        validate_citations(revision, summary.citations)
        fallback = bool(requested_model and requested_model != actual_model) or bool(
            requested_provider and requested_provider not in ("local", actual_provider)
        )
        meta = {
            "adapter": {
                "requested_provider": requested_provider,
                "requested_model": requested_model,
                "provider": actual_provider,
                "model_id": actual_model,
                "fallback": fallback,
                "reason": "only the local extractive summarizer is available in this worker" if fallback else None,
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
            if method == "list_adapters":
                return {"id": req_id, "ok": True, "result": {"adapters": self.list_adapters()}}
            if method == "transcribe":
                result, meta = self._transcribe(params)
                return {"id": req_id, "ok": True, "result": result, "meta": meta}
            if method == "self_test":
                return {"id": req_id, "ok": True, "result": self._self_test(params)}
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
        except AdapterUnavailableError as exc:
            return {"id": req_id, "ok": False, "error": {"code": "ASR_RUNTIME_UNAVAILABLE", "message": str(exc)}}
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
