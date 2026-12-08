"""Audio time offset conversion, VAD span splitting, and overlap segment merging."""

from __future__ import annotations

from dataclasses import dataclass

from .schema import Segment, Word


@dataclass(frozen=True)
class TimeSpan:
    """Half-open audio span [start_ms, end_ms)."""

    start_ms: int
    end_ms: int

    def __post_init__(self) -> None:
        if self.start_ms < 0 or self.end_ms < self.start_ms:
            raise ValueError(f"Invalid half-open TimeSpan [{self.start_ms}, {self.end_ms})")

    @property
    def duration_ms(self) -> int:
        return self.end_ms - self.start_ms


def offset_segment(segment: Segment, chunk_offset_ms: int) -> Segment:
    """Shift a chunk-local segment (and its words) into session-relative milliseconds."""
    if chunk_offset_ms < 0:
        raise ValueError("chunk_offset_ms must be non-negative")
    shifted_words = [
        Word(
            text=w.text,
            start_ms=w.start_ms + chunk_offset_ms,
            end_ms=w.end_ms + chunk_offset_ms,
            confidence=w.confidence,
        )
        for w in segment.words
    ]
    return segment.model_copy(
        update={
            "start_ms": segment.start_ms + chunk_offset_ms,
            "end_ms": segment.end_ms + chunk_offset_ms,
            "words": shifted_words,
        }
    )


def split_long_span(
    span: TimeSpan,
    max_chunk_ms: int = 30_000,
    overlap_ms: int = 1_500,
    pad_before_ms: int = 0,
    pad_after_ms: int = 0,
    total_duration_ms: int | None = None,
) -> list[TimeSpan]:
    """Split a long speech span into overlapping windows bounded by max_chunk_ms."""
    if max_chunk_ms <= 0:
        raise ValueError("max_chunk_ms must be > 0")
    if overlap_ms < 0 or overlap_ms >= max_chunk_ms:
        raise ValueError("overlap_ms must satisfy 0 <= overlap_ms < max_chunk_ms")

    start = max(0, span.start_ms - max(0, pad_before_ms))
    end = span.end_ms + max(0, pad_after_ms)
    if total_duration_ms is not None:
        end = min(end, total_duration_ms)

    if end - start <= max_chunk_ms:
        return [TimeSpan(start, end)]

    step = max_chunk_ms - overlap_ms
    windows: list[TimeSpan] = []
    cursor = start
    while cursor < end:
        win_end = min(end, cursor + max_chunk_ms)
        windows.append(TimeSpan(cursor, win_end))
        if win_end >= end:
            break
        cursor += step
    return windows


def _dedupe_boundary_text(prev_text: str, next_text: str, max_overlap_chars: int = 24) -> str:
    """Remove duplicate prefix from next_text if it mirrors the suffix of prev_text."""
    prev_clean = prev_text.strip()
    next_clean = next_text.strip()
    if not prev_clean or not next_clean:
        return next_clean
    limit = min(len(prev_clean), len(next_clean), max_overlap_chars)
    for overlap in range(limit, 1, -1):
        if prev_clean.endswith(next_clean[:overlap]):
            return next_clean[overlap:].lstrip()
    return next_clean


def merge_overlapping_segments(
    segments: list[Segment],
    overlap_tolerance_ms: int = 500,
) -> list[Segment]:
    """Sort and merge/deduplicate segments produced across overlapping ASR windows."""
    if not segments:
        return []
    ordered = sorted(segments, key=lambda s: (s.start_ms, s.end_ms))
    merged: list[Segment] = [ordered[0]]

    for current in ordered[1:]:
        prev = merged[-1]
        # Fully contained duplicate segment
        if current.start_ms >= prev.start_ms and current.end_ms <= prev.end_ms:
            if current.verbatim.strip() in prev.verbatim:
                continue

        # Overlapping boundary from adjacent ASR window
        if current.start_ms < prev.end_ms + overlap_tolerance_ms and current.start_ms < prev.end_ms:
            trimmed_verbatim = _dedupe_boundary_text(prev.verbatim, current.verbatim)
            if not trimmed_verbatim:
                merged[-1] = prev.model_copy(update={"end_ms": max(prev.end_ms, current.end_ms)})
                continue
            adjusted_start = max(current.start_ms, prev.end_ms)
            adjusted_end = max(adjusted_start, current.end_ms)
            adjusted_words = [w for w in current.words if w.start_ms >= adjusted_start]
            merged.append(
                current.model_copy(
                    update={
                        "start_ms": adjusted_start,
                        "end_ms": adjusted_end,
                        "verbatim": trimmed_verbatim,
                        "words": adjusted_words,
                    }
                )
            )
            continue

        merged.append(current)

    return merged


def _split_ms(ms: int) -> tuple[int, int, int, int]:
    clamped = max(0, int(ms))
    hours = clamped // 3_600_000
    minutes = (clamped % 3_600_000) // 60_000
    seconds = (clamped % 60_000) // 1000
    millis = clamped % 1000
    return hours, minutes, seconds, millis


def format_srt_ms(ms: int) -> str:
    h, m, s, rem = _split_ms(ms)
    return f"{h:02d}:{m:02d}:{s:02d},{rem:03d}"


def format_vtt_ms(ms: int) -> str:
    h, m, s, rem = _split_ms(ms)
    return f"{h:02d}:{m:02d}:{s:02d}.{rem:03d}"


def format_ass_ms(ms: int) -> str:
    h, m, s, rem = _split_ms(ms)
    centis = rem // 10
    return f"{h:d}:{m:02d}:{s:02d}.{centis:02d}"


def format_short_ms(ms: int) -> str:
    h, m, s, _ = _split_ms(ms)
    if h > 0:
        return f"{h:02d}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"
