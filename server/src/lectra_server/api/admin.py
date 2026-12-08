from typing import Annotated, Literal, get_args
from uuid import UUID

from fastapi import APIRouter, Query, Request, Response
from lectra_core import SCHEMA_VERSION, JobStatus
from pydantic import BaseModel, ConfigDict
from sqlalchemy import BigInteger, cast, func, select, tuple_

from ..auth import AdminPrincipal, Db, ManagementPrincipal, SCOPES, issue_token
from ..config import Settings
from ..errors import missing
from ..models import AccessToken, ArchiveSession, AudioObject, AuditLog, Device, JobRow, WorkerState, now_ms, timestamp
from ..services.archive import visible_sessions
from ..services.audit import log_action
from .jobs import configured_models

router = APIRouter(prefix="/v1", tags=["management"])


class TokenInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    audience: Literal["admin"] = "admin"


def registered_workers(owner_id: str):
    return select(WorkerState).join(AccessToken, WorkerState.id == AccessToken.id).where(
        WorkerState.owner_id == owner_id, AccessToken.owner_id == owner_id,
        AccessToken.revoked_at.is_(None), AccessToken.audience == "worker", AccessToken.scope == SCOPES["worker"],
    )


def worker_online(settings: Settings):
    return WorkerState.last_seen >= now_ms() - 2 * settings.lease_seconds * 1000


@router.get("/capabilities")
def capabilities(request: Request, db: Db, principal: ManagementPrincipal):
    settings = request.app.state.settings
    models = configured_models(settings)
    query = registered_workers(principal.owner_id).add_columns(worker_online(settings)).order_by(WorkerState.id)
    return {
        "api_version": "1.0", "schema_version": SCHEMA_VERSION,
        "features": {
            "sync": settings.sync_enabled, "remote_asr": settings.remote_asr_enabled,
            "remote_summarize": settings.remote_summarize_enabled, "search": settings.search_enabled,
            "mcp": settings.mcp_enabled, "drive_sync": settings.drive_sync_enabled,
        },
        "models": {"asr": models["asr"], "llm": models["summarize"], "embedding": models["embed"]},
        "workers": [
            {**row.capabilities, "worker_id": row.id, "last_heartbeat": timestamp(row.last_seen),
             "status": "online" if online else "offline"}
            for row, online in db.execute(query.limit(100))
        ],
        "limits": {"max_audio_chunk_bytes": settings.max_chunk_size},
    }


@router.post("/admin/tokens", status_code=201)
def create_admin_token(response: Response, db: Db, principal: AdminPrincipal, payload: TokenInput | None = None):
    audience = payload.audience if payload is not None else "admin"
    row, secret = issue_token(db, principal.owner_id, audience)
    log_action(db, principal, "admin_token.issue", target_id=row.id)
    response.headers["Cache-Control"] = "no-store"
    return {"token_id": row.id, "token": secret, "token_type": "bearer", "audience": row.audience, "scope": row.scope}


@router.get("/audit-logs")
def list_audit_logs(db: Db, principal: ManagementPrincipal, cursor: UUID | None = None,
                    limit: Annotated[int, Query(ge=1, le=100)] = 50):
    query = select(AuditLog).where(AuditLog.owner_id == principal.owner_id)
    if cursor is not None:
        previous = db.scalar(query.where(AuditLog.id == str(cursor)))
        if previous is None:
            raise missing()
        query = query.where(tuple_(AuditLog.created_at, AuditLog.id) < (previous.created_at, previous.id))
    rows = list(db.scalars(query.order_by(AuditLog.created_at.desc(), AuditLog.id.desc()).limit(limit + 1)))
    return {"items": [
        {"id": row.id, "timestamp": timestamp(row.created_at), "client": row.client_id, "tool_or_action": row.tool,
         "target_id": row.target_id if row.outcome == "allowed" else None,
         "result_count": row.result_count, "outcome": row.outcome}
        for row in rows[:limit]
    ], "next_cursor": rows[limit - 1].id if len(rows) > limit else None}


@router.get("/admin/stats")
def stats(request: Request, db: Db, principal: ManagementPrincipal):
    owner_id = principal.owner_id
    devices = select(func.count(Device.id)).where(Device.owner_id == owner_id)
    sessions = visible_sessions(owner_id).with_only_columns(func.count(ArchiveSession.id))
    jobs = select(JobRow.status, func.count()).where(JobRow.owner_id == owner_id).group_by(JobRow.status)
    audio_bytes = select(func.coalesce(func.sum(cast(AudioObject.metadata_json["bytes"].as_string(), BigInteger)), 0)).join(
        ArchiveSession, ArchiveSession.id == AudioObject.session_id,
    ).where(ArchiveSession.owner_id == owner_id)
    online = worker_online(request.app.state.settings).label("is_online")
    workers = registered_workers(owner_id).with_only_columns(online, func.count()).group_by("is_online")
    counts = dict(db.execute(workers).tuples().all())
    job_counts = dict(db.execute(jobs).tuples().all())
    return {
        "device_count": db.scalar(devices), "session_count": db.scalar(sessions),
        "job_counts": {status: job_counts.get(status, 0) for status in get_args(JobStatus)},
        "total_audio_bytes": int(db.scalar(audio_bytes)),
        "workers": {"total": sum(counts.values()), "online": counts.get(True, 0), "offline": counts.get(False, 0)},
    }
