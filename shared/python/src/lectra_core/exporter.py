"""Unified export renderer used for both live preview and file output (SPEC-01 §8)."""

from __future__ import annotations

import csv
import io
import json
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel

from .schema import Segment, SessionMetadata, Summary, TranscriptRevision
from .text_processing import clean_text
from .time_utils import format_ass_ms, format_short_ms, format_srt_ms, format_vtt_ms

ExportFormat = Literal["txt", "md", "json", "srt", "vtt", "csv", "ass"]
TimestampStyle = Literal["none", "start", "start_end", "word"]


class ExportOptions(BaseModel):
    format: ExportFormat = "md"
    include_transcript: bool = True
    include_summary: bool = True
    include_assignments: bool = True
    include_metadata: bool = True
    timestamp_style: TimestampStyle = "start"
    include_speaker: bool = True
    remove_fillers: bool = False
    remove_repetitions: bool = False
    use_edited_if_available: bool = True
    filename_template: str = "{date}_{title}"


@dataclass(frozen=True)
class ExportResult:
    format: ExportFormat
    content: str
    mime_type: str
    warnings: list[str]
    suggested_filename: str


BUILTIN_PRESETS: dict[str, ExportOptions] = {
    "notebooklm": ExportOptions(
        format="md",
        include_transcript=True,
        include_summary=True,
        include_assignments=True,
        include_metadata=True,
        timestamp_style="start",
        include_speaker=True,
        remove_fillers=True,
        remove_repetitions=True,
        use_edited_if_available=True,
    ),
    "research_verbatim": ExportOptions(
        format="json",
        include_transcript=True,
        include_summary=False,
        include_assignments=False,
        include_metadata=True,
        timestamp_style="word",
        include_speaker=True,
        remove_fillers=False,
        remove_repetitions=False,
        use_edited_if_available=False,
    ),
    "subtitles_srt": ExportOptions(
        format="srt",
        include_transcript=True,
        include_summary=False,
        include_assignments=False,
        include_metadata=False,
        timestamp_style="start_end",
        include_speaker=False,
        remove_fillers=True,
        remove_repetitions=False,
        use_edited_if_available=True,
    ),
    "lecture_summary": ExportOptions(
        format="md",
        include_transcript=False,
        include_summary=True,
        include_assignments=True,
        include_metadata=True,
        timestamp_style="none",
        include_speaker=False,
        remove_fillers=False,
        remove_repetitions=False,
        use_edited_if_available=True,
    ),
}

_MIME_TYPES: dict[ExportFormat, str] = {
    "txt": "text/plain; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "json": "application/json; charset=utf-8",
    "srt": "application/x-subrip; charset=utf-8",
    "vtt": "text/vtt; charset=utf-8",
    "csv": "text/csv; charset=utf-8",
    "ass": "text/plain; charset=utf-8",
}


def _resolve_segment_text(segment: Segment, options: ExportOptions) -> tuple[str, bool]:
    """Return rendered text and whether word-level timing remains valid."""
    if options.use_edited_if_available and segment.edited is not None:
        base = segment.edited
        word_timing_ok = False
    else:
        base = segment.verbatim
        word_timing_ok = len(segment.words) > 0

    if options.remove_fillers or options.remove_repetitions:
        cleaned = clean_text(
            base,
            remove_fillers=options.remove_fillers,
            remove_repetitions=options.remove_repetitions,
        )
        return cleaned.cleaned, (word_timing_ok and cleaned.word_timing_preserved)
    return base, word_timing_ok


def _speaker_label(segment: Segment) -> str:
    if segment.speaker_id:
        return segment.speaker_id
    if segment.speaker_kind == "self":
        return "Me"
    if segment.speaker_kind == "inferred":
        return "Speaker (inferred)"
    return "Unknown"


def _format_segment_prefix(segment: Segment, style: TimestampStyle, include_speaker: bool) -> str:
    parts: list[str] = []
    if style == "start":
        parts.append(f"[{format_short_ms(segment.start_ms)}]")
    elif style in ("start_end", "word"):
        parts.append(f"[{format_short_ms(segment.start_ms)} - {format_short_ms(segment.end_ms)}]")
    if include_speaker:
        parts.append(f"{_speaker_label(segment)}:")
    return " ".join(parts)


def _safe_filename(template: str, session: SessionMetadata, fmt: ExportFormat) -> str:
    date_part = session.started_at.strftime("%Y-%m-%d")
    raw_title = "".join(c if c not in '/\\:*?"<>|' else "_" for c in session.title).strip() or "session"
    rendered = template.replace("{date}", date_part).replace("{title}", raw_title).replace("{session_id}", str(session.session_id))
    return f"{rendered}.{fmt}"


def render_export(
    session: SessionMetadata,
    revision: TranscriptRevision | None,
    summaries: list[Summary] | None = None,
    options: ExportOptions | None = None,
) -> ExportResult:
    """Render session data deterministically. Same function drives preview and file writes."""
    opts = options or ExportOptions()
    summaries = summaries or []
    warnings: list[str] = []
    segments = revision.segments if revision else []

    if opts.format in ("srt", "vtt", "ass") and opts.timestamp_style == "none":
        warnings.append(
            f"{opts.format.upper()} requires mandatory timestamps; 'none' timestamp setting was overridden."
        )

    rendered_segments: list[tuple[Segment, str, bool]] = []
    word_fallback_triggered = False
    for seg in segments:
        text, word_ok = _resolve_segment_text(seg, opts)
        if opts.timestamp_style == "word" and not word_ok:
            word_fallback_triggered = True
        rendered_segments.append((seg, text, word_ok))

    if word_fallback_triggered:
        warnings.append(
            "Word-level timestamps were unavailable or invalidated by text cleanup/editing; fell back to segment timestamps."
        )

    if opts.format == "srt":
        blocks: list[str] = []
        for idx, (seg, text, _) in enumerate(rendered_segments, start=1):
            body = f"{_speaker_label(seg)}: {text}" if opts.include_speaker else text
            blocks.append(f"{idx}\n{format_srt_ms(seg.start_ms)} --> {format_srt_ms(seg.end_ms)}\n{body}")
        content = "\n\n".join(blocks) + ("\n" if blocks else "")
    elif opts.format == "vtt":
        blocks = ["WEBVTT"]
        for seg, text, _ in rendered_segments:
            body = f"{_speaker_label(seg)}: {text}" if opts.include_speaker else text
            blocks.append(f"{format_vtt_ms(seg.start_ms)} --> {format_vtt_ms(seg.end_ms)}\n{body}")
        content = "\n\n".join(blocks) + "\n"
    elif opts.format == "ass":
        header = [
            "[Script Info]",
            f"Title: {session.title}",
            "ScriptType: v4.00+",
            "",
            "[V4+ Styles]",
            "Format: Name, Fontname, Fontsize, PrimaryColour, BackColour, Bold, Italic, Alignment, MarginL, MarginR, MarginV, Encoding",
            "Style: Default,Noto Sans JP,20,&H00FFFFFF,&H64000000,0,0,2,10,10,10,1",
            "",
            "[Events]",
            "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
        ]
        for seg, text, _ in rendered_segments:
            speaker = _speaker_label(seg) if opts.include_speaker else ""
            escaped = text.replace("\n", "\\N")
            header.append(
                f"Dialogue: 0,{format_ass_ms(seg.start_ms)},{format_ass_ms(seg.end_ms)},Default,{speaker},0,0,0,,{escaped}"
            )
        content = "\n".join(header) + "\n"
    elif opts.format == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["segment_id", "start_ms", "end_ms", "speaker", "language", "text"])
        for seg, text, _ in rendered_segments:
            writer.writerow([
                str(seg.segment_id),
                seg.start_ms,
                seg.end_ms,
                _speaker_label(seg) if opts.include_speaker else "",
                seg.language or "",
                text,
            ])
        content = buf.getvalue()
    elif opts.format == "json":
        payload: dict = {
            "schema_version": session.schema_version,
            "warnings": warnings,
        }
        if opts.include_metadata:
            payload["session"] = session.model_dump(mode="json")
        if opts.include_transcript and revision is not None:
            payload["transcript"] = {
                "revision_id": str(revision.revision_id),
                "origin": revision.origin,
                "model_id": revision.model_id,
                "segments": [
                    {
                        "segment_id": str(seg.segment_id),
                        "start_ms": seg.start_ms,
                        "end_ms": seg.end_ms,
                        "speaker": _speaker_label(seg) if opts.include_speaker else None,
                        "text": text,
                        "words": [w.model_dump(mode="json") for w in seg.words]
                        if (opts.timestamp_style == "word" and word_ok)
                        else [],
                    }
                    for seg, text, word_ok in rendered_segments
                ],
            }
        if opts.include_summary:
            payload["summaries"] = [s.model_dump(mode="json") for s in summaries]
        content = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    elif opts.format == "txt":
        lines: list[str] = []
        if opts.include_metadata:
            lines.append(f"Title: {session.title}")
            lines.append(f"Started: {session.started_at.isoformat()}")
            lines.append(f"Duration: {format_short_ms(session.duration_ms)}")
            lines.append("")
        if opts.include_summary and summaries:
            lines.append("=== Summary ===")
            for s in summaries:
                lines.append(s.markdown.strip())
                lines.append("")
        if opts.include_transcript:
            lines.append("=== Transcript ===")
            for seg, text, _ in rendered_segments:
                prefix = _format_segment_prefix(seg, opts.timestamp_style, opts.include_speaker)
                lines.append(f"{prefix} {text}".strip())
        content = "\n".join(lines).rstrip() + "\n"
    else:  # md
        lines = []
        if opts.include_metadata:
            lines.append(f"# {session.title}")
            lines.append("")
            lines.append(f"- **Date**: {session.started_at.isoformat()}")
            lines.append(f"- **Duration**: {format_short_ms(session.duration_ms)}")
            if session.tags:
                lines.append(f"- **Tags**: {', '.join(session.tags)}")
            lines.append("")
        if warnings:
            lines.append("> **Notice**: " + " ".join(warnings))
            lines.append("")
        if opts.include_summary and summaries:
            lines.append("## Summary")
            lines.append("")
            for s in summaries:
                lines.append(f"### {s.template_id} ({s.model_id})")
                lines.append("")
                lines.append(s.markdown.strip())
                lines.append("")
        if opts.include_transcript:
            lines.append("## Transcript")
            lines.append("")
            for seg, text, _ in rendered_segments:
                prefix = _format_segment_prefix(seg, opts.timestamp_style, opts.include_speaker)
                lines.append(f"- {prefix} {text}".strip() if prefix else text)
            lines.append("")
        content = "\n".join(lines).rstrip() + "\n"

    return ExportResult(
        format=opts.format,
        content=content,
        mime_type=_MIME_TYPES[opts.format],
        warnings=warnings,
        suggested_filename=_safe_filename(opts.filename_template, session, opts.format),
    )
