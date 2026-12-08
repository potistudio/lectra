import math
from secrets import compare_digest, token_urlsafe
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Header, Query, Request
from lectra_core import JobStatus, PolicyAction, Summary, TranscriptRevision, compute_canonical_hash
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import func, select, tuple_

from ..auth import Db, DevicePrincipal, ManagementPrincipal, WorkerPrincipal, digest
from ..config import Settings
from ..errors import APIError, missing
from ..models import ArchiveSession, AudioObject, EmbeddingRow, JobRow, Revision, WorkerState, now_ms, timestamp
from ..services.archive import allowed, owned_session, read_revision, store_revision, store_summary
from ..services.text import EMBEDDING, SUMMARY_MODEL
from .audio import object_path, stream_audio

router = APIRouter(prefix="/v1", tags=["jobs"])
LeaseHeader = Annotated[str, Header(alias="X-Lectra-Lease", min_length=1, max_length=128)]


class JobOptions(BaseModel):
    language: str = Field(default="auto", min_length=1, max_length=32)
    mode: Literal["verbatim", "clean"] = "verbatim"
    provider: str = Field(default="local", min_length=1, max_length=128)
    template_id: str = Field(default="lecture_summary", min_length=1, max_length=120)
    custom_prompt: str | None = Field(default=None, max_length=4000)


class JobInput(BaseModel):
    session_id: UUID
    kind: Literal["asr", "summarize", "embed", "export_sync"]
    model_id: str | None = Field(default=None, min_length=1, max_length=128)
    input_revision_id: UUID | None = None
    options: JobOptions = Field(default_factory=JobOptions)
    priority: int | None = Field(default=None, ge=0, le=100)
    max_attempts: int = Field(default=5, ge=1, le=10)


class WorkerCapabilities(BaseModel):
    models: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(max_length=50)
    kinds: list[Literal["asr", "summarize", "embed"]] = Field(default_factory=lambda: ["asr", "summarize", "embed"])
    accelerator: Literal["cpu", "gpu"] = "cpu"
    runtimes: list[Annotated[str, Field(min_length=1, max_length=80)]] = Field(default_factory=list, max_length=20)
    memory_mb: int | None = Field(default=None, gt=0)
    max_parallel: int = Field(default=1, ge=1, le=16)


class Heartbeat(BaseModel):
    progress: float | None = Field(default=None, ge=0, le=1)


class Completion(BaseModel):
    result: dict


class Failure(BaseModel):
    code: Literal["temporary_failure", "invalid_input", "unsupported_model", "processing_failed"]
    retryable: bool = False


def configured_models(settings: Settings) -> dict[str, list[str]]:
    return {
        "asr": settings.asr_models if settings.remote_asr_enabled else [],
        "summarize": [SUMMARY_MODEL] if settings.remote_summarize_enabled else [],
        "embed": [EMBEDDING.model_id] if settings.search_enabled else [],
        "export_sync": [],
    }


def authorize_job(row: ArchiveSession, kind: str, options: dict, settings: Settings) -> None:
    if kind == "asr":
        allowed(row.policy_json, PolicyAction.REMOTE_AUDIO, enabled=settings.remote_asr_enabled)
    allowed(row.policy_json, PolicyAction.REMOTE_TRANSCRIPT)
    if kind == "summarize":
        allowed(row.policy_json, PolicyAction.REMOTE_SUMMARY, enabled=settings.remote_summarize_enabled)
    if kind == "embed" and not settings.search_enabled:
        raise APIError(403, "feature_disabled", "Embedding is disabled.")
    if kind == "summarize" and options["provider"] not in {"local", SUMMARY_MODEL}:
        allowed(row.policy_json, PolicyAction.CLOUD_AI)
        raise APIError(422, "provider_unavailable", "The requested provider is not configured.")
    if kind == "summarize" and options["custom_prompt"]:
        raise APIError(422, "prompt_unsupported", "This extractive model does not support custom prompts.")


def job_payload(job: JobRow) -> dict:
    value = {
        "job_id": job.id, "session_id": job.session_id, "kind": job.kind,
        "input_revision_id": job.input_revision_id, "model_id": job.model_id, "status": job.status,
        "attempts": job.attempts, "max_attempts": job.max_attempts, "progress": job.progress,
        "error": job.error, "result_ref": job.result_ref, "created_at": timestamp(job.created_at),
    }
    if job.status == "queued":
        value["queue_reason"] = "awaiting_compatible_worker"
        value["available_at"] = timestamp(job.available_at)
    return value


def owned_job(db: Db, owner_id: str, job_id: UUID) -> JobRow:
    job = db.get(JobRow, str(job_id))
    if job is None or job.owner_id != owner_id:
        raise missing()
    return job


@router.get("/jobs")
def list_jobs(db: Db, principal: ManagementPrincipal, status: JobStatus | None = None,
              session_id: UUID | None = None, cursor: UUID | None = None,
              limit: Annotated[int, Query(ge=1, le=100)] = 50):
    query = select(JobRow).where(JobRow.owner_id == principal.owner_id)
    if status is not None:
        query = query.where(JobRow.status == status)
    if session_id is not None:
        query = query.where(JobRow.session_id == str(session_id))
    if cursor is not None:
        previous = owned_job(db, principal.owner_id, cursor)
        query = query.where(tuple_(JobRow.created_at, JobRow.id) < (previous.created_at, previous.id))
    rows = list(db.scalars(query.order_by(JobRow.created_at.desc(), JobRow.id.desc()).limit(limit + 1)))
    return {"items": [job_payload(row) for row in rows[:limit]],
            "next_cursor": rows[limit - 1].id if len(rows) > limit else None}


@router.post("/jobs", status_code=202)
def create_job(payload: JobInput, request: Request, db: Db, principal: DevicePrincipal,
               idempotency_key: Annotated[str, Header(min_length=1, max_length=256)]):
    input_hash = compute_canonical_hash(payload)
    previous = db.scalar(select(JobRow).where(
        JobRow.owner_id == principal.owner_id, JobRow.idempotency_key == idempotency_key,
    ))
    if previous:
        if previous.input_hash != input_hash:
            raise APIError(409, "idempotency_conflict", "This key already refers to different input.")
        return job_payload(previous)
    row = owned_session(db, principal.owner_id, str(payload.session_id))
    settings = request.app.state.settings
    models = configured_models(settings)[payload.kind]
    model = payload.model_id or next(iter(models), None)
    if model not in models:
        raise APIError(422, "model_unavailable", "The requested model or job kind is not configured.")
    options = payload.options.model_dump()
    authorize_job(row, payload.kind, options, settings)

    revision_id = str(payload.input_revision_id) if payload.input_revision_id else row.current_revision_id
    if revision_id and db.get(Revision, (row.id, revision_id)) is None:
        raise APIError(422, "missing_assets", "The input revision does not belong to this session.")
    manifest = []
    if payload.kind == "asr":
        chunks = list(db.scalars(select(AudioObject).where(AudioObject.session_id == row.id)))
        if not chunks or any(not object_path(settings.audio_storage_dir, row.id, item.id).is_file()
                             for item in chunks):
            raise APIError(422, "missing_assets", "The uploaded audio chunks are missing.")
        manifest = sorted((item.metadata_json for item in chunks),
                          key=lambda item: (item["start_ms"], item["track_id"], item["chunk_id"]))
    elif not revision_id:
        raise APIError(422, "missing_assets", "An input transcript revision is required.")

    job = JobRow(owner_id=principal.owner_id, session_id=row.id, kind=payload.kind, model_id=model,
                 input_revision_id=revision_id, options=options, audio_manifest=manifest,
                 idempotency_key=idempotency_key, input_hash=input_hash, max_attempts=payload.max_attempts,
                 priority=payload.priority if payload.priority is not None else (50 if payload.kind == "asr" else 25))
    db.add(job)
    db.flush()
    return job_payload(job)


@router.get("/jobs/{job_id}")
def get_job(job_id: UUID, db: Db, principal: DevicePrincipal):
    return job_payload(owned_job(db, principal.owner_id, job_id))


def release(job: JobRow) -> None:
    job.lease_token = None
    job.lease_expires_at = None
    job.worker_id = None


@router.post("/jobs/{job_id}/cancel")
def cancel_job(job_id: UUID, db: Db, principal: DevicePrincipal):
    job = owned_job(db, principal.owner_id, job_id)
    if job.status in {"queued", "running"}:
        job.status = "cancelled"
        release(job)
    elif job.status != "cancelled":
        raise APIError(409, "job_finished", "This job has already finished.")
    return job_payload(job)


def expire_leases(db: Db, owner_id: str, now: int) -> None:
    expired = db.scalars(select(JobRow).where(
        JobRow.owner_id == owner_id, JobRow.status == "running", JobRow.lease_expires_at <= now,
    ))
    for job in expired:
        job.status = "queued" if job.attempts < job.max_attempts else "failed"
        job.progress = None
        job.error = "lease_expired"
        job.available_at = now
        release(job)
    db.flush()


@router.post("/workers/claim")
def claim(payload: WorkerCapabilities, request: Request, db: Db, principal: WorkerPrincipal):
    settings = request.app.state.settings
    now = now_ms()
    worker = db.get(WorkerState, principal.client_id)
    if worker is None:
        worker = WorkerState(id=principal.client_id, owner_id=principal.owner_id)
        db.add(worker)
    worker.capabilities = payload.model_dump(mode="json")
    worker.last_seen = now
    expire_leases(db, principal.owner_id, now)
    running = db.scalar(select(func.count()).select_from(JobRow).where(
        JobRow.worker_id == principal.client_id, JobRow.status == "running",
    ))
    if running >= payload.max_parallel:
        return {"job": None}
    candidates = db.execute(select(JobRow, ArchiveSession).join(
        ArchiveSession, ArchiveSession.id == JobRow.session_id,
    ).where(
        JobRow.owner_id == principal.owner_id, JobRow.status == "queued", JobRow.available_at <= now,
        JobRow.kind.in_(payload.kinds), JobRow.model_id.in_(payload.models),
    ).order_by(JobRow.priority.desc(), JobRow.created_at, JobRow.id))
    for job, row in candidates:
        try:
            if row.deleted_at is not None:
                raise missing()
            authorize_job(row, job.kind, job.options, settings)
        except APIError:
            job.status = "cancelled"
            job.error = "policy_denied"
            continue
        token = token_urlsafe(32)
        job.status = "running"
        job.worker_id = principal.client_id
        job.lease_token = digest(token)
        job.lease_expires_at = now + settings.lease_seconds * 1000
        job.attempts += 1
        job.progress = 0
        job.error = None
        base = f"/v1/workers/jobs/{job.id}"
        return {"job": {**job_payload(job), "lease_token": token, "lease_expires_at": timestamp(job.lease_expires_at),
                        "lease_seconds": settings.lease_seconds, "options": job.options,
                        "audio_chunks": [{**item, "url": f"{base}/audio/{item['chunk_id']}"}
                                         for item in job.audio_manifest],
                        "revision_url": f"{base}/transcript" if job.kind != "asr" else None}}
    return {"job": None}


def active_job(job_id: UUID, lease: str, request: Request, db: Db, principal: WorkerPrincipal,
               *, completion_hash: str | None = None) -> tuple[JobRow, ArchiveSession | None]:
    job = owned_job(db, principal.owner_id, job_id)
    member = job.worker_id == principal.client_id and job.lease_token and compare_digest(job.lease_token, digest(lease))
    if member and completion_hash is not None and job.status == "succeeded" and job.result_hash == completion_hash:
        return job, None
    if not member or job.status != "running" or job.lease_expires_at is None or job.lease_expires_at <= now_ms():
        raise APIError(409, "stale_lease", "The worker lease is invalid or expired.")
    row = owned_session(db, principal.owner_id, job.session_id)
    authorize_job(row, job.kind, job.options, request.app.state.settings)
    return job, row


@router.post("/workers/jobs/{job_id}/heartbeat")
def heartbeat(job_id: UUID, payload: Heartbeat, request: Request, db: Db, principal: WorkerPrincipal,
              lease: LeaseHeader):
    job, _ = active_job(job_id, lease, request, db, principal)
    job.lease_expires_at = now_ms() + request.app.state.settings.lease_seconds * 1000
    if payload.progress is not None:
        job.progress = max(payload.progress, job.progress or 0)
    worker = db.get(WorkerState, principal.client_id)
    worker.last_seen = now_ms()
    return {"job_id": job.id, "lease_expires_at": timestamp(job.lease_expires_at), "progress": job.progress}


@router.get("/workers/jobs/{job_id}/audio/{chunk_id}")
def job_audio(job_id: UUID, chunk_id: UUID, request: Request, db: Db, principal: WorkerPrincipal,
              lease: LeaseHeader):
    job, _ = active_job(job_id, lease, request, db, principal)
    if not any(item["chunk_id"] == str(chunk_id) for item in job.audio_manifest):
        raise missing()
    item = db.get(AudioObject, (job.session_id, str(chunk_id)))
    if item is None:
        raise missing()
    return stream_audio(request.app.state.settings.audio_storage_dir, item, None)


@router.get("/workers/jobs/{job_id}/transcript")
def job_transcript(job_id: UUID, request: Request, db: Db, principal: WorkerPrincipal, lease: LeaseHeader):
    job, _ = active_job(job_id, lease, request, db, principal)
    if job.kind == "asr" or job.input_revision_id is None:
        raise missing()
    return read_revision(db, job.session_id, job.input_revision_id)


def store_embeddings(db: Db, job: JobRow, result: dict) -> str:
    revision = read_revision(db, job.session_id, job.input_revision_id)
    expected = {item["segment_id"] for item in revision["segments"]}
    vectors = result.get("vectors")
    if not isinstance(vectors, dict) or set(vectors) != expected:
        raise APIError(422, "invalid_result", "Embeddings must cover exactly the input revision's segments.")
    for segment_id, vector in vectors.items():
        if (not isinstance(vector, list) or len(vector) != EMBEDDING.dimensions
                or any(type(value) not in {int, float} or not -1 <= value <= 1 for value in vector)
                or not math.isclose(sum(value * value for value in vector), 1, abs_tol=1e-5)
                and any(vector)):
            raise APIError(422, "invalid_result", "Embedding vectors must match the configured model.")
        db.merge(EmbeddingRow(session_id=job.session_id, revision_id=job.input_revision_id, segment_id=segment_id,
                              model_id=job.model_id, vector=vector))
    return job.input_revision_id


@router.post("/workers/jobs/{job_id}/complete")
def complete(job_id: UUID, payload: Completion, request: Request, db: Db, principal: WorkerPrincipal,
             lease: LeaseHeader):
    content_hash = compute_canonical_hash(payload.result)
    job, row = active_job(job_id, lease, request, db, principal, completion_hash=content_hash)
    if row is None:
        return job_payload(job)
    try:
        if job.kind == "asr":
            revision = TranscriptRevision.model_validate(payload.result)
            parent_id = str(revision.parent_revision_id) if revision.parent_revision_id else None
            if parent_id != job.input_revision_id or revision.origin not in {"asr", "clean_asr"}:
                raise APIError(422, "invalid_result", "The transcript must branch from the queued input.")
            if revision.model_id != job.model_id or revision.transcript_mode != job.options["mode"]:
                raise APIError(422, "invalid_result", "The transcript model and mode must match the job.")
            job.result_ref = store_revision(db, row, revision)["revision_id"]
        elif job.kind == "summarize":
            summary = Summary.model_validate(payload.result)
            if str(summary.revision_id) != job.input_revision_id or summary.model_id != job.model_id:
                raise APIError(422, "invalid_result", "The summary revision and model must match the job.")
            if summary.template_id != job.options["template_id"] or summary.provider not in {"local", SUMMARY_MODEL}:
                raise APIError(422, "invalid_result", "The summary provider and template must match the job.")
            job.result_ref = store_summary(db, row, summary)["summary_id"]
        elif job.kind == "embed":
            job.result_ref = store_embeddings(db, job, payload.result)
    except ValidationError as exc:
        raise APIError(422, "invalid_result", "The result does not match the job schema.") from exc
    job.status = "succeeded"
    job.progress = 1
    job.result_hash = content_hash
    job.lease_expires_at = None
    return job_payload(job)


@router.post("/workers/jobs/{job_id}/fail")
def fail(job_id: UUID, payload: Failure, request: Request, db: Db, principal: WorkerPrincipal, lease: LeaseHeader):
    job, _ = active_job(job_id, lease, request, db, principal)
    job.error = payload.code
    job.progress = None
    if payload.retryable and payload.code == "temporary_failure" and job.attempts < job.max_attempts:
        job.status = "queued"
        job.available_at = now_ms() + min(30 * 2 ** (job.attempts - 1), 1800) * 1000
    else:
        job.status = "failed"
    release(job)
    return job_payload(job)
