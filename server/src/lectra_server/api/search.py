from fastapi import APIRouter, Request
from pydantic import Field

from ..auth import Db, DevicePrincipal, ManagementPrincipal
from ..errors import APIError
from ..services import search as service

router = APIRouter(prefix="/v1", tags=["search"])


class AskInput(service.SearchInput):
    limit: int = Field(default=5, ge=1, le=20)
    provider: str = Field(default="local", min_length=1, max_length=80)


def require_search(request: Request) -> None:
    if not request.app.state.settings.search_enabled:
        raise APIError(403, "feature_disabled", "Search is disabled.")


@router.post("/search")
def search(payload: service.SearchInput, request: Request, db: Db, principal: ManagementPrincipal):
    require_search(request)
    return {"results": service.search(db, principal.owner_id, payload)}


@router.post("/ask")
def ask(payload: AskInput, request: Request, db: Db, principal: DevicePrincipal):
    require_search(request)
    if payload.provider != "local":
        raise APIError(403, "provider_disabled", "Only local answer generation is enabled.")
    found = service.search(db, principal.owner_id, payload)
    # Results and citations are produced by the same scoped segment query.
    citations = [{key: value for key, value in item.items() if key != "score"} for item in found]
    answer = "\n".join(f"- {item['excerpt']} [{i}]" for i, item in enumerate(citations, start=1))
    return {"answer": answer or "関連する発言が見つかりませんでした。", "citations": citations, "provider": "local"}
