"""Short-audio self-test and installed-model reporting under LECTRA_MODELS_DIR (offline)."""

from __future__ import annotations

import json
import math
import struct
import wave
from pathlib import Path

import pytest

from lectra_worker import main as worker_main
from lectra_worker.main import LocalInferenceWorker, inspect_wav


def write_tone(path: Path, seconds: float = 1.0, rate: int = 16_000) -> Path:
    frames = int(seconds * rate)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"".join(struct.pack("<h", int(3000 * math.sin(2 * math.pi * 440 * i / rate))) for i in range(frames)))
    return path


def install(models_dir: Path, model_id: str, *, weights: bool = True, method: str = "direct_download") -> Path:
    d = models_dir / model_id
    d.mkdir(parents=True)
    file_name = None if method == "ollama" else "model.bin"
    if weights and file_name:
        (d / file_name).write_bytes(b"weights")
    (d / "model.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "model_id": model_id,
                "kind": "asr",
                "install_method": method,
                "file_name": file_name,
                "verification": "verified",
                "sha256": "0" * 64,
                "installed_at": "2026-12-08T00:00:00Z",
            }
        ),
        encoding="utf-8",
    )
    return d


def test_inspect_wav_valid_and_invalid(tmp_path: Path) -> None:
    info = inspect_wav(write_tone(tmp_path / "ok.wav"))
    assert info["valid"] is True and info["sample_rate"] == 16_000 and info["duration_ms"] == 1000
    bad = tmp_path / "bad.wav"
    bad.write_bytes(b"RIFF" + b"\0" * 40)
    assert inspect_wav(bad)["valid"] is False
    assert inspect_wav(write_tone(tmp_path / "long.wav", seconds=31, rate=1000))["valid"] is False


def test_manifest_only_dir_does_not_count_as_weights(tmp_path: Path) -> None:
    install(tmp_path, "cohere-transcribe-2.0-nano", weights=False)
    (tmp_path / "cohere-transcribe-2.0-nano" / "model.bin.part").write_bytes(b"partial")
    w = LocalInferenceWorker(models_dir=tmp_path)
    info = w.describe_adapter("cohere-transcribe-2.0-nano")
    assert info["weights_present"] is False
    assert info["manifest"]["verification"] == "verified"
    installed = w.installed_models()
    assert installed == [
        {
            "model_id": "cohere-transcribe-2.0-nano",
            "kind": "asr",
            "install_method": "direct_download",
            "verification": "verified",
            "quantization": None,
            "dir": "cohere-transcribe-2.0-nano",
            "file_present": False,
        }
    ]


def test_health_reports_installed_models(tmp_path: Path) -> None:
    install(tmp_path, "faster-whisper-large-v3")
    install(tmp_path, "bge-m3", method="ollama")
    (tmp_path / "junk").mkdir()
    resp = LocalInferenceWorker(models_dir=tmp_path).handle_request({"id": "h", "method": "health"})
    assert resp["ok"] is True
    ids = {m["model_id"]: m for m in resp["result"]["installed_models"]}
    assert set(ids) == {"faster-whisper-large-v3", "bge-m3"}
    assert ids["faster-whisper-large-v3"]["file_present"] is True
    assert ids["bge-m3"]["file_present"] is None


def test_self_test_without_runtime_reports_clean_failure(tmp_path: Path) -> None:
    models = tmp_path / "models"
    models.mkdir()
    audio = write_tone(tmp_path / "selftest.wav")
    resp = LocalInferenceWorker(models_dir=models).handle_request(
        {"id": "s", "method": "self_test", "params": {"audio_path": str(audio), "model_id": "cohere-transcribe-2.0"}}
    )
    assert resp["ok"] is True
    r = resp["result"]
    assert r["audio"]["valid"] is True
    assert r["passed"] is False
    assert r["fallback_used"] is True and r["pipeline_ok"] is True
    assert r["weights_present"] is False
    assert any("weights not found" in reason for reason in r["reasons"])


def test_self_test_rejects_invalid_audio(tmp_path: Path) -> None:
    bad = tmp_path / "bad.wav"
    bad.write_bytes(b"not a wav")
    w = LocalInferenceWorker(models_dir=tmp_path)
    r = w.handle_request({"id": "s", "method": "self_test", "params": {"audio_path": str(bad)}})["result"]
    assert r["audio"]["valid"] is False and r["passed"] is False and r["pipeline_ok"] is False
    missing = w.handle_request({"id": "m", "method": "self_test", "params": {"audio_path": str(tmp_path / "nope.wav")}})
    assert missing["result"]["audio"]["valid"] is False
    assert w.handle_request({"id": "x", "method": "self_test", "params": {}})["error"]["code"] == "INVALID_PARAMS"


def test_self_test_passes_with_real_runtime(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    install(tmp_path, "faster-whisper-large-v3")
    monkeypatch.setattr(worker_main, "_module_available", lambda name: True)

    class FakeWhisper(worker_main.FasterWhisperASRAdapter):
        def transcribe(self, request):  # type: ignore[override]
            return worker_main.LocalDeterministicASRAdapter().transcribe(request)

    monkeypatch.setattr(worker_main, "FasterWhisperASRAdapter", FakeWhisper)
    audio = write_tone(tmp_path / "t.wav")
    r = LocalInferenceWorker(models_dir=tmp_path).handle_request(
        {"id": "s", "method": "self_test", "params": {"audio_path": str(audio), "model_id": "faster-whisper-large-v3"}}
    )["result"]
    assert r["passed"] is True and r["fallback_used"] is False and r["weights_present"] is True
    assert r["reasons"] == []


def test_self_test_runtime_crash_is_reported(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    install(tmp_path, "faster-whisper-large-v3")
    monkeypatch.setattr(worker_main, "_module_available", lambda name: True)

    class Broken(worker_main.FasterWhisperASRAdapter):
        def transcribe(self, request):  # type: ignore[override]
            raise RuntimeError("weights corrupted")

    monkeypatch.setattr(worker_main, "FasterWhisperASRAdapter", Broken)
    r = LocalInferenceWorker(models_dir=tmp_path).handle_request(
        {"id": "s", "method": "self_test", "params": {"audio_path": str(write_tone(tmp_path / "t.wav")), "model_id": "faster-whisper-large-v3"}}
    )["result"]
    assert r["passed"] is False and any("weights corrupted" in x for x in r["reasons"])
