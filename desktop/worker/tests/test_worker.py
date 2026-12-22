"""Tests for the isolated local inference worker over JSON-lines stdio (no network, no server)."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest

from lectra_worker import main as worker_module
from lectra_worker.main import serve_stdio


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


def test_stdio_health_summarize_embed_roundtrip(models_dir: Path) -> None:
    session_id = str(uuid4())
    revision = _revision(session_id)
    responses = run_stdio(
        [
            {"id": "h", "method": "health"},
            {"id": "s", "method": "summarize", "params": {"session_id": session_id, "revision": revision}},
            {"id": "e", "method": "embed", "params": {"texts": ["技術ガバナンス", "技術ガバナンスの基本", "天気"]}},
        ],
        models_dir,
    )
    by_id = {r["id"]: r for r in responses}
    assert [r["id"] for r in responses] == ["h", "s", "e"]
    assert all(r["ok"] for r in responses), responses

    health = by_id["h"]["result"]
    assert health["offline"] is True
    assert health["protocol"] == "jsonl-v1"
    assert health["installed_models"] == []

    # Summarize: every citation is a real segment with matching time range.
    summary = by_id["s"]["result"]
    seg_by_id = {s["segment_id"]: s for s in revision["segments"]}
    assert summary["revision_id"] == revision["revision_id"]
    assert summary["citations"], "summary must cite source segments"
    for c in summary["citations"]:
        src = seg_by_id[c["segment_id"]]
        assert (c["start_ms"], c["end_ms"]) == (src["start_ms"], src["end_ms"])
        assert c["revision_id"] == revision["revision_id"]
        # Readable notes: one compact time reference per line, no raw segment ids.
        assert f"[{c['start_ms'] // 60000:02d}:{c['start_ms'] // 1000 % 60:02d}]" in summary["markdown"]
    assert "[seg:" not in summary["markdown"]

    # Embed: deterministic unit vectors, similar texts closer than unrelated ones.
    emb = by_id["e"]["result"]
    vecs = emb["vectors"]
    assert len(vecs) == 3 and all(len(v) == emb["dimensions"] for v in vecs)

    def cos(a: list[float], b: list[float]) -> float:
        return sum(x * y for x, y in zip(a, b))

    assert cos(vecs[0], vecs[1]) > cos(vecs[0], vecs[2])


def test_stdio_policy_denial_for_unpermitted_cloud_requests(models_dir: Path) -> None:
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
                "id": "ok",
                "method": "summarize",
                "params": {"session_id": session_id, "revision": revision, "is_cloud_provider": True, "policy": {"cloud_ai_allowed": True}},
            },
        ],
        models_dir,
    )
    by_id = {r["id"]: r for r in responses}
    for rid in ("s1", "s2", "e1"):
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
            {"id": "m", "method": "summarize", "params": {"session_id": str(uuid4())}},
            {"id": "p", "method": "embed", "params": {"texts": "not-a-list"}},
            {"id": "h", "method": "health"},
        ],
        models_dir,
    )
    codes = [r.get("error", {}).get("code") for r in responses]
    assert codes == ["INVALID_JSON", "INVALID_REQUEST", "UNKNOWN_METHOD", "INVALID_PARAMS", "INVALID_PARAMS", None]
    assert responses[-1]["ok"] is True, "worker keeps serving after bad requests"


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


def test_summary_records_the_model_that_actually_ran(models_dir: Path) -> None:
    session_id = str(uuid4())
    revision = _revision(session_id)
    base = {"session_id": session_id, "revision": revision}
    responses = run_stdio(
        [
            {"id": "s0", "method": "summarize", "params": base},
            # Nothing listens on port 9 on loopback: the LLM failure must surface, not be replaced.
            {"id": "o", "method": "summarize", "params": {**base, "provider": "llamacpp", "model_id": "qwen3.5-9b-gguf", "base_url": "http://127.0.0.1:9", "api_key": "k"}},
            {"id": "x", "method": "summarize", "params": {**base, "provider": "llamacpp", "model_id": "m", "base_url": "http://example.com"}},
            {"id": "gone", "method": "summarize", "params": {**base, "provider": "ollama", "model_id": "m"}},
            {"id": "c", "method": "summarize", "params": {**base, "provider": "openai", "model_id": "m", "api_key": "sk-secret-value"}},
            {"id": "u", "method": "summarize", "params": {**base, "provider": "evilcorp"}},
        ],
        models_dir,
    )
    by_id = {r["id"]: r for r in responses}
    s0 = by_id["s0"]
    assert s0["ok"], s0
    assert s0["result"]["provider"] == "local-extractive"
    assert s0["meta"]["adapter"]["fallback"] is False
    assert by_id["o"]["error"]["code"] == "LLM_UNAVAILABLE"
    assert by_id["x"]["error"]["code"] == "INVALID_PARAMS"
    assert by_id["gone"]["error"]["code"] == "INVALID_PARAMS"
    assert by_id["c"]["error"]["code"] == "POLICY_DENIED"
    assert "sk-secret-value" not in json.dumps(by_id["c"])
    assert by_id["u"]["error"]["code"] == "INVALID_PARAMS"


def _patch_local_adapter(monkeypatch: pytest.MonkeyPatch, **adapter_kw: Any) -> None:
    """Swap the built-in llama.cpp adapter for one with a fake transport (no network)."""
    original = worker_module.LlamaCppLLMAdapter

    class FakeLocalAdapter(original):  # type: ignore[misc, valid-type]
        def __init__(self, model_id: str, base_url: str, api_key: str = "") -> None:
            super().__init__(model_id, base_url=base_url, api_key=api_key, **adapter_kw)

    monkeypatch.setattr(worker_module, "LlamaCppLLMAdapter", FakeLocalAdapter)


def test_custom_summary_passes_prompt_to_the_configured_model(models_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    requests = []

    def transport(url, headers, body, timeout):
        requests.append(body)
        return {"choices": [{"message": {"content": "- 規制の事例 [S2]"}}]}

    _patch_local_adapter(monkeypatch, transport=transport)
    session_id = str(uuid4())
    prompt = "規制に関する発話だけを箇条書きにしてください。"
    params = {
        "session_id": session_id,
        "revision": _revision(session_id),
        "provider": "llamacpp",
        "model_id": "qwen3.5-9b-gguf",
        "base_url": "http://127.0.0.1:5001",
        "template_id": "custom",
        "custom_prompt": prompt,
    }
    worker = worker_module.LocalInferenceWorker(models_dir)
    response = worker.handle_request({"id": "custom", "method": "summarize", "params": params})
    assert response["ok"], response
    assert response["result"]["template_id"] == "custom"
    assert requests[0]["messages"][1]["content"].startswith(prompt)

    response = worker.handle_request({"id": "extractive", "method": "summarize", "params": {**params, "provider": "local"}})
    assert response["error"]["code"] == "LLM_UNAVAILABLE"


def test_summarize_streams_progress_events_before_the_response(models_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def stream(url, headers, body, timeout, on_json):
        on_json({"choices": [{"delta": {"reasoning_content": "構成を考える"}}]})
        on_json({"choices": [{"delta": {"content": "## 概要\n- 規制の事例 [S2]"}, "finish_reason": "stop"}]})

    _patch_local_adapter(monkeypatch, transport=lambda *a: {}, stream_transport=stream)
    session_id = str(uuid4())
    req = {
        "id": "p1",
        "method": "summarize",
        "params": {"session_id": session_id, "revision": _revision(session_id), "provider": "llamacpp", "model_id": "m", "base_url": "http://127.0.0.1:5001", "template_id": "講義要約"},
    }
    out = io.StringIO()
    serve_stdio(stdin=io.StringIO(json.dumps(req, ensure_ascii=False) + "\n"), stdout=out)
    lines = [json.loads(line) for line in out.getvalue().splitlines()]
    events = [line for line in lines if line.get("event") == "progress"]
    assert events and all(e["id"] == "p1" for e in events)
    assert events[0]["data"]["stage"] == "generate"
    assert lines[-1]["ok"] is True and "event" not in lines[-1]
    assert "[01:00]" not in lines[-1]["result"]["markdown"] and "[00:30]" in lines[-1]["result"]["markdown"]


def test_answer_method_returns_cited_refs_and_requires_an_llm(models_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_local_adapter(
        monkeypatch, transport=lambda *a: {"choices": [{"message": {"content": "- 800字のレポート [C1]"}}]}
    )
    worker = worker_module.LocalInferenceWorker(models_dir)
    params = {
        "question": "課題は？",
        "passages": [{"ref": "C1", "label": "第1回 · 01:00", "text": "課題は800字のレポート"}],
        "provider": "llamacpp",
        "model_id": "m",
        "base_url": "http://127.0.0.1:5001",
    }
    ok = worker.handle_request({"id": "a", "method": "answer", "params": params})
    assert ok["ok"], ok
    assert ok["result"]["cited"] == ["C1"] and "[C1]" not in ok["result"]["answer"]
    bad = worker.handle_request({"id": "b", "method": "answer", "params": {**params, "provider": "local"}})
    assert bad["error"]["code"] == "LLM_UNAVAILABLE"
    cloud = worker.handle_request({"id": "c", "method": "answer", "params": {**params, "provider": "openai", "api_key": "k"}})
    assert cloud["error"]["code"] == "POLICY_DENIED"


def test_answer_history_and_cloud_test_policy(models_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bodies = []

    def transport(url, headers, body, timeout):
        bodies.append(body)
        return {"choices": [{"message": {"content": "answer [C1]"}}]}

    _patch_local_adapter(monkeypatch, transport=transport)
    worker = worker_module.LocalInferenceWorker(models_dir)
    history = [{"role": "user", "content": "first"}, {"role": "assistant", "content": "second"}]
    params = {"question": "more", "passages": [{"ref": "C1", "text": "lecture"}], "history": history,
              "provider": "llamacpp", "model_id": "m", "base_url": "http://127.0.0.1:5001"}
    assert worker.handle_request({"id": "h", "method": "answer", "params": params})["ok"]
    assert bodies[0]["messages"][1:-1] == history
    params["history"] = [{"role": "system", "content": "invalid"}]
    assert worker.handle_request({"id": "i", "method": "answer", "params": params})["error"]["code"] == "INVALID_PARAMS"
    denied = worker.handle_request({"id": "p", "method": "test_cloud", "params": {"provider": "openai"}})
    assert denied["error"]["code"] == "POLICY_DENIED"


def test_answer_tools_round_trip_over_stdio(monkeypatch: pytest.MonkeyPatch) -> None:
    """The desktop runs the tool while the request is open; the next request still works."""
    turns = []

    def stream(url, headers, body, timeout, on_json):
        turns.append(body)
        if len(turns) == 1:
            call = {"index": 0, "id": "a", "function": {"name": "search_lectures", "arguments": '{"query": "試験"}'}}
            on_json({"choices": [{"delta": {"tool_calls": [call]}}]})
        else:
            on_json({"choices": [{"delta": {"content": "第5回まで [C1]"}}]})
        on_json({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 10}})

    class Cloud(worker_module.CloudLLMAdapter):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, stream_transport=stream, **kwargs)

    monkeypatch.setattr(worker_module, "CloudLLMAdapter", Cloud)
    tools = [{"name": "search_lectures", "description": "d", "parameters": {"type": "object", "properties": {}}}]
    params = {"question": "試験範囲は？", "tools": tools, "provider": "openai", "model_id": "m", "api_key": "k",
              "is_cloud_provider": True, "policy": {"cloud_ai_allowed": True}}
    lines = [
        {"id": "r1", "method": "answer", "params": params},
        {"id": "r1", "tool_result": {"content": "[C1] 範囲は第5回まで", "refs": ["C1"]}},
        {"id": "r2", "method": "answer", "params": {**params, "policy": {}}},
        {"id": "r3", "method": "health"},
    ]
    out = io.StringIO()
    serve_stdio(stdin=io.StringIO("".join(json.dumps(line) + "\n" for line in lines)), stdout=out)
    sent = [json.loads(line) for line in out.getvalue().splitlines()]
    call = next(m for m in sent if m.get("event") == "tool_call")
    assert call == {"id": "r1", "event": "tool_call",
                    "data": {"name": "search_lectures", "arguments": {"query": "試験"}}}
    responses = {m["id"]: m for m in sent if "ok" in m}
    assert responses["r1"]["result"]["answer"] == "第5回まで" and responses["r1"]["result"]["cited"] == ["C1"]
    assert responses["r1"]["result"]["usage"] == {"input_tokens": 200, "output_tokens": 20}
    assert responses["r2"]["error"]["code"] == "POLICY_DENIED"
    assert responses["r3"]["ok"] and len(turns) == 2
