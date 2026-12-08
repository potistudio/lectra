from bisect import bisect_left
from datetime import datetime
from heapq import nsmallest
from typing import Literal
from unicodedata import normalize
from uuid import UUID

from pydantic import BaseModel, Field
from sqlalchemy import and_, select
from sqlalchemy.orm import Session

from ..errors import APIError, missing
from ..models import ArchiveSession, EmbeddingRow, SegmentRow
from .archive import filters, visible_sessions
from .text import EMBEDDING, normalized


class SearchInput(BaseModel):
    query: str = Field(min_length=1, max_length=512)
    mode: Literal["fulltext", "semantic", "hybrid"] = "hybrid"
    course_id: UUID | None = None
    start: datetime | None = Field(default=None, alias="from")
    end: datetime | None = Field(default=None, alias="to")
    speaker_id: str | None = Field(default=None, max_length=128)
    limit: int = Field(default=50, ge=1, le=100)


def source(session: ArchiveSession, segment: SegmentRow) -> dict:
    reference = f"{session.id}/{segment.revision_id}/{segment.id}"
    url = f"/v1/sessions/{session.id}/transcripts/{segment.revision_id}?segment_id={segment.id}"
    return {
        "id": reference, "session_id": session.id, "revision_id": segment.revision_id,
        "segment_id": segment.id, "title": session.metadata_json["title"],
        "started_at": session.metadata_json["started_at"], "start_ms": segment.start_ms,
        "end_ms": segment.end_ms, "url": url,
    }


def transcript_scope(owner_id: str, *, mcp: bool = False):
    return visible_sessions(owner_id, mcp=mcp).where(
        ArchiveSession.policy_json["remote_transcript_allowed"].as_boolean().is_(True)
    )


def excerpt_for(segment: SegmentRow, needle: str) -> str:
    text = segment.text
    position = segment.search_text.find(needle)
    if position <= 0 or len(text) <= 300:
        return text[:300]

    # Decomposed lengths stay comparable even when a combining mark composes with the previous character.
    offset = len(normalize("NFKD", segment.search_text[:position]))
    match_start = bisect_left(range(len(text)), offset + 1,
                              key=lambda index: len(normalize("NFKD", normalized(text[:index + 1]))))
    begin = max(0, match_start - 70)
    return text[begin:begin + 300]


def search(db: Session, owner_id: str, params: SearchInput, *,
           mcp: bool = False, offset: int = 0, lookahead: bool = False) -> list[dict]:
    needle = normalized(params.query)
    if not needle:
        raise APIError(422, "empty_query", "Provide a non-empty search query.")
    exact = SegmentRow.search_text.contains(needle, autoescape=True)
    scope = filters(transcript_scope(owner_id, mcp=mcp), course_id=params.course_id,
                    start=params.start, end=params.end).subquery()
    query = select(ArchiveSession, SegmentRow, exact.label("is_match")).join(
        scope, ArchiveSession.id == scope.c.id,
    ).join(SegmentRow, and_(SegmentRow.session_id == scope.c.id,
                            SegmentRow.revision_id == scope.c.current_revision_id))
    if params.speaker_id:
        query = query.where(SegmentRow.speaker_id == params.speaker_id)
    page_size = params.limit + int(lookahead)
    if params.mode == "fulltext":
        query = query.where(exact)
        query = query.order_by(ArchiveSession.started_at.desc(), SegmentRow.start_ms, ArchiveSession.id, SegmentRow.id)
        query = query.offset(offset).limit(page_size)
        rows = ((session, segment, hit, None) for session, segment, hit in db.execute(query))
        query_vector = None
    else:
        query = query.add_columns(EmbeddingRow.vector).outerjoin(EmbeddingRow, and_(
            EmbeddingRow.session_id == SegmentRow.session_id,
            EmbeddingRow.revision_id == SegmentRow.revision_id,
            EmbeddingRow.segment_id == SegmentRow.id,
            EmbeddingRow.model_id == EMBEDDING.model_id,
        ))
        rows = db.execute(query.execution_options(yield_per=250))
        query_vector = EMBEDDING.embed([needle])[0]

    def ranked():
        for session, segment, hit, vector in rows:
            lexical = float(bool(hit))
            similarity = 0.0
            if query_vector is not None:
                vector = vector if vector is not None else EMBEDDING.embed([segment.search_text])[0]
                similarity = sum(a * b for a, b in zip(query_vector, vector, strict=True))
            if params.mode == "semantic":
                score = max(similarity, lexical) if len(needle) < 3 else similarity
            else:
                score = lexical + 0.5 * similarity
            if score <= 0:
                continue
            result = {**source(session, segment), "score": score}
            yield (-score, -session.started_at, segment.start_ms, result["id"]), result, segment

    if params.mode == "fulltext":
        matches = ranked()
    else:
        matches = nsmallest(offset + page_size, ranked(), key=lambda entry: entry[0])[offset:]
    return [{**item, "excerpt": excerpt_for(segment, needle)} for _, item, segment in matches]


def fetch(db: Session, owner_id: str, reference: str, *, mcp: bool = False) -> dict:
    try:
        session_id, revision_id, segment_id = [str(UUID(value)) for value in reference.split("/")]
    except ValueError as exc:
        raise missing() from exc
    session = db.scalar(transcript_scope(owner_id, mcp=mcp).where(ArchiveSession.id == session_id))
    if session is None:
        raise missing()
    segment = db.get(SegmentRow, (session_id, revision_id, segment_id))
    if segment is None:
        raise missing()
    return {**source(session, segment), "text": segment.text}
