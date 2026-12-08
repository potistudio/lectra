"""Common data exchange models (v1.0) shared by Lectra Desktop and Server."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SCHEMA_VERSION: Literal["1.0"] = "1.0"

SessionSource = Literal["zoom", "manual", "file"]
RecordingState = Literal[
    "idle", "detecting", "recording", "paused", "finalizing", "finalized", "interrupted"
]
TranscriptOrigin = Literal["asr", "clean_asr", "manual", "postprocess"]
TranscriptMode = Literal["verbatim", "clean"]
SpeakerKind = Literal["self", "inferred", "unknown"]
JobKind = Literal["asr", "summarize", "embed", "export_sync"]
JobStatus = Literal["queued", "running", "succeeded", "failed", "cancelled"]


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class LectraModel(BaseModel):
    """Base model allowing forward-compatible unknown fields per SPEC-02 §4."""

    model_config = ConfigDict(extra="ignore", populate_by_name=True)


class SessionPolicy(BaseModel):
    """Privacy and sharing policy. All external permissions default to False."""

    model_config = ConfigDict(extra="ignore")

    server_sync_allowed: bool = False
    remote_audio_allowed: bool = False
    remote_transcript_allowed: bool = False
    remote_summary_allowed: bool = False
    cloud_ai_allowed: bool = False
    cloud_storage_allowed: bool = False
    mcp_allowed: bool = False


class SessionMetadata(LectraModel):
    schema_version: Literal["1.0"] = SCHEMA_VERSION
    session_id: UUID
    device_id: UUID
    source: SessionSource
    title: str = Field(min_length=1, max_length=512)
    course_id: UUID | None = None
    started_at: datetime
    ended_at: datetime | None = None
    duration_ms: int = Field(ge=0)
    recording_state: RecordingState = "idle"
    tags: list[str] = Field(default_factory=list)
    policy: SessionPolicy = Field(default_factory=SessionPolicy)
    version: int = Field(default=1, ge=1)
    current_revision_id: UUID | None = None


class AudioChunk(LectraModel):
    chunk_id: UUID
    session_id: UUID
    track_id: str = Field(min_length=1, max_length=64)
    start_ms: int = Field(ge=0)
    end_ms: int = Field(ge=0)
    sha256: str = Field(min_length=64, max_length=64)
    bytes: int = Field(ge=0)
    mime_type: str = Field(min_length=1, max_length=128)
    sample_rate: int = Field(gt=0)
    channels: int = Field(ge=1, le=16)
    gap_before_ms: int = Field(default=0, ge=0)

    @field_validator("sha256")
    @classmethod
    def validate_hex_sha256(cls, value: str) -> str:
        lower = value.lower()
        if any(c not in "0123456789abcdef" for c in lower):
            raise ValueError("sha256 must be a valid 64-character lowercase hex digest")
        return lower

    @model_validator(mode="after")
    def validate_half_open_interval(self) -> "AudioChunk":
        if self.end_ms < self.start_ms:
            raise ValueError("end_ms must be >= start_ms for half-open interval [start_ms, end_ms)")
        return self


class Word(LectraModel):
    text: str
    start_ms: int = Field(ge=0)
    end_ms: int = Field(ge=0)
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)

    @model_validator(mode="after")
    def validate_interval(self) -> "Word":
        if self.end_ms < self.start_ms:
            raise ValueError("Word end_ms must be >= start_ms")
        return self


class Segment(LectraModel):
    segment_id: UUID
    start_ms: int = Field(ge=0)
    end_ms: int = Field(ge=0)
    speaker_id: str | None = None
    speaker_kind: SpeakerKind = "unknown"
    language: str | None = None
    verbatim: str
    clean: str | None = None
    edited: str | None = None
    words: list[Word] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_interval(self) -> "Segment":
        if self.end_ms < self.start_ms:
            raise ValueError("Segment end_ms must be >= start_ms")
        return self


class TranscriptRevision(LectraModel):
    revision_id: UUID
    session_id: UUID
    parent_revision_id: UUID | None = None
    created_at: datetime
    origin: TranscriptOrigin
    model_id: str | None = None
    model_revision: str | None = None
    runtime: str | None = None
    transcript_mode: TranscriptMode = "verbatim"
    segments: list[Segment] = Field(default_factory=list)


class Citation(LectraModel):
    revision_id: UUID
    segment_id: UUID
    start_ms: int = Field(ge=0)
    end_ms: int = Field(ge=0)

    @model_validator(mode="after")
    def validate_interval(self) -> "Citation":
        if self.end_ms < self.start_ms:
            raise ValueError("Citation end_ms must be >= start_ms")
        return self


class AssignmentItem(LectraModel):
    text: str = Field(min_length=1, max_length=4000)
    segment_id: UUID
    due_at: datetime | None = None


class Summary(LectraModel):
    summary_id: UUID
    session_id: UUID
    revision_id: UUID
    created_at: datetime
    provider: str = Field(min_length=1)
    model_id: str = Field(min_length=1)
    template_id: str = Field(min_length=1)
    markdown: str
    citations: list[Citation] = Field(default_factory=list)
    assignments: list[AssignmentItem] = Field(default_factory=list, max_length=100)


class Job(LectraModel):
    job_id: UUID
    session_id: UUID
    kind: JobKind
    input_revision_id: UUID | None = None
    status: JobStatus = "queued"
    attempts: int = Field(default=0, ge=0)
    progress: float | None = Field(default=None, ge=0.0, le=1.0)
    result_ref: str | None = None
    error: str | None = None


def compute_canonical_hash(payload: BaseModel | dict) -> str:
    """Compute a deterministic SHA-256 content hash for idempotency checks."""
    data = payload.model_dump(mode="json") if isinstance(payload, BaseModel) else payload
    raw = json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()
