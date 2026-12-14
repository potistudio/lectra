"""Provider-independent ASR, LLM, and Embedding adapter contracts (SPEC-01 §4-5 / SPEC-02 §3.2)."""

from __future__ import annotations

import hashlib
import math
import re
from abc import ABC, abstractmethod
from collections.abc import Callable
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
    # Live progress sink (stage / generated text / thinking). Never part of the result.
    on_progress: Callable[[dict], None] | None = field(default=None, compare=False, repr=False)


# Template ids (the desktop UI sends these Japanese ids; ``lecture_summary`` is the legacy id).
TEMPLATE_LECTURE = "講義要約"
TEMPLATE_KEYWORDS = "重要語句"
TEMPLATE_ASSIGNMENTS = "課題・試験情報"
TEMPLATE_REVIEW = "復習問題"

NO_ASSIGNMENT_MESSAGE = "課題・試験に関する明確な言及は見つかりませんでした。"

# Words that signal coursework / exam / grading talk (Japanese + English).
ASSIGNMENT_KEYWORDS = (
    "課題", "宿題", "レポート", "提出", "締切", "締め切り", "〆切", "しめきり", "期限", "期日",
    "試験", "テスト", "小テスト", "中間", "期末", "出題", "範囲", "評価", "成績", "採点", "配点",
    "単位", "出席", "持ち込み", "再試", "追試", "発表", "プレゼン", "までに", "提出物", "課します",
    "manaba", "moodle", "classroom", "lms", "assignment", "homework", "report", "deadline",
    "due", "exam", "quiz", "midterm", "final", "grading", "submit",
)
_ASSIGNMENT_RE = re.compile("|".join(re.escape(k) for k in ASSIGNMENT_KEYWORDS), re.IGNORECASE)


def mentions_assignment(text: str) -> bool:
    return bool(_ASSIGNMENT_RE.search(text))


def assignment_segment_indexes(segments: list[Segment], context: int = 1) -> list[int]:
    """Indexes of segments that talk about coursework/exams, plus ``context`` neighbours."""
    hits = [i for i, seg in enumerate(segments) if mentions_assignment(seg.edited or seg.verbatim)]
    picked: set[int] = set()
    for i in hits:
        picked.update(range(max(0, i - context), min(len(segments), i + context + 1)))
    return sorted(picked)


def format_short_ms(ms: int) -> str:
    s = max(0, ms) // 1000
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    return f"{h}:{m:02d}:{sec:02d}" if h else f"{m:02d}:{sec:02d}"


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


class LocalExtractiveLLMAdapter(LLMAdapter):
    """Offline extractive summarizer that always grounds output in verified segment citations."""

    provider_name = "local-extractive"
    is_cloud = False

    def summarize(self, request: SummaryRequest) -> Summary:
        if request.is_cloud_provider or self.is_cloud:
            assert_policy_allowed(request.policy, PolicyAction.CLOUD_AI)

        segments = request.revision.segments
        note = "> ※ ローカル抽出要約（LLM 未使用）。原文からの抜粋です。"
        if request.template_id == TEMPLATE_ASSIGNMENTS:
            picked = [segments[i] for i in assignment_segment_indexes(segments, context=0)][:20]
            if not picked:
                return self._result(request, f"{NO_ASSIGNMENT_MESSAGE}\n", [])
        else:
            picked = [seg for chunk in chunk_segments_for_summary(segments, max_chars=2400) for seg in chunk[:3]]

        bullet_lines: list[str] = []
        raw_citations: list[Citation] = []
        for seg in picked:
            text = (seg.edited or seg.verbatim).strip()
            if not text:
                continue
            bullet_lines.append(f"- {text} [{format_short_ms(seg.start_ms)}]")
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
            "\n".join(bullet_lines) if bullet_lines else "- 対象となる発話セグメントがありません。"
        ) + f"\n\n{note}\n"
        return self._result(request, markdown, verified)

    def _result(self, request: SummaryRequest, markdown: str, citations: list[Citation]) -> Summary:
        return Summary(
            summary_id=uuid4(),
            session_id=request.session_id,
            revision_id=request.revision.revision_id,
            created_at=datetime.now(timezone.utc),
            provider=self.provider_name,
            model_id=self.provider_name,
            template_id=request.template_id,
            markdown=markdown,
            citations=citations,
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
