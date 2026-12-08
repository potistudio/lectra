from secrets import token_urlsafe
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select, update

from ..auth import Db, ManagementPrincipal, digest
from ..config import Settings
from ..errors import APIError, missing
from ..models import Device, PairingCode, now_ms, timestamp
from ..services.audit import log_action

router = APIRouter(prefix="/v1/devices", tags=["devices"])


class PairingRequest(BaseModel):
    code: str = Field(min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=120)
    device_id: UUID | None = None
    platform: Literal["macos", "windows", "linux"] | None = None


def mint_code(db: Db, owner_id: str, settings: Settings) -> dict:
    code = token_urlsafe(18)
    expires = now_ms() + settings.pairing_code_seconds * 1000
    db.add(PairingCode(code_hash=digest(code), owner_id=owner_id, expires_at=expires))
    return {"code": code, "expires_at": timestamp(expires)}


@router.post("/pairing-codes", status_code=201)
def pairing_codes(request: Request, response: Response, db: Db, principal: ManagementPrincipal):
    response.headers["Cache-Control"] = "no-store"
    result = mint_code(db, principal.owner_id, request.app.state.settings)
    log_action(db, principal, "pairing_code.issue")
    return result


@router.post("/pair")
def pair(payload: PairingRequest, response: Response, db: Db):
    now = now_ms()
    owner_id = db.scalar(update(PairingCode).where(
        PairingCode.code_hash == digest(payload.code), PairingCode.used_at.is_(None),
        PairingCode.expires_at > now,
    ).values(used_at=now).returning(PairingCode.owner_id))
    if owner_id is None:
        raise APIError(401, "invalid_pairing_code", "The pairing code is invalid, expired or used.")
    device_id = str(payload.device_id) if payload.device_id else None
    if device_id and db.get(Device, device_id):
        raise APIError(409, "device_exists", "The device ID is already registered.")
    token = "lct_" + token_urlsafe(32)
    device = Device(id=device_id, owner_id=owner_id, name=payload.name, platform=payload.platform, token_hash=digest(token))
    db.add(device)
    db.flush()
    response.headers["Cache-Control"] = "no-store"
    return {"device_id": device.id, "token": token, "token_type": "bearer"}


@router.get("")
def list_devices(db: Db, principal: ManagementPrincipal, cursor: UUID | None = None,
                 limit: Annotated[int, Query(ge=1, le=100)] = 50):
    query = select(Device).where(Device.owner_id == principal.owner_id).order_by(Device.id)
    if cursor:
        query = query.where(Device.id > str(cursor))
    devices = list(db.scalars(query.limit(limit + 1)))
    return {"items": [
        {"device_id": row.id, "name": row.name, "platform": row.platform, "created_at": timestamp(row.created_at),
         "last_seen_at": None, "revoked_at": timestamp(row.revoked_at) if row.revoked_at is not None else None}
        for row in devices[:limit]
    ], "next_cursor": devices[limit - 1].id if len(devices) > limit else None}


@router.delete("/{device_id}", status_code=204)
def revoke_device(device_id: UUID, db: Db, principal: ManagementPrincipal):
    device = db.get(Device, str(device_id))
    if device is None or device.owner_id != principal.owner_id:
        raise missing()
    if device.revoked_at is None:
        device.revoked_at = now_ms()
        log_action(db, principal, "device.revoke", target_id=device.id)
