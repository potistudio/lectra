from datetime import datetime, timezone
from uuid import UUID

from lectra_core import (
    PolicyAction, PolicyViolationError, SessionPolicy, Summary, TranscriptRevision,
    assert_policy_allowed, compute_canonical_hash, validate_citations,
)
from pydantic import BaseModel, Field
from sqlalchemy import Select, select, update
from sqlalchemy.orm import Session

from ..errors import APIError, missing
from ..models import ArchiveSession, Revision, SegmentRow, SummaryRow, SyncChange, User, now_ms, timestamp
from .text import normalized, segment_text


class Assignment(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    segment_id: UUID
    due_at: datetime | None = None


class ArchiveSummary(Summary):
    assignments: list[Assignment] = Field(default_factory=list, max_length=100)


def utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def milliseconds(value: datetime) -> int:
    return int(utc(value).timestamp() * 1000)


def allowed(policy: dict | SessionPolicy, action: PolicyAction, *, enabled: bool = True) -> None:
    if isinstance(policy, dict):
        policy = SessionPolicy.model_validate(policy)
    try:
        assert_policy_allowed(policy, action, global_override_disabled=not enabled)
    except PolicyViolationError as exc:
        raise APIError(403, "policy_denied", str(exc)) from exc


def visible_sessions(owner_id: str, *, mcp: bool = False) -> Select:
    query = select(ArchiveSession).where(
        ArchiveSession.owner_id == owner_id, ArchiveSession.deleted_at.is_(None),
        ArchiveSession.policy_json["server_sync_allowed"].as_boolean().is_(True),
    )
    if mcp:
        query = query.where(ArchiveSession.policy_json["mcp_allowed"].as_boolean().is_(True))
    return query


def filters(query: Select, *, course_id: UUID | None, start: datetime | None, end: datetime | None) -> Select:
    if start and end and utc(start) >= utc(end):
        raise APIError(422, "invalid_interval", "from must be earlier than to.")
    if course_id:
        query = query.where(ArchiveSession.course_id == str(course_id))
    if start:
        query = query.where(ArchiveSession.started_at >= milliseconds(start))
    if end:
        query = query.where(ArchiveSession.started_at < milliseconds(end))
    return query


def owned_session(db: Session, owner_id: str, session_id: str, *, include_deleted: bool = False) -> ArchiveSession:
    row = db.get(ArchiveSession, session_id)
    if row is None or row.owner_id != owner_id or (row.deleted_at is not None and not include_deleted):
        raise missing()
    return row


def session_payload(row: ArchiveSession) -> dict:
    return {
        **row.metadata_json, "version": row.version, "etag": row.etag,
        "current_revision_id": row.current_revision_id, "updated_at": timestamp(row.updated_at),
        "deleted_at": timestamp(row.deleted_at) if row.deleted_at is not None else None,
    }


def log_change(db: Session, row: ArchiveSession, kind: str, object_id: str) -> None:
    cursor = db.scalar(update(User).where(User.id == row.owner_id).values(
        sync_cursor=User.sync_cursor + 1,
    ).returning(User.sync_cursor))
    db.add(SyncChange(owner_id=row.owner_id, cursor=cursor, session_id=row.id, kind=kind,
                      object_id=object_id, version=row.version))


def update_version(row: ArchiveSession) -> None:
    row.updated_at = now_ms()
    row.version += 1
    state = {**row.metadata_json, "version": row.version,
             "current_revision_id": row.current_revision_id, "deleted_at": row.deleted_at}
    row.etag = '"' + compute_canonical_hash(state) + '"'


def segments_query(session_id: str, revision_id: str) -> Select:
    return select(SegmentRow).where(
        SegmentRow.session_id == session_id, SegmentRow.revision_id == revision_id,
    ).order_by(SegmentRow.position)


def time_slice(query: Select, start_ms: int | None, end_ms: int | None) -> Select:
    if start_ms is not None and end_ms is not None and start_ms >= end_ms:
        raise APIError(422, "invalid_interval", "start_ms must be earlier than end_ms.")
    if start_ms is not None:
        query = query.where(SegmentRow.end_ms > start_ms)
    if end_ms is not None:
        query = query.where(SegmentRow.start_ms < end_ms)
    return query


def read_revision(db: Session, session_id: str, revision_id: str,
                  start_ms: int | None = None, end_ms: int | None = None, *, segment_id: UUID | None = None) -> dict:
    row = db.get(Revision, (session_id, revision_id))
    if row is None:
        raise missing()
    query = time_slice(segments_query(session_id, revision_id), start_ms, end_ms)
    if segment_id is not None:
        query = query.where(SegmentRow.id == str(segment_id))
    segments = [segment.payload for segment in db.scalars(query)]
    if segment_id is not None and not segments:
        raise missing()
    return {**row.metadata_json, "segments": segments}


def store_revision(db: Session, session: ArchiveSession, payload: TranscriptRevision) -> dict:
    allowed(session.policy_json, PolicyAction.REMOTE_TRANSCRIPT)
    revision_id = str(payload.revision_id)
    if str(payload.session_id) != session.id:
        raise APIError(422, "id_mismatch", "Body IDs must match the target session.")
    value = payload.model_copy(update={"created_at": utc(payload.created_at)}).model_dump(mode="json")
    content_hash = compute_canonical_hash(value)
    existing = db.get(Revision, (session.id, revision_id))
    if existing:
        if existing.content_hash != content_hash:
            raise APIError(409, "immutable_conflict", "This revision ID already has different content.")
        return {**value, "content_hash": content_hash}
    parent_id = str(payload.parent_revision_id) if payload.parent_revision_id else None
    if parent_id and db.get(Revision, (session.id, parent_id)) is None:
        raise APIError(422, "invalid_parent", "The parent revision must belong to the session.")
    if len({segment.segment_id for segment in payload.segments}) != len(payload.segments):
        raise APIError(422, "duplicate_segment", "Segment IDs must be unique within a revision.")
    is_first = parent_id is None and session.current_revision_id is None and db.scalar(
        select(Revision.id).where(Revision.session_id == session.id).limit(1)
    ) is None
    metadata = {key: item for key, item in value.items() if key != "segments"}
    revision = Revision(session_id=session.id, id=revision_id, parent_revision_id=parent_id,
                        content_hash=content_hash, metadata_json=metadata)
    db.add(revision)
    db.flush([revision])
    for position, (segment, item) in enumerate(zip(payload.segments, value["segments"], strict=True)):
        text = segment_text(segment)
        db.add(SegmentRow(session_id=session.id, revision_id=revision_id, id=str(segment.segment_id),
                          position=position, start_ms=segment.start_ms, end_ms=segment.end_ms,
                          speaker_id=segment.speaker_id, text=text, search_text=normalized(text), payload=item))
    # A delayed branch is kept separately. Only the initial, unparented result can be auto-selected.
    if is_first:
        session.current_revision_id = revision_id
        update_version(session)
    log_change(db, session, "transcript", revision_id)
    return {**value, "content_hash": content_hash}


def store_summary(db: Session, session: ArchiveSession, payload: ArchiveSummary) -> dict:
    allowed(session.policy_json, PolicyAction.REMOTE_SUMMARY)
    if str(payload.session_id) != session.id:
        raise APIError(422, "id_mismatch", "Body IDs must match the target session.")
    revision_id = str(payload.revision_id)
    if db.get(Revision, (session.id, revision_id)) is None:
        raise APIError(422, "missing_revision", "The source revision must belong to the session.")
    revision = TranscriptRevision.model_validate(read_revision(db, session.id, revision_id))
    try:
        verified = validate_citations(revision, payload.citations)
    except ValueError as exc:
        raise APIError(422, "invalid_citations", "Summary citations must refer to the source revision.") from exc
    if verified != payload.citations:
        raise APIError(422, "invalid_citations", "Summary citation times must match the quoted segments.")
    cited_ids = {citation.segment_id for citation in verified}
    if any(assignment.segment_id not in cited_ids for assignment in payload.assignments):
        raise APIError(422, "invalid_assignments", "Each assignment must refer to a verified citation.")
    assignments = [assignment.model_copy(update={"due_at": utc(assignment.due_at) if assignment.due_at else None})
                   for assignment in payload.assignments]
    value = payload.model_copy(update={"created_at": utc(payload.created_at), "assignments": assignments})
    value = value.model_dump(mode="json")
    content_hash = compute_canonical_hash(value)
    summary_id = str(payload.summary_id)
    existing = db.get(SummaryRow, (session.id, summary_id))
    if existing:
        if existing.content_hash != content_hash:
            raise APIError(409, "immutable_conflict", "This summary ID already has different content.")
        return existing.payload
    db.add(SummaryRow(session_id=session.id, id=summary_id, revision_id=revision_id,
                      content_hash=content_hash, payload=value))
    log_change(db, session, "summary", summary_id)
    return value
