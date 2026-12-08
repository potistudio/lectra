"""Optional mlx-audio binding for Cohere Transcribe 2.0 (no real mlx_audio needed: faked)."""

from __future__ import annotations

import json
import sys
import types
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest

from lectra_worker import main as worker_main
from lectra_worker.main import LocalInferenceWorker

from test_self_test import write_tone

COHERE_COMPANIONS = (
    "config.json",
    "generation_config.json",
    "model.safetensors.index.json",
    "processor_config.json",
    "special_tokens_map.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "chat_template.jinja",
)


def install_cohere(models_dir: Path, model_id: str, quantization: str = "6bit") -> Path:
    d = models_dir / model_id
    d.mkdir(parents=True)
    (d / "model.safetensors").write_bytes(b"weights")
    for name in COHERE_COMPANIONS:
        (d / name).write_text("{}", encoding="utf-8")
    (d / "model.json").write_text(
        json.dumps(
            {
                "schema_version": 2,
                "model_id": model_id,
                "kind": "asr",
                "install_method": "direct_download",
                "file_name": "model.safetensors",
                "verification": "verified",
                "sha256": "0" * 64,
                "installed_at": "2026-12-08T00:00:00Z",
                "quantization": quantization,
                "repo_id": f"mlx-community/{model_id}-{quantization}",
            }
        ),
        encoding="utf-8",
    )
    return d


class FakeMlxModel:
    def __init__(self, path: str, output: Any) -> None:
        self.path = path
        self.output = output
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def generate(self, audio: str, **kwargs: Any) -> Any:
        self.calls.append((audio, kwargs))
        return self.output


@pytest.fixture
def fake_mlx_audio(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """Inject a fake ``mlx_audio.stt`` exposing ``load`` and mark the runtime importable."""
    state: dict[str, Any] = {"loaded": [], "output": None}

    def load(path: str) -> FakeMlxModel:
        model = FakeMlxModel(path, state["output"])
        state["loaded"].append(model)
        return model

    pkg = types.ModuleType("mlx_audio")
    stt = types.ModuleType("mlx_audio.stt")
    stt.load = load  # type: ignore[attr-defined]
    pkg.stt = stt  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "mlx_audio", pkg)
    monkeypatch.setitem(sys.modules, "mlx_audio.stt", stt)
    real = worker_main._module_available
    monkeypatch.setattr(worker_main, "_module_available", lambda name: name == "mlx_audio" or real(name))
    return state


def transcribe(w: LocalInferenceWorker, audio: Path, model_id: str, **extra: Any) -> dict[str, Any]:
    return w.handle_request(
        {
            "id": "t",
            "method": "transcribe",
            "params": {"session_id": str(uuid4()), "audio_path": str(audio), "model_id": model_id, **extra},
        }
    )


@pytest.mark.parametrize("model_id", ["cohere-transcribe-2.0", "cohere-transcribe-2.0-nano"])
def test_without_mlx_audio_runtime_is_unavailable(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, model_id: str) -> None:
    monkeypatch.setattr(worker_main, "_module_available", lambda name: False)
    install_cohere(tmp_path, model_id)
    w = LocalInferenceWorker(models_dir=tmp_path)
    info = w.describe_adapter(model_id)
    assert info["runtime_modules"] == ["mlx_audio"]
    assert info["weights_present"] is True and info["available"] is False
    assert "runtime not installed (one of: mlx_audio)" in info["reason"]
    assert info["manifest"]["quantization"] == "6bit"
    resp = transcribe(w, write_tone(tmp_path / "a.wav"), model_id)
    assert resp["ok"] is False and resp["error"]["code"] == "ASR_RUNTIME_UNAVAILABLE"


def test_mlx_audio_binding_transcribes_segments(tmp_path: Path, fake_mlx_audio: dict[str, Any]) -> None:
    model_dir = install_cohere(tmp_path, "cohere-transcribe-2.0-nano", quantization="8bit")
    fake_mlx_audio["output"] = types.SimpleNamespace(
        text="こんにちは 今日は講義です",
        language="ja",
        segments=[
            {"text": " こんにちは", "start": 0.0, "end": 0.4},
            {"text": "今日は講義です ", "start": 0.4, "end": 0.95},
            {"text": "   ", "start": 0.95, "end": 1.0},
        ],
    )
    w = LocalInferenceWorker(models_dir=tmp_path)
    resp = transcribe(w, write_tone(tmp_path / "a.wav"), "cohere-transcribe-2.0-nano", language="ja", chunk_offset_ms=60_000)
    assert resp["ok"] is True, resp
    rev = resp["result"]
    assert resp["meta"]["adapter"] == {
        "requested": "cohere-transcribe-2.0-nano",
        "selected": "cohere-transcribe-2.0-nano",
        "fallback": False,
        "reason": None,
    }
    assert rev["runtime"] == "mlx-audio" and rev["model_id"] == "cohere-transcribe-2.0-nano"
    assert rev["model_revision"] == "8bit"
    assert [(s["verbatim"], s["start_ms"], s["end_ms"], s["language"]) for s in rev["segments"]] == [
        ("こんにちは", 60_000, 60_400, "ja"),
        ("今日は講義です", 60_400, 60_950, "ja"),
    ]
    (model,) = fake_mlx_audio["loaded"]
    assert model.path == str(model_dir)
    assert model.calls[0][1] == {"language": "ja"}
    # The loaded model is cached across requests.
    transcribe(w, write_tone(tmp_path / "b.wav"), "cohere-transcribe-2.0-nano")
    assert len(fake_mlx_audio["loaded"]) == 1
    assert model.calls[1][1] == {}


def test_mlx_audio_text_only_output_and_language_kwarg_fallback(tmp_path: Path, fake_mlx_audio: dict[str, Any]) -> None:
    install_cohere(tmp_path, "cohere-transcribe-2.0")

    class NoLanguageKwarg(FakeMlxModel):
        def generate(self, audio: str, **kwargs: Any) -> Any:
            if kwargs:
                raise TypeError("unexpected keyword argument 'language'")
            return super().generate(audio)

    fake_mlx_audio["output"] = {"text": " hello world "}
    monkey_model: list[NoLanguageKwarg] = []

    def load(path: str) -> NoLanguageKwarg:
        m = NoLanguageKwarg(path, fake_mlx_audio["output"])
        monkey_model.append(m)
        return m

    sys.modules["mlx_audio.stt"].load = load  # type: ignore[attr-defined]
    resp = transcribe(LocalInferenceWorker(models_dir=tmp_path), write_tone(tmp_path / "a.wav"), "cohere-transcribe-2.0", language="en")
    assert resp["ok"] is True, resp
    (seg,) = resp["result"]["segments"]
    assert seg["verbatim"] == "hello world" and seg["start_ms"] == 0 and seg["end_ms"] == 1000
    assert seg["language"] == "en"


def test_self_test_passes_with_mlx_audio_runtime(tmp_path: Path, fake_mlx_audio: dict[str, Any]) -> None:
    install_cohere(tmp_path, "cohere-transcribe-2.0-nano")
    fake_mlx_audio["output"] = {"text": "(tone)", "segments": [{"text": "(tone)", "start": 0.0, "end": 1.0}]}
    r = LocalInferenceWorker(models_dir=tmp_path).handle_request(
        {
            "id": "s",
            "method": "self_test",
            "params": {"audio_path": str(write_tone(tmp_path / "t.wav")), "model_id": "cohere-transcribe-2.0-nano"},
        }
    )["result"]
    assert r["passed"] is True and r["fallback_used"] is False and r["runtime_available"] is True
    assert r["transcript_preview"] == "(tone)" and r["reasons"] == []


def test_mlx_audio_runtime_error_is_reported_not_crashing(tmp_path: Path, fake_mlx_audio: dict[str, Any]) -> None:
    install_cohere(tmp_path, "cohere-transcribe-2.0")

    def broken_load(path: str) -> Any:
        raise RuntimeError("Metal device not available")

    sys.modules["mlx_audio.stt"].load = broken_load  # type: ignore[attr-defined]
    w = LocalInferenceWorker(models_dir=tmp_path)
    resp = transcribe(w, write_tone(tmp_path / "a.wav"), "cohere-transcribe-2.0")
    assert resp["ok"] is False and resp["error"]["code"] == "WORKER_ERROR"
    assert "Metal device not available" in resp["error"]["message"]
    r = w.handle_request(
        {"id": "s", "method": "self_test", "params": {"audio_path": str(write_tone(tmp_path / "t.wav")), "model_id": "cohere-transcribe-2.0"}}
    )["result"]
    assert r["passed"] is False and any("Metal device not available" in x for x in r["reasons"])
