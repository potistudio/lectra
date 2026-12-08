import itertools
import json
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Body, Depends, Request, Response
from pydantic import BaseModel, Field, StrictInt, ValidationError
from sqlalchemy import func, select

from ..auth import Db, authorize, bearer, request_secret
from ..errors import APIError, missing
from ..models import ArchiveSession, AudioObject, AuditLog, Course, Revision, SegmentRow, SummaryRow
from ..services import search as search_service
from ..services.archive import filters, segments_query, time_slice, visible_sessions

router = APIRouter(tags=["mcp"])
PROTOCOLS = ("2025-06-18", "2025-03-26")
MAX_RESPONSE_CHARS = 20_000


class Page(BaseModel):
    limit: int = Field(default=20, ge=1, le=50)
    cursor: int = Field(default=0, ge=0, le=2**31 - 1)


class FilteredPage(Page):
    course_id: UUID | None = None
    start: datetime | None = Field(default=None, alias="from")
    end: datetime | None = Field(default=None, alias="to")


class SearchTool(search_service.SearchInput):
    cursor: int = Field(default=0, ge=0, le=10_000)
    limit: int = Field(default=20, ge=1, le=50)


class FetchTool(BaseModel):
    id: str = Field(min_length=1, max_length=110)


class RecordingTool(BaseModel):
    session_id: UUID


class TranscriptTool(Page, RecordingTool):
    revision_id: UUID | None = None
    start_ms: int | None = Field(default=None, ge=0)
    end_ms: int | None = Field(default=None, ge=0)


class SummaryTool(Page, RecordingTool):
    summary_id: UUID | None = None


TOOLS = {
    "search": (SearchTool, "Search utterances in published sessions."),
    "fetch": (FetchTool, "Read the utterance at a stable search reference."),
    "list_courses": (Page, "List courses with published sessions."),
    "list_sessions": (FilteredPage, "List published session metadata."),
    "get_transcript": (TranscriptTool, "Read published transcript utterances."),
    "get_summary": (SummaryTool, "Read published summaries and verified citations."),
    "get_assignments": (FilteredPage, "List extracted assignments with their sources."),
    "get_recording_metadata": (RecordingTool, "Read the published recording metadata."),
}


def packed(value: dict) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def fits_result(value: dict) -> bool:
    # Leave room for the JSON-RPC envelope and the request ID.
    return len(packed({"text": packed(value)})) <= MAX_RESPONSE_CHARS - 900


def page_results(key: str, rows, page: Page, *, fixed: dict | None = None) -> tuple[dict, int]:
    items = []
    result = {**(fixed or {}), key: items, "next_cursor": None}
    for item in rows:
        if len(items) >= page.limit:
            result["next_cursor"] = page.cursor + len(items)
            break
        items.append(item)
        with_cursor = {**result, "next_cursor": page.cursor + len(items)}
        if not fits_result(with_cursor):
            items.pop()
            if not items:
                raise APIError(422, "response_too_large", "Request a narrower range.")
            result["next_cursor"] = page.cursor + len(items)
            break
    return result, len(items)


def recording(row: ArchiveSession, *, has_audio: bool) -> dict:
    return {"session_id": row.id, "title": row.metadata_json["title"], "course_id": row.course_id,
            "started_at": row.metadata_json["started_at"], "duration_ms": row.metadata_json["duration_ms"],
            "has_audio": has_audio, "url": f"/v1/sessions/{row.id}"}


def truncate(text: str, limit: int) -> str:
    # Bound serialized size even for strings containing JSON escape characters.
    prefix = text[:limit]
    if len(json.dumps(prefix, ensure_ascii=False)) <= limit:
        return prefix
    low, high = 0, len(prefix)
    while low < high:
        middle = (low + high + 1) // 2
        if len(json.dumps(prefix[:middle], ensure_ascii=False)) <= limit:
            low = middle
        else:
            high = middle - 1
    return prefix[:low]


def public_summary(row: SummaryRow) -> dict:
    summary = row.payload
    markdown = truncate(summary["markdown"], 9_000)
    return {"summary_id": row.id, "revision_id": row.revision_id, "created_at": summary["created_at"],
            "markdown": markdown, "citations": summary["citations"][:40],
            "truncated": markdown != summary["markdown"] or len(summary["citations"]) > 40}


def run_tool(db: Db, owner: str, name: str, args: BaseModel, *, search_enabled: bool) -> tuple[dict, int]:
    scope = visible_sessions(owner, mcp=True)
    if name == "search":
        if not search_enabled:
            raise APIError(403, "feature_disabled", "Search is disabled.")
        results = search_service.search(db, owner, args, mcp=True, offset=args.cursor, lookahead=True)
        return page_results("results", results, Page(limit=args.limit, cursor=args.cursor))
    if name == "fetch":
        item = search_service.fetch(db, owner, args.id, mcp=True)
        text = truncate(item["text"], 12_000)
        return {**item, "text": text, "truncated": text != item["text"]}, 1
    if name == "list_courses":
        sessions = scope.with_only_columns(ArchiveSession.course_id).subquery()
        query = select(Course.id, Course.title, func.count(sessions.c.course_id)).join(
            sessions, Course.id == sessions.c.course_id,
        ).where(Course.owner_id == owner).group_by(Course.id, Course.title).order_by(Course.id)
        courses = db.execute(query.offset(args.cursor).limit(args.limit + 1))
        return page_results("courses", ({"course_id": cid, "title": title, "session_count": count}
                                        for cid, title, count in courses), args)
    if name in {"list_sessions", "get_assignments"}:
        scope = filters(scope, course_id=args.course_id, start=args.start, end=args.end)
        if name == "list_sessions":
            permitted_audio = select(AudioObject.id).where(AudioObject.session_id == ArchiveSession.id).exists()
            query = scope.add_columns(permitted_audio).order_by(ArchiveSession.id)
            rows = db.execute(query.offset(args.cursor).limit(args.limit + 1))
            return page_results("sessions", (recording(row, has_audio=audio and
                                row.policy_json.get("remote_audio_allowed", False)) for row, audio in rows), args)
        scope = scope.where(ArchiveSession.policy_json["remote_summary_allowed"].as_boolean().is_(True))
        sessions = scope.with_only_columns(ArchiveSession.id).subquery()
        rows = db.scalars(select(SummaryRow).join(sessions, SummaryRow.session_id == sessions.c.id)
                          .order_by(SummaryRow.session_id, SummaryRow.id).execution_options(yield_per=100))

        def assignments():
            items = (
                {**item, "text": truncate(item["text"], 4_000), "session_id": row.session_id,
                 "summary_id": row.id, "citation": next(c for c in row.payload["citations"]
                                                        if c["segment_id"] == item["segment_id"])}
                for row in rows for item in row.payload.get("assignments", [])
            )
            return itertools.islice(items, args.cursor, args.cursor + args.limit + 1)

        return page_results("assignments", assignments(), args)

    row = db.scalar(scope.where(ArchiveSession.id == str(args.session_id)))
    if row is None:
        raise missing()
    if name == "get_recording_metadata":
        audio = row.policy_json.get("remote_audio_allowed", False) and db.scalar(
            select(AudioObject.id).where(AudioObject.session_id == row.id).limit(1)
        ) is not None
        return recording(row, has_audio=audio), 1
    if name == "get_transcript":
        if not row.policy_json.get("remote_transcript_allowed"):
            raise missing()
        rid = str(args.revision_id) if args.revision_id else row.current_revision_id
        revision = db.get(Revision, (row.id, rid)) if rid else None
        if revision is None:
            raise missing()
        query = time_slice(segments_query(row.id, rid), args.start_ms, args.end_ms)
        segments = db.scalars(query.offset(args.cursor).limit(args.limit + 1))
        def public_segments():
            for segment in segments:
                text = truncate(segment.text, 9_000)
                yield {**search_service.source(row, segment), "text": text, "truncated": text != segment.text,
                       "speaker_id": truncate(segment.speaker_id, 500) if segment.speaker_id else None}

        return page_results("segments", public_segments(), args, fixed={"session_id": row.id, "revision_id": rid})
    if not row.policy_json.get("remote_summary_allowed"):
        raise missing()
    query = select(SummaryRow).where(SummaryRow.session_id == row.id).order_by(SummaryRow.id)
    if args.summary_id:
        query = query.where(SummaryRow.id == str(args.summary_id))
        if db.get(SummaryRow, (row.id, str(args.summary_id))) is None:
            raise missing()
    rows = db.scalars(query.offset(args.cursor).limit(args.limit + 1))
    return page_results("summaries", (public_summary(row) for row in rows), args)


class RpcRequest(BaseModel):
    jsonrpc: Literal["2.0"]
    method: str = Field(min_length=1, max_length=120)
    id: Annotated[str, Field(max_length=128)] | StrictInt | None = None
    params: dict = Field(default_factory=dict)


def rpc_error(request_id, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


@router.post("/mcp", dependencies=[Depends(bearer)])
def mcp(request: Request, body: Annotated[object, Body()], db: Db):
    settings = request.app.state.settings
    if not settings.mcp_enabled:
        raise missing()
    origin = request.headers.get("origin")
    if origin and origin not in settings.cors_origins:
        raise APIError(403, "origin_denied", "The request origin is not allowed.")
    protocol = request.headers.get("MCP-Protocol-Version")
    if protocol is not None and protocol not in PROTOCOLS:
        raise APIError(400, "unsupported_protocol", "The MCP protocol version is unsupported.")
    principal = authorize(db, request_secret(request), "mcp", write=True)
    try:
        call = RpcRequest.model_validate(body)
    except ValidationError:
        return rpc_error(None, -32600, "Invalid Request")
    response = {"jsonrpc": "2.0", "id": call.id}
    if call.method.startswith("notifications/") or ("id" not in body and call.method != "initialize"):
        return Response(status_code=202)
    if call.method == "initialize":
        version = call.params.get("protocolVersion")
        return {**response, "result": {"protocolVersion": version if version in PROTOCOLS else PROTOCOLS[0],
                                        "capabilities": {"tools": {"listChanged": False}},
                                        "serverInfo": {"name": "lectra", "version": "0.1.0"}}}
    if call.method == "ping":
        return {**response, "result": {}}
    if call.method == "tools/list":
        return {**response, "result": {"tools": [
            {"name": name, "description": description, "inputSchema": model.model_json_schema(),
             "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}}
            for name, (model, description) in TOOLS.items()
        ]}}
    if call.method != "tools/call":
        return rpc_error(call.id, -32601, "Method not found")
    name = call.params.get("name")
    if not isinstance(name, str) or name not in TOOLS:
        return rpc_error(call.id, -32602, "Unknown tool")
    count = 0
    target = None
    is_error = False
    try:
        args = TOOLS[name][0].model_validate(call.params.get("arguments", {}))
        if isinstance(args, RecordingTool):
            target = str(args.session_id)
        elif isinstance(args, FetchTool):
            target = str(UUID(args.id.partition("/")[0]))
        result, count = run_tool(db, principal.owner_id, name, args, search_enabled=settings.search_enabled)
        if not fits_result(result):
            raise APIError(422, "response_too_large", "Request a narrower range.")
    except (ValidationError, ValueError):
        result, is_error = {"error": "Invalid tool arguments."}, True
    except APIError as exc:
        result, is_error = {"error": exc.detail}, True
    db.add(AuditLog(owner_id=principal.owner_id, client_id=principal.client_id,
                    tool=name, target_id=target, result_count=count))
    return {**response, "result": {"content": [{"type": "text", "text": packed(result)}], "isError": is_error}}
