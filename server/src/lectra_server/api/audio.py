import hashlib
import os
import re
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import StreamingResponse
from lectra_core import AudioChunk, PolicyAction, compute_canonical_hash
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from ..auth import Db, DevicePrincipal, authorize, bearer, request_secret
from ..db import session_scope
from ..errors import APIError, missing
from ..models import AudioObject
from ..services.archive import allowed, log_change, owned_session
from .sessions import require_sync

router = APIRouter(prefix="/v1/sessions", tags=["audio"])
AUDIO_TYPE = re.compile(r"audio/[a-zA-Z0-9.+_-]+")


def object_path(root: Path, session_id: str, chunk_id: str) -> Path:
    return root / str(UUID(session_id)) / str(UUID(chunk_id))


def authorize_upload(request: Request, metadata: AudioChunk, temporary: Path | None = None) -> dict | None:
    with session_scope(request.app.state.sessions, write=temporary is not None) as db:
        principal = authorize(db, request_secret(request), "device", write=temporary is not None)
        sid, cid = str(metadata.session_id), str(metadata.chunk_id)
        row = owned_session(db, principal.owner_id, sid)
        allowed(row.policy_json, PolicyAction.REMOTE_AUDIO)
        if temporary is None:
            return None
        content_hash = compute_canonical_hash(metadata)
        path = object_path(request.app.state.settings.audio_storage_dir, sid, cid)
        existing = db.get(AudioObject, (sid, cid))
        if existing:
            if existing.content_hash != content_hash:
                raise APIError(409, "immutable_conflict", "This audio chunk ID already has different content.")
            if not path.exists():
                publish_audio(temporary, path)
            return existing.metadata_json
        publish_audio(temporary, path)
        value = metadata.model_dump(mode="json")
        db.add(AudioObject(session_id=sid, id=cid, content_hash=content_hash, metadata_json=value))
        log_change(db, row, "audio", cid)
        return value


def publish_audio(temporary: Path, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    os.replace(temporary, path)
    if os.name == "posix":
        for directory in (path.parent, path.parent.parent):
            with directory_fd(directory) as fd:
                os.fsync(fd)


@contextmanager
def directory_fd(path: Path):
    fd = os.open(path, os.O_RDONLY)
    try:
        yield fd
    finally:
        os.close(fd)


@router.put("/{session_id}/audio/{chunk_id}", dependencies=[Depends(bearer)], openapi_extra={
    "requestBody": {"required": True, "content": {"audio/*": {"schema": {"type": "string", "format": "binary"}}}},
})
async def upload_audio(session_id: UUID, chunk_id: UUID, request: Request,
                       x_lectra_audio_metadata: Annotated[str, Header()]):
    require_sync(request)
    try:
        metadata = AudioChunk.model_validate_json(x_lectra_audio_metadata)
    except ValidationError as exc:
        raise APIError(422, "invalid_audio_metadata", "Invalid audio metadata.") from exc
    if metadata.chunk_id != chunk_id or metadata.session_id != session_id:
        raise APIError(422, "id_mismatch", "Body IDs must match the target chunk.")
    mime = request.headers.get("content-type", "").lower()
    if mime != metadata.mime_type or not AUDIO_TYPE.fullmatch(mime):
        raise APIError(415, "unsupported_media_type", "Content-Type must match the audio metadata.")
    settings = request.app.state.settings
    if metadata.bytes > settings.max_chunk_size:
        raise APIError(413, "chunk_too_large", "The chunk exceeds the upload limit.")
    if metadata.bytes == 0:
        raise APIError(422, "invalid_audio_size", "Audio chunks cannot be empty.")
    await run_in_threadpool(authorize_upload, request, metadata)
    incoming = settings.audio_storage_dir / ".incoming"
    await run_in_threadpool(incoming.mkdir, parents=True, exist_ok=True)
    file = await run_in_threadpool(NamedTemporaryFile, dir=incoming, delete=False)
    temporary = Path(file.name)
    digest = hashlib.sha256()
    size = 0
    try:
        async for part in request.stream():
            size += len(part)
            if size > settings.max_chunk_size:
                raise APIError(413, "chunk_too_large", "The chunk exceeds the upload limit.")
            if size > metadata.bytes:
                raise APIError(422, "invalid_audio_size", "The chunk size differs from its metadata.")
            digest.update(part)
            await run_in_threadpool(file.write, part)
        if size != metadata.bytes or digest.hexdigest() != metadata.sha256:
            raise APIError(422, "checksum_mismatch", "The audio size or SHA-256 does not match.")
        await run_in_threadpool(file.flush)
        await run_in_threadpool(os.fsync, file.fileno())
        await run_in_threadpool(file.close)
        return await run_in_threadpool(authorize_upload, request, metadata, temporary)
    finally:
        file.close()
        temporary.unlink(missing_ok=True)


def stream_audio(root: Path, item: AudioObject, range_value: str | None) -> StreamingResponse:
    path = object_path(root, item.session_id, item.id)
    if not path.is_file():
        raise missing()
    size = item.metadata_json["bytes"]
    headers = {"Accept-Ranges": "bytes", "ETag": '"' + item.metadata_json["sha256"] + '"',
               "Cache-Control": "private, no-store"}
    start, end = 0, size - 1
    if range_value:
        match = re.fullmatch(r"bytes=(\d{0,19})-(\d{0,19})", range_value)
        if match and match[1]:
            start = int(match[1])
            end = min(end, int(match[2])) if match[2] else end
        elif match and match[2] and int(match[2]) > 0:
            start = max(0, size - int(match[2]))
        else:
            start = size
        if start > end:
            raise APIError(416, "invalid_range", "The requested byte range is unsatisfiable.",
                           headers={"Content-Range": f"bytes */{size}", "Accept-Ranges": "bytes"})
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    headers["Content-Length"] = str(end - start + 1)

    def content():
        with path.open("rb") as source:
            source.seek(start)
            remaining = end - start + 1
            while remaining:
                part = source.read(min(remaining, 64 * 1024))
                if not part:
                    raise IOError("Audio object ended before its stored size")
                remaining -= len(part)
                yield part

    return StreamingResponse(content(), status_code=206 if range_value else 200,
                             media_type=item.metadata_json["mime_type"], headers=headers)


@router.get("/{session_id}/audio/{chunk_id}")
def get_audio(session_id: UUID, chunk_id: UUID, request: Request, db: Db, principal: DevicePrincipal,
              range_value: Annotated[str | None, Header(alias="Range")] = None):
    row = owned_session(db, principal.owner_id, str(session_id))
    allowed(row.policy_json, PolicyAction.REMOTE_AUDIO)
    item = db.get(AudioObject, (row.id, str(chunk_id)))
    if item is None:
        raise missing()
    return stream_audio(request.app.state.settings.audio_storage_dir, item, range_value)
