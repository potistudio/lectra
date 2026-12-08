from dataclasses import dataclass
from hashlib import sha256
from ipaddress import ip_address
from secrets import compare_digest, token_urlsafe
from typing import Annotated

from fastapi import Depends, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.orm import Session

from .db import database
from .errors import APIError
from .models import AccessToken, Device, User

BOOTSTRAP_OWNER_ID = "00000000-0000-4000-8000-000000000001"
SCOPES = {"worker": "jobs:worker", "mcp": "archive:read"}
PREFIXES = {"worker": "lct_worker_", "mcp": "lct_mcp_"}
Db = Annotated[Session, Depends(database, scope="function")]
bearer = HTTPBearer(auto_error=False)
BearerCredentials = Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)]


@dataclass(frozen=True)
class Principal:
    owner_id: str
    client_id: str
    audience: str


def digest(value: str) -> str:
    return sha256(value.encode()).hexdigest()


def invalid_token() -> APIError:
    return APIError(401, "unauthorized", "Valid credentials are required.",
                    headers={"WWW-Authenticate": "Bearer"})


def issue_token(db: Session, owner_id: str, audience: str) -> tuple[AccessToken, str]:
    secret = PREFIXES[audience] + token_urlsafe(32)
    token = AccessToken(owner_id=owner_id, audience=audience, scope=SCOPES[audience], token_hash=digest(secret))
    db.add(token)
    db.flush()
    return token, secret


def lock_owner(db: Session, owner_id: str) -> None:
    # The owner lock serializes writes and preserves sync-log allocation order at commit.
    db.execute(select(User.id).where(User.id == owner_id).with_for_update()).one()


def authorize(db: Session, secret: str | None, audience: str, *, write: bool = False) -> Principal:
    if not secret:
        raise invalid_token()
    token_hash = digest(secret)
    if audience == "device":
        model_query = select(Device).where(Device.token_hash == token_hash, Device.revoked_at.is_(None))
    else:
        model_query = select(AccessToken).where(
            AccessToken.token_hash == token_hash, AccessToken.revoked_at.is_(None),
            AccessToken.audience == audience, AccessToken.scope == SCOPES[audience],
        )
    row = db.scalar(model_query)
    if row is None:
        raise invalid_token()
    if write:
        lock_owner(db, row.owner_id)
        row = db.scalar(model_query.execution_options(populate_existing=True))
        if row is None:
            raise invalid_token()
    return Principal(row.owner_id, row.id, audience)


def request_secret(request: Request) -> str | None:
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    return token if scheme.lower() == "bearer" else None


def device_auth(request: Request, db: Db,
                credentials: BearerCredentials) -> Principal:
    write = request.method != "GET" and request.url.path not in {"/v1/search", "/v1/ask"}
    return authorize(db, credentials.credentials if credentials else None, "device", write=write)


def worker_auth(request: Request, db: Db,
                credentials: BearerCredentials) -> Principal:
    return authorize(db, credentials.credentials if credentials else None, "worker", write=request.method != "GET")


def ensure_bootstrap_owner(db: Session) -> str:
    # Use a portable upsert so two first-time setup calls can safely race.
    if db.bind.dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert
    else:
        from sqlalchemy.dialects.sqlite import insert
    db.execute(insert(User).values(id=BOOTSTRAP_OWNER_ID, name="Local owner").on_conflict_do_nothing(
        index_elements=[User.id]
    ))
    lock_owner(db, BOOTSTRAP_OWNER_ID)
    return BOOTSTRAP_OWNER_ID


def pairing_owner(request: Request, db: Session) -> str:
    secret = request_secret(request)
    configured = request.app.state.settings.admin_bootstrap_token
    if secret and configured and compare_digest(secret.encode(), configured.get_secret_value().encode()):
        try:
            loopback = request.client is not None and ip_address(request.client.host).is_loopback
        except ValueError:
            loopback = False
        if not loopback:
            raise invalid_token()
        return ensure_bootstrap_owner(db)
    return authorize(db, secret, "device", write=True).owner_id


DevicePrincipal = Annotated[Principal, Depends(device_auth)]
WorkerPrincipal = Annotated[Principal, Depends(worker_auth)]
