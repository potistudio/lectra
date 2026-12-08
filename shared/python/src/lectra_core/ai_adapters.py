"""Provider-independent ASR, LLM, and Embedding adapter contracts (SPEC-01 §4-5 / SPEC-02 §3.2)."""

from __future__ import annotations

import hashlib
import math
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID, uuid4

from .schema import (
    Citation,
    Segment,
    SessionPolicy,
    Summary,
    TranscriptMode,
    TranscriptRevision,
)
from .policy import PolicyAction, assert_policy_allowed


@dataclass(frozen=True)
class ASRRequest:
    session_id: UUID
    audio_path: Path
    model_id: str = "cohere-transcribe-2.0"
    language: str = "auto"
    mode: TranscriptMode = "verbatim"
    chunk_offset_ms: int = 0


@dataclass(frozen=True)
class SummaryRequest:
    session_id: UUID
    revision: TranscriptRevision
    template_id: str = "lecture_summary"
    provider: str = "local"
    model_id: str = "qwen2.5:7b-instruct-q4"
    custom_prompt: str | None = None
    is_cloud_provider: bool = False
    policy: SessionPolicy = field(default_factory=SessionPolicy)


class ASRAdapter(ABC):
    """Contract for pluggable ASR runtimes (Cohere Transcribe 2 / Nano / faster-whisper / etc.)."""

    runtime_name: str

    @abstractmethod
    def transcribe(self, request: ASRRequest) -> TranscriptRevision:
        raise NotImplementedError


class LLMAdapter(ABC):
    """Contract for provider-independent local or cloud LLM summarization & chat."""

    provider_name: str
    is_cloud: bool = False

    @abstractmethod
    def summarize(self, request: SummaryRequest) -> Summary:
        raise NotImplementedError


class EmbeddingAdapter(ABC):
    """Contract for local or remote text embeddings (e.g., BGE-M3)."""

    model_id: str
    dimensions: int

    @abstractmethod
    def embed(self, texts: list[str]) -> list[list[float]]:
        raise NotImplementedError


def chunk_segments_for_summary(segments: list[Segment], max_chars: int = 4000) -> list[list[Segment]]:
    """Split transcript segments along utterance boundaries without breaking mid-segment."""
    if not segments:
        return []
    chunks: list[list[Segment]] = []
    current: list[Segment] = []
    current_len = 0
    for seg in segments:
        seg_len = len(seg.edited or seg.verbatim)
        if current and current_len + seg_len > max_chars:
            chunks.append(current)
            current = [seg]
            current_len = seg_len
        else:
            current.append(seg)
            current_len += seg_len
    if current:
        chunks.append(current)
    return chunks


def validate_citations(revision: TranscriptRevision, citations: list[Citation]) -> list[Citation]:
    """Verify every citation maps to a real segment_id and time range in the source revision."""
    seg_by_id = {seg.segment_id: seg for seg in revision.segments}
    verified: list[Citation] = []
    for c in citations:
        if c.revision_id != revision.revision_id:
            raise ValueError(f"Citation revision_id {c.revision_id} does not match {revision.revision_id}")
        seg = seg_by_id.get(c.segment_id)
        if seg is None:
            raise ValueError(f"Citation references unknown segment_id {c.segment_id}")
        verified.append(
            Citation(
                revision_id=revision.revision_id,
                segment_id=seg.segment_id,
                start_ms=seg.start_ms,
                end_ms=seg.end_ms,
            )
        )
    return verified


class LocalDeterministicASRAdapter(ASRAdapter):
    """Offline fallback/test ASR adapter that never invents word timings when unavailable."""

    runtime_name = "local-deterministic-stub"

    def transcribe(self, request: ASRRequest) -> TranscriptRevision:
        now = datetime.now(timezone.utc)
        seg = Segment(
            segment_id=uuid4(),
            start_ms=request.chunk_offset_ms,
            end_ms=request.chunk_offset_ms + 15_000,
            speaker_id=None,
            speaker_kind="unknown",
            language=None if request.language == "auto" else request.language,
            verbatim=f"[Local ASR ready: {request.audio_path.name} ({request.model_id})]",
            clean=None,
            edited=None,
            words=[],
        )
        return TranscriptRevision(
            revision_id=uuid4(),
            session_id=request.session_id,
            parent_revision_id=None,
            created_at=now,
            origin="clean_asr" if request.mode == "clean" else "asr",
            model_id=request.model_id,
            model_revision="local-stub",
            runtime=self.runtime_name,
            transcript_mode=request.mode,
            segments=[seg],
        )


class LocalExtractiveLLMAdapter(LLMAdapter):
    """Offline extractive summarizer that always grounds output in verified segment citations."""

    provider_name = "local-extractive"
    is_cloud = False

    def summarize(self, request: SummaryRequest) -> Summary:
        if request.is_cloud_provider or self.is_cloud:
            assert_policy_allowed(request.policy, PolicyAction.CLOUD_AI)

        chunks = chunk_segments_for_summary(request.revision.segments, max_chars=2400)
        bullet_lines: list[str] = []
        raw_citations: list[Citation] = []

        for chunk in chunks:
            for seg in chunk[:3]:
                text = (seg.edited or seg.verbatim).strip()
                if not text:
                    continue
                bullet_lines.append(f"- {text} `[seg:{seg.segment_id}]`")
                raw_citations.append(
                    Citation(
                        revision_id=request.revision.revision_id,
                        segment_id=seg.segment_id,
                        start_ms=seg.start_ms,
                        end_ms=seg.end_ms,
                    )
                )

        verified = validate_citations(request.revision, raw_citations)
        markdown = (
            f"### {request.template_id}\n\n"
            + ("\n".join(bullet_lines) if bullet_lines else "- 対象となる発話セグメントがありません。")
            + "\n\n> ※ 課題期限・試験範囲などで原文に明記がない項目は推測せず不明として扱います。\n"
        )
        return Summary(
            summary_id=uuid4(),
            session_id=request.session_id,
            revision_id=request.revision.revision_id,
            created_at=datetime.now(timezone.utc),
            provider=request.provider or self.provider_name,
            model_id=request.model_id,
            template_id=request.template_id,
            markdown=markdown,
            citations=verified,
        )


class LocalHashEmbeddingAdapter(EmbeddingAdapter):
    """Deterministic zero-dependency local character n-gram embedding for offline/test search."""

    def __init__(self, dimensions: int = 128) -> None:
        self.model_id = f"local-trigram-hash-{dimensions}d"
        self.dimensions = dimensions

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for text in texts:
            vec = [0.0] * self.dimensions
            norm_text = " ".join(text.lower().split())
            grams = (
                [norm_text[i : i + 3] for i in range(max(1, len(norm_text) - 2))]
                if norm_text
                else []
            )
            for gram in grams:
                digest = hashlib.blake2b(gram.encode("utf-8"), digest_size=4).digest()
                idx = int.from_bytes(digest, "big") % self.dimensions
                vec[idx] += 1.0
            norm = math.sqrt(sum(v * v for v in vec))
            if norm > 0:
                vec = [v / norm for v in vec]
            vectors.append(vec)
        return vectors
