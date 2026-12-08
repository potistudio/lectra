"""Tests for the isolated local inference worker over JSON-lines stdio (no network, no server)."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import pytest

from lectra_worker import main as worker_main
from lectra_worker.main import ASR_ADAPTER_SPECS, LocalInferenceWorker, serve_stdio


def _revision(session_id: str) -> dict:
    rev_id = str(uuid4())
    texts = [
        "今日は技術ガバナンスの基本概念について説明します。",
        "えー、次に事例として自動運転の規制を取り上げます。",
        "課題は来週までに800字のレポートを提出してください。",
        "最後に質疑応答の時間を設けます。",
    ]
    return {
        "revision_id": rev_id,
        "session_id": session_id,
        "parent_revision_id": None,
        "created_at": "2026-12-08T01:00:00Z",
        "origin": "asr",
        "model_id": "cohere-transcribe-2.0",
        "model_revision": "test",
        "runtime": "test",
        "transcript_mode": "verbatim",
        "segments": [
            {
                "segment_id": str(uuid4()),
                "start_ms": i * 30_000,
                "end_ms": (i + 1) * 30_000,
                "speaker_id": None,
                "speaker_kind": "unknown",
                "language": "ja",
                "verbatim": t,
                "clean": None,
                "edited": None,
                "words": [],
            }
            for i, t in enumerate(texts)
        ],
    }


@pytest.fixture()
def models_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    d = tmp_path / "models"
    d.mkdir()
    monkeypatch.setenv("LECTRA_MODELS_DIR", str(d))
    return d


@pytest.fixture()
def audio_file(tmp_path: Path) -> Path:
    p = tmp_path / "chunk-0001.wav"
    p.write_bytes(b"RIFF" + b"\0" * 60)
    return p


def run_stdio(requests: list, env_models: Path) -> list[dict]:
    """Drive the real worker entry point in a separate process, exactly as the Rust bridge does."""
    lines = "".join((r if isinstance(r, str) else json.dumps(r, ensure_ascii=False)) + "\n" for r in requests)
    env = {**os.environ, "LECTRA_MODELS_DIR": str(env_models), "PYTHONUNBUFFERED": "1"}
    proc = subprocess.run(
        [sys.executable, "-m", "lectra_worker.main"],
        input=lines,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=60,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


# ---------------------------------------------------------------- stdio protocol (subprocess)


def test_stdio_health_transcribe_summarize_embed_roundtrip(models_dir: Path, audio_file: Path) -> None:
    session_id = str(uuid4())
    revision = _revision(session_id)
    responses = run_stdio(
        [
            {"id": "h", "method": "health"},
            {
                "id": "t",
                "method": "transcribe",
                "params": {
                    "session_id": session_id,
                    "audio_path": str(audio_file),
                    "model_id": "cohere-transcribe-2.0",
                    "language": "ja",
                    "chunk_offset_ms": 60_000,
                    "allow_fallback": True,
                },
            },
            {"id": "s", "method": "summarize", "params": {"session_id": session_id, "revision": revision}},
            {"id": "e", "method": "embed", "params": {"texts": ["技術ガバナンス", "技術ガバナンスの基本", "天気"]}},
        ],
        models_dir,
    )
    by_id = {r["id"]: r for r in responses}
    assert [r["id"] for r in responses] == ["h", "t", "s", "e"]
    assert all(r["ok"] for r in responses), responses

    health = by_id["h"]["result"]
    assert health["offline"] is True
    assert health["protocol"] == "jsonl-v1"
    assert {a["model_id"] for a in health["asr_adapters"]} == {
        "cohere-transcribe-2.0",
        "cohere-transcribe-2.0-nano",
        "faster-whisper-large-v3",
        "faster-whisper",
    }
    assert health["installed_models"] == []

    # Transcribe: runtime/weights missing -> explicit fallback metadata, offsets preserved, no fake words.
    t = by_id["t"]
    assert t["meta"]["adapter"]["fallback"] is True
    assert t["meta"]["adapter"]["requested"] == "cohere-transcribe-2.0"
    assert "not" in t["meta"]["adapter"]["reason"]
    seg = t["result"]["segments"][0]
    assert seg["start_ms"] == 60_000
    assert seg["words"] == []
    assert t["result"]["session_id"] == session_id

    # Summarize: every citation is a real segment with matching time range.
    summary = by_id["s"]["result"]
    seg_by_id = {s["segment_id"]: s for s in revision["segments"]}
    assert summary["revision_id"] == revision["revision_id"]
    assert summary["citations"], "summary must cite source segments"
    for c in summary["citations"]:
        src = seg_by_id[c["segment_id"]]
        assert (c["start_ms"], c["end_ms"]) == (src["start_ms"], src["end_ms"])
        assert c["revision_id"] == revision["revision_id"]
        assert f"[seg:{c['segment_id']}]" in summary["markdown"]

    # Embed: deterministic unit vectors, similar texts closer than unrelated ones.
    emb = by_id["e"]["result"]
    vecs = emb["vectors"]
    assert len(vecs) == 3 and all(len(v) == emb["dimensions"] for v in vecs)

    def cos(a: list[float], b: list[float]) -> float:
        return sum(x * y for x, y in zip(a, b))

    assert cos(vecs[0], vecs[1]) > cos(vecs[0], vecs[2])


def test_stdio_policy_denial_for_unpermitted_cloud_requests(models_dir: Path, audio_file: Path) -> None:
    session_id = str(uuid4())
    revision = _revision(session_id)
    responses = run_stdio(
        [
            {"id": "s1", "method": "summarize", "params": {"session_id": session_id, "revision": revision, "is_cloud_provider": True}},
            {
                "id": "s2",
                "method": "summarize",
                "params": {"session_id": session_id, "revision": revision, "is_cloud_provider": True, "policy": {"server_sync_allowed": True}},
            },
            {"id": "e1", "method": "embed", "params": {"texts": ["x"], "is_cloud_provider": True}},
            {
                "id": "t1",
                "method": "transcribe",
                "params": {"session_id": session_id, "audio_path": str(audio_file), "is_cloud_provider": True, "allow_fallback": True},
            },
            {
                "id": "ok",
                "method": "summarize",
                "params": {"session_id": session_id, "revision": revision, "is_cloud_provider": True, "policy": {"cloud_ai_allowed": True}},
            },
        ],
        models_dir,
    )
    by_id = {r["id"]: r for r in responses}
    for rid in ("s1", "s2", "e1", "t1"):
        assert by_id[rid]["ok"] is False
        assert by_id[rid]["error"]["code"] == "POLICY_DENIED"
        assert "cloud_ai" in by_id[rid]["error"]["message"]
    assert by_id["ok"]["ok"] is True


def test_stdio_survives_bad_input(models_dir: Path) -> None:
    responses = run_stdio(
        [
            "this is not json",
            "[1, 2, 3]",
            {"id": "u", "method": "does_not_exist"},
            {"id": "m", "method": "transcribe", "params": {"session_id": str(uuid4())}},
            {"id": "p", "method": "embed", "params": {"texts": "not-a-list"}},
            {"id": "h", "method": "health"},
        ],
        models_dir,
    )
    codes = [r.get("error", {}).get("code") for r in responses]
    assert codes == ["INVALID_JSON", "INVALID_REQUEST", "UNKNOWN_METHOD", "INVALID_PARAMS", "INVALID_PARAMS", None]
    assert responses[-1]["ok"] is True, "worker keeps serving after bad requests"


# ---------------------------------------------------------------- adapter selection (in-process)


def test_adapter_metadata_and_no_silent_fallback(models_dir: Path, audio_file: Path) -> None:
    w = LocalInferenceWorker(models_dir=models_dir)
    meta = {a["model_id"]: a for a in w.list_adapters()}
    assert meta["cohere-transcribe-2.0"]["parameters"] == "2B"
    assert meta["cohere-transcribe-2.0-nano"]["parameters"] == "450M"
    assert meta["faster-whisper"]["supports_word_timestamps"] is True
    assert not any(a["available"] for a in meta.values())

    # allow_fallback defaults to False: placeholder text is never produced silently.
    resp = w.handle_request(
        {"id": 1, "method": "transcribe", "params": {"session_id": str(uuid4()), "audio_path": str(audio_file), "model_id": "cohere-transcribe-2.0-nano"}}
    )
    assert resp["ok"] is False
    assert resp["error"]["code"] == "ASR_RUNTIME_UNAVAILABLE"

    resp = w.handle_request(
        {"id": 2, "method": "transcribe", "params": {"session_id": str(uuid4()), "audio_path": str(audio_file), "model_id": "unknown-asr"}}
    )
    assert resp["error"]["code"] == "ASR_RUNTIME_UNAVAILABLE"
    assert "unknown" in resp["error"]["message"]

    resp = w.handle_request(
        {"id": 3, "method": "transcribe", "params": {"session_id": str(uuid4()), "audio_path": str(audio_file.with_name("missing.wav")), "allow_fallback": True}}
    )
    assert resp["error"]["code"] == "AUDIO_NOT_FOUND"


def test_adapter_selection_when_runtime_and_weights_present(models_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for spec in ASR_ADAPTER_SPECS.values():
        wdir = models_dir / spec.weights_dirname
        wdir.mkdir()
        (wdir / "model.bin").write_bytes(b"weights")
    monkeypatch.setattr(worker_main, "_module_available", lambda name: True)
    w = LocalInferenceWorker(models_dir=models_dir)

    fw = w.describe_adapter("faster-whisper")
    assert fw["available"] is True and fw["weights_present"] is True
    adapter, selection = w.select_asr_adapter("faster-whisper", allow_fallback=False)
    assert isinstance(adapter, worker_main.FasterWhisperASRAdapter)
    assert selection == {"requested": "faster-whisper", "selected": "faster-whisper", "fallback": False, "reason": None}

    # Cohere runs through the optional mlx-audio binding once its runtime + weights exist.
    co = w.describe_adapter("cohere-transcribe-2.0")
    assert co["runtime_module"] == "mlx_audio" and co["weights_present"] is True
    assert co["available"] is True and co["reason"] is None
    adapter, sel = w.select_asr_adapter("cohere-transcribe-2.0", allow_fallback=False)
    assert isinstance(adapter, worker_main.MlxAudioASRAdapter)
    assert sel["fallback"] is False


def test_serve_stdio_in_process_streams() -> None:
    out = io.StringIO()
    serve_stdio(io.StringIO('{"id":"a","method":"health"}\n\n{"id":"b","method":"embed","params":{"texts":[]}}\n'), out)
    lines = [json.loads(line) for line in out.getvalue().splitlines()]
    assert [line["id"] for line in lines] == ["a", "b"]
    assert lines[1]["result"]["vectors"] == []


# ---------------------------------------------------------------- IPC isolation & provenance (M9)


def test_library_prints_never_corrupt_ipc_stdout(models_dir: Path, tmp_path: Path) -> None:
    """A noisy library writing to sys.stdout / fd 1 must end up on stderr, not in the protocol."""
    script = tmp_path / "noisy_worker.py"
    script.write_text(
        "import os, sys\n"
        "from lectra_worker import main as m\n"
        "orig = m.LocalInferenceWorker._health\n"
        "def noisy(self):\n"
        "    print('library banner on stdout')\n"
        "    os.write(1, b'native write to fd 1\\n')\n"
        "    return orig(self)\n"
        "m.LocalInferenceWorker._health = noisy\n"
        "print('import-time noise before serving')\n"
        "m.serve_stdio()\n",
        encoding="utf-8",
    )
    env = {**os.environ, "LECTRA_MODELS_DIR": str(models_dir), "PYTHONUNBUFFERED": "1"}
    proc = subprocess.run(
        [sys.executable, str(script)],
        input='{"id":"h","method":"health"}\n',
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=60,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    out_lines = [line for line in proc.stdout.splitlines() if line.strip()]
    # Only "import-time noise" printed before isolation may precede; every later line is JSON.
    json_lines = [line for line in out_lines if line.startswith("{")]
    assert len(json_lines) == 1 and json.loads(json_lines[0])["id"] == "h"
    assert "library banner on stdout" not in proc.stdout
    assert "native write to fd 1" not in proc.stdout
    assert "library banner on stdout" in proc.stderr
    assert "native write to fd 1" in proc.stderr


def test_fallback_transcript_and_summary_record_the_model_that_actually_ran(models_dir: Path, audio_file: Path) -> None:
    session_id = str(uuid4())
    revision = _revision(session_id)
    responses = run_stdio(
        [
            {
                "id": "t",
                "method": "transcribe",
                "params": {"session_id": session_id, "audio_path": str(audio_file), "model_id": "cohere-transcribe-2.0", "allow_fallback": True},
            },
            {"id": "s", "method": "summarize", "params": {"session_id": session_id, "revision": revision, "model_id": "qwen2.5:7b-instruct-q4"}},
            {"id": "s0", "method": "summarize", "params": {"session_id": session_id, "revision": revision}},
        ],
        models_dir,
    )
    by_id = {r["id"]: r for r in responses}
    t = by_id["t"]
    assert t["meta"]["adapter"]["fallback"] is True
    assert t["result"]["model_id"] == t["meta"]["adapter"]["selected"] != "cohere-transcribe-2.0"

    s = by_id["s"]
    assert s["ok"], s
    assert "qwen" not in s["result"]["model_id"]
    assert s["result"]["provider"] == "local-extractive"
    assert s["meta"]["adapter"]["requested_model"] == "qwen2.5:7b-instruct-q4"
    assert s["meta"]["adapter"]["fallback"] is True
    assert by_id["s0"]["meta"]["adapter"]["fallback"] is False
