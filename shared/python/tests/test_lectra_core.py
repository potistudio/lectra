"""Unit tests covering SPEC-01 §12 & SPEC-02 §4 requirements for lectra-core."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from uuid import uuid4

import pytest

from lectra_core import (
    ASRRequest,
    BUILTIN_PRESETS,
    Citation,
    ExportOptions,
    LocalDeterministicASRAdapter,
    LocalExtractiveLLMAdapter,
    LocalHashEmbeddingAdapter,
    PolicyAction,
    PolicyViolationError,
    Segment,
    SessionMetadata,
    SessionPolicy,
    SummaryRequest,
    TimeSpan,
    TranscriptRevision,
    Word,
    assert_policy_allowed,
    clean_text,
    compute_canonical_hash,
    merge_overlapping_segments,
    offset_segment,
    redact_diagnostic_log,
    render_export,
    split_long_span,
    validate_citations,
)


def _sample_session_and_revision() -> tuple[SessionMetadata, TranscriptRevision]:
    session_id = uuid4()
    device_id = uuid4()
    session = SessionMetadata(
        session_id=session_id,
        device_id=device_id,
        source="zoom",
        title="科学技術社会論 第10回",
        started_at=datetime(2026, 12, 8, 0, 0, 0, tzinfo=timezone.utc),
        ended_at=datetime(2026, 12, 8, 1, 30, 0, tzinfo=timezone.utc),
        duration_ms=5_400_000,
        recording_state="finalized",
        tags=["lecture", "sts"],
    )
    seg1 = Segment(
        segment_id=uuid4(),
        start_ms=1000,
        end_ms=6500,
        speaker_id="Prof. Sato",
        speaker_kind="inferred",
        language="ja",
        verbatim="えーと、今日は今日は技術ガバナンスについて議論します。",
        words=[
            Word(text="えーと", start_ms=1000, end_ms=1500, confidence=0.92),
            Word(text="今日は", start_ms=1600, end_ms=2200, confidence=0.98),
        ],
    )
    seg2 = Segment(
        segment_id=uuid4(),
        start_ms=7000,
        end_ms=14000,
        speaker_id=None,
        speaker_kind="self",
        language="ja",
        verbatim="あのー、レポートの締切は来週金曜日でしょうか？",
        words=[],
    )
    revision = TranscriptRevision(
        revision_id=uuid4(),
        session_id=session_id,
        created_at=datetime(2026, 12, 8, 1, 35, 0, tzinfo=timezone.utc),
        origin="asr",
        model_id="cohere-transcribe-2.0",
        runtime="mlx-audio",
        transcript_mode="verbatim",
        segments=[seg1, seg2],
    )
    return session, revision


def test_schema_default_policy_is_all_false_and_ignores_unknown_fields() -> None:
    session_id = uuid4()
    device_id = uuid4()
    session = SessionMetadata.model_validate(
        {
            "schema_version": "1.0",
            "session_id": str(session_id),
            "device_id": str(device_id),
            "source": "zoom",
            "title": "Test",
            "started_at": "2026-12-08T00:00:00Z",
            "duration_ms": 1000,
            "recording_state": "finalized",
            "future_unknown_field": {"nested": True},
        }
    )
    assert session.policy == SessionPolicy()
    assert not any(session.policy.model_dump().values())
    future_policy = SessionPolicy.model_validate({"server_sync_allowed": True, "future_policy": True})
    assert future_policy.server_sync_allowed and not future_policy.mcp_allowed
    assert "future_policy" not in future_policy.model_dump()


def test_local_adapters_record_the_implementation_used(tmp_path) -> None:
    session, revision = _sample_session_and_revision()
    asr = LocalDeterministicASRAdapter()
    transcript = asr.transcribe(ASRRequest(session_id=session.session_id, audio_path=tmp_path / "audio.wav",
                                           model_id="external-asr"))
    assert transcript.model_id == transcript.runtime == asr.runtime_name
    assert "external-asr" not in transcript.segments[0].verbatim

    llm = LocalExtractiveLLMAdapter()
    summary = llm.summarize(SummaryRequest(session_id=session.session_id, revision=revision,
                                           provider="external-provider", model_id="external-llm"))
    assert summary.provider == summary.model_id == llm.provider_name


def test_time_offset_split_and_overlap_merge() -> None:
    seg = Segment(
        segment_id=uuid4(),
        start_ms=500,
        end_ms=2500,
        verbatim="テスト発話",
        words=[Word(text="テスト", start_ms=500, end_ms=1200, confidence=0.9)],
    )
    shifted = offset_segment(seg, 30_000)
    assert shifted.start_ms == 30_500
    assert shifted.end_ms == 32_500
    assert shifted.words[0].start_ms == 30_500

    windows = split_long_span(
        TimeSpan(0, 65_000), max_chunk_ms=30_000, overlap_ms=2_000, total_duration_ms=65_000
    )
    assert len(windows) == 3
    assert windows[0] == TimeSpan(0, 30_000)
    assert windows[1] == TimeSpan(28_000, 58_000)
    assert windows[2] == TimeSpan(56_000, 65_000)

    a = Segment(segment_id=uuid4(), start_ms=0, end_ms=10_000, verbatim="講義の概要を説明します")
    b = Segment(segment_id=uuid4(), start_ms=9_500, end_ms=18_000, verbatim="説明します。次に課題です")
    merged = merge_overlapping_segments([b, a])
    assert len(merged) == 2
    assert merged[0].start_ms == 0
    assert merged[1].start_ms == 10_000
    assert merged[1].verbatim == "。次に課題です"


def test_deterministic_cleanup_preserves_original_and_detects_fillers() -> None:
    src = "えーと、今日は今日はAIの倫理について話します。"
    res = clean_text(src, remove_fillers=True, remove_repetitions=True)
    assert res.original == src
    assert res.cleaned == "今日はAIの倫理について話します。"
    assert not res.word_timing_preserved
    assert len(res.removed_fillers) == 1
    assert len(res.removed_repetitions) == 1


@pytest.mark.parametrize("fmt", ["txt", "md", "json", "srt", "vtt", "csv", "ass"])
def test_export_all_formats_and_warnings(fmt: str) -> None:
    session, revision = _sample_session_and_revision()
    llm = LocalExtractiveLLMAdapter()
    summary = llm.summarize(SummaryRequest(session_id=session.session_id, revision=revision))

    opts = ExportOptions(
        format=fmt,  # type: ignore[arg-type]
        timestamp_style="none" if fmt in ("srt", "vtt") else "word",
        remove_fillers=True,
        remove_repetitions=True,
    )
    result = render_export(session, revision, [summary], opts)
    assert result.format == fmt
    assert result.content.strip() != ""
    if fmt in ("srt", "vtt"):
        assert any("mandatory timestamps" in w for w in result.warnings)
    if fmt == "json":
        parsed = json.loads(result.content)
        assert parsed["schema_version"] == "1.0"
        assert any("fell back to segment timestamps" in w for w in result.warnings)
    if fmt == "vtt":
        assert result.content.startswith("WEBVTT")


def test_builtin_presets_render_cleanly() -> None:
    session, revision = _sample_session_and_revision()
    for preset_name, opts in BUILTIN_PRESETS.items():
        res = render_export(session, revision, [], opts)
        assert res.content
        assert res.suggested_filename.endswith(f".{opts.format}"), preset_name


def test_citation_validation_rejects_fabricated_segment_id() -> None:
    session, revision = _sample_session_and_revision()
    valid = validate_citations(
        revision,
        [
            Citation(
                revision_id=revision.revision_id,
                segment_id=revision.segments[0].segment_id,
                start_ms=0,
                end_ms=10,
            )
        ],
    )
    assert valid[0].start_ms == revision.segments[0].start_ms

    with pytest.raises(ValueError, match="unknown segment_id"):
        validate_citations(
            revision,
            [Citation(revision_id=revision.revision_id, segment_id=uuid4(), start_ms=0, end_ms=10)],
        )


def test_policy_guard_blocks_unpermitted_external_actions() -> None:
    default_policy = SessionPolicy()
    for action in PolicyAction:
        with pytest.raises(PolicyViolationError):
            assert_policy_allowed(default_policy, action)

    session, revision = _sample_session_and_revision()
    llm = LocalExtractiveLLMAdapter()
    with pytest.raises(PolicyViolationError):
        llm.summarize(
            SummaryRequest(
                session_id=session.session_id,
                revision=revision,
                is_cloud_provider=True,
                policy=default_policy,
            )
        )


def test_diagnostic_log_redacts_secrets_and_content() -> None:
    payload = {
        "api_key": "sk-secret1234567890abcdef",
        "authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
        "verbatim": "機密の講義発言内容",
        "audio_bytes": b"\x00\x01\x02",
        "note": "Authorization header was Bearer lct_1234567890abcdef1234",
        "status": "ok",
    }
    redacted = redact_diagnostic_log(payload)
    serialized = json.dumps(redacted, ensure_ascii=False)
    assert "sk-secret" not in serialized
    assert "eyJhbGci" not in serialized
    assert "lct_1234567890" not in serialized
    assert "機密の講義発言内容" not in serialized
    assert redacted["status"] == "ok"


def test_local_embeddings_and_canonical_hash() -> None:
    embedder = LocalHashEmbeddingAdapter(dimensions=64)
    vecs = embedder.embed(["技術ガバナンスの講義", "技術ガバナンスの議論"])
    assert len(vecs) == 2
    assert len(vecs[0]) == 64
    dot = sum(a * b for a, b in zip(vecs[0], vecs[1]))
    assert dot > 0.3

    h1 = compute_canonical_hash({"b": 2, "a": 1})
    h2 = compute_canonical_hash({"a": 1, "b": 2})
    assert h1 == h2
