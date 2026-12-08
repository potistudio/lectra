from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Header, Query, Request, Response
from lectra_core import PolicyAction, SessionMetadata, Summary, TranscriptRevision, compute_canonical_hash
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from sqlalchemy import select

from ..auth import Db, DevicePrincipal, ManagementPrincipal
from ..errors import APIError, missing
from ..models import ArchiveSession, AudioObject, Course, Device, Revision, SummaryRow, SyncChange, now_ms, timestamp
from ..services.archive import (
    allowed, filters, log_change, milliseconds, owned_session, read_revision, session_payload,
    store_revision, store_summary, update_version, utc, visible_sessions,
)
from ..services.audit import log_action

router = APIRouter(prefix="/v1", tags=["archive"])
PageLimit = Annotated[int, Query(ge=1, le=100)]
OffsetMs = Annotated[int | None, Query(ge=0)]


class SessionInput(SessionMetadata):
    course_title: str | None = Field(default=None, min_length=1, max_length=512)


class McpPolicyInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mcp_allowed: StrictBool


def require_sync(request: Request) -> None:
    if not request.app.state.settings.sync_enabled:
        raise APIError(403, "feature_disabled", "Synchronization is disabled.")


def matches(value: str, etag: str) -> bool:
    return etag in {part.strip() for part in value.split(",")}


@router.put("/sessions/{session_id}")
def put_session(session_id: UUID, payload: SessionInput, request: Request, response: Response,
                db: Db, principal: DevicePrincipal, if_match: Annotated[str | None, Header()] = None):
    require_sync(request)
    sid = str(session_id)
    if payload.session_id != session_id:
        raise APIError(422, "id_mismatch", "Body IDs must match the target session.")
    row = db.get(ArchiveSession, sid)
    if row and row.owner_id != principal.owner_id:
        raise missing()
    if row and row.deleted_at is not None:
        raise APIError(409, "session_deleted", "The session was deleted.", current=session_payload(row),
                       headers={"ETag": row.etag})
    allowed(payload.policy, PolicyAction.SERVER_SYNC)
    started_at = utc(payload.started_at)
    ended_at = utc(payload.ended_at) if payload.ended_at else None
    if ended_at and ended_at < started_at:
        raise APIError(422, "invalid_interval", "ended_at must be on or after started_at.")
    normalized = payload.model_copy(update={"started_at": started_at, "ended_at": ended_at})
    metadata = normalized.model_dump(mode="json", exclude={"version", "current_revision_id", "course_title"})
    device = db.get(Device, str(payload.device_id))
    if device is None or device.owner_id != principal.owner_id:
        raise APIError(422, "invalid_device", "The recording device must belong to the authenticated owner.")
    current_id = None
    if payload.current_revision_id:
        current_id = str(payload.current_revision_id)
    elif row and "current_revision_id" not in payload.model_fields_set:
        current_id = row.current_revision_id
    course_id = metadata["course_id"]
    course = db.get(Course, (principal.owner_id, course_id)) if course_id else None
    course_title = payload.course_title
    course_changed = bool(course_id and course_title and (course is None or course.title != course_title))
    if row:
        same_state = (
            compute_canonical_hash(metadata) == compute_canonical_hash(row.metadata_json)
            and row.current_revision_id == current_id and not course_changed
        )
        if same_state:
            response.headers["ETag"] = row.etag
            return session_payload(row)
        if if_match is None or not matches(if_match, row.etag):
            raise APIError(412 if if_match else 409, "version_conflict", "The session has changed.",
                           current=session_payload(row), headers={"ETag": row.etag})
    elif if_match is not None:
        raise APIError(412, "version_conflict", "The session does not exist yet.")

    if current_id and db.get(Revision, (sid, current_id)) is None:
        raise APIError(422, "invalid_revision", "The adopted revision must belong to the session.")
    if course_id and course is None:
        db.add(Course(owner_id=principal.owner_id, id=course_id, title=course_title))
    elif course_changed:
        course.title = course_title

    if row is None:
        row = ArchiveSession(id=sid, owner_id=principal.owner_id, version=0)
        db.add(row)
    row.device_id = str(payload.device_id)
    row.course_id = course_id
    row.started_at = milliseconds(started_at)
    row.policy_json = metadata["policy"]
    row.metadata_json = metadata
    row.current_revision_id = current_id
    update_version(row)
    db.flush()
    log_change(db, row, "session", sid)
    response.headers["ETag"] = row.etag
    return session_payload(row)


@router.get("/sessions")
def list_sessions(db: Db, principal: ManagementPrincipal, limit: PageLimit = 50, cursor: UUID | None = None,
                  course_id: UUID | None = None, start: Annotated[datetime | None, Query(alias="from")] = None,
                  end: Annotated[datetime | None, Query(alias="to")] = None):
    query = filters(visible_sessions(principal.owner_id), course_id=course_id, start=start, end=end)
    if cursor:
        query = query.where(ArchiveSession.id > str(cursor))
    rows = list(db.scalars(query.order_by(ArchiveSession.id).limit(limit + 1)))
    return {"items": [session_payload(row) for row in rows[:limit]],
            "next_cursor": rows[limit - 1].id if len(rows) > limit else None}


@router.patch("/sessions/{session_id}/mcp")
def update_mcp_policy(session_id: UUID, payload: McpPolicyInput, response: Response, db: Db,
                      principal: ManagementPrincipal, if_match: Annotated[str | None, Header()] = None):
    row = owned_session(db, principal.owner_id, str(session_id))
    allowed(row.policy_json, PolicyAction.SERVER_SYNC)
    if if_match is not None and not matches(if_match, row.etag):
        raise APIError(412, "version_conflict", "The session has changed.", current=session_payload(row),
                       headers={"ETag": row.etag})
    if row.policy_json.get("mcp_allowed", False) != payload.mcp_allowed:
        row.policy_json = {**row.policy_json, "mcp_allowed": payload.mcp_allowed}
        row.metadata_json = {**row.metadata_json, "policy": row.policy_json}
        update_version(row)
        log_change(db, row, "session", row.id)
        action = "session.mcp.enable" if payload.mcp_allowed else "session.mcp.revoke"
        log_action(db, principal, action, target_id=row.id)
    response.headers["ETag"] = row.etag
    return session_payload(row)


@router.get("/sessions/{session_id}")
def get_session(session_id: UUID, response: Response, db: Db, principal: DevicePrincipal):
    row = owned_session(db, principal.owner_id, str(session_id), include_deleted=True)
    response.headers["ETag"] = row.etag
    data = session_payload(row)
    if row.deleted_at is not None:
        return data
    allowed(row.policy_json, PolicyAction.SERVER_SYNC)
    data["audio_chunks"] = (
        list(db.scalars(select(AudioObject.metadata_json).where(AudioObject.session_id == row.id)
                        .order_by(AudioObject.id))) if row.policy_json.get("remote_audio_allowed") else []
    )
    data["transcript_revisions"] = (
        list(db.scalars(select(Revision.metadata_json).where(Revision.session_id == row.id)
                        .order_by(Revision.id))) if row.policy_json.get("remote_transcript_allowed") else []
    )
    data["summary_ids"] = (
        list(db.scalars(select(SummaryRow.id).where(SummaryRow.session_id == row.id)
                        .order_by(SummaryRow.id))) if row.policy_json.get("remote_summary_allowed") else []
    )
    return data


@router.delete("/sessions/{session_id}")
def delete_session(session_id: UUID, response: Response, db: Db, principal: DevicePrincipal,
                   if_match: Annotated[str | None, Header()] = None):
    row = owned_session(db, principal.owner_id, str(session_id), include_deleted=True)
    if row.deleted_at is None:
        if if_match is not None and not matches(if_match, row.etag):
            raise APIError(412, "version_conflict", "The session has changed.", current=session_payload(row),
                           headers={"ETag": row.etag})
        row.deleted_at = now_ms()
        update_version(row)
        log_change(db, row, "tombstone", row.id)
    response.headers["ETag"] = row.etag
    return session_payload(row)


@router.put("/sessions/{session_id}/transcripts/{revision_id}")
def put_transcript(session_id: UUID, revision_id: UUID, payload: TranscriptRevision, request: Request,
                   db: Db, principal: DevicePrincipal):
    require_sync(request)
    if payload.revision_id != revision_id:
        raise APIError(422, "id_mismatch", "Body IDs must match the target revision.")
    row = owned_session(db, principal.owner_id, str(session_id))
    return store_revision(db, row, payload)


@router.get("/sessions/{session_id}/transcripts/{revision_id}")
def get_transcript(session_id: UUID, revision_id: UUID, db: Db, principal: DevicePrincipal,
                   start_ms: OffsetMs = None, end_ms: OffsetMs = None, segment_id: UUID | None = None):
    row = owned_session(db, principal.owner_id, str(session_id))
    allowed(row.policy_json, PolicyAction.REMOTE_TRANSCRIPT)
    return read_revision(db, row.id, str(revision_id), start_ms, end_ms, segment_id=segment_id)


@router.put("/sessions/{session_id}/summaries/{summary_id}")
def put_summary(session_id: UUID, summary_id: UUID, payload: Summary, request: Request,
                db: Db, principal: DevicePrincipal):
    require_sync(request)
    if payload.summary_id != summary_id:
        raise APIError(422, "id_mismatch", "Body IDs must match the target summary.")
    row = owned_session(db, principal.owner_id, str(session_id))
    return store_summary(db, row, payload)


@router.get("/sessions/{session_id}/summaries")
def get_summaries(session_id: UUID, db: Db, principal: DevicePrincipal,
                  cursor: UUID | None = None, limit: PageLimit = 50):
    row = owned_session(db, principal.owner_id, str(session_id))
    allowed(row.policy_json, PolicyAction.REMOTE_SUMMARY)
    query = select(SummaryRow).where(SummaryRow.session_id == row.id).order_by(SummaryRow.id)
    if cursor:
        query = query.where(SummaryRow.id > str(cursor))
    results = list(db.scalars(query.limit(limit + 1)))
    return {"items": [item.payload for item in results[:limit]],
            "next_cursor": results[limit - 1].id if len(results) > limit else None}


@router.get("/sync/changes")
def changes(request: Request, db: Db, principal: DevicePrincipal,
            cursor: Annotated[int, Query(ge=0, le=2**63 - 1)] = 0, limit: PageLimit = 50):
    require_sync(request)
    page = list(db.execute(select(SyncChange, ArchiveSession).join(
        ArchiveSession, ArchiveSession.id == SyncChange.session_id,
    ).where(SyncChange.owner_id == principal.owner_id, SyncChange.cursor > cursor)
        .order_by(SyncChange.cursor).limit(limit + 1)))
    result = []
    for change, session in page[:limit]:
        if session.deleted_at is not None and change.kind != "tombstone":
            continue
        required = {"audio": "remote_audio_allowed", "transcript": "remote_transcript_allowed",
                    "summary": "remote_summary_allowed"}.get(change.kind)
        if required and not session.policy_json.get(required):
            continue
        entry = {"cursor": change.cursor, "kind": change.kind, "session_id": change.session_id,
                 "object_id": change.object_id, "version": change.version,
                 "created_at": timestamp(change.created_at), "etag": session.etag,
                 "current_revision_id": session.current_revision_id}
        if change.kind in {"session", "tombstone"}:
            entry["session"] = session_payload(session)
        result.append(entry)
    next_cursor = page[min(limit, len(page)) - 1][0].cursor if page else cursor
    return {"changes": result, "next_cursor": next_cursor, "has_more": len(page) > limit}
