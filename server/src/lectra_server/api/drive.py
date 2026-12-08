from dataclasses import asdict
from uuid import UUID

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from ..auth import Db, DevicePrincipal
from ..errors import APIError
from ..services.drive_sync import BindingKey, DriveSync

router = APIRouter(prefix="/v1/sessions", tags=["drive"])


class DriveTarget(BaseModel):
    output_kind: str = Field(min_length=1, max_length=48)
    account_id: str = Field(min_length=1, max_length=120)
    folder_id: str = Field(min_length=1, max_length=128)

    def key(self, session_id: UUID) -> BindingKey:
        return BindingKey(str(session_id), self.output_kind, self.account_id, self.folder_id)


class DriveReservation(DriveTarget):
    revision_id: UUID
    preset_version: str = Field(min_length=1, max_length=48)
    observed_version: str | None = Field(default=None, min_length=1, max_length=160)
    allocated_file_id: str | None = Field(default=None, min_length=1, max_length=128)


class DriveConfirmation(DriveTarget):
    revision_id: UUID
    preset_version: str = Field(min_length=1, max_length=48)
    file_id: str = Field(min_length=1, max_length=128)
    previous_version: str | None = Field(default=None, min_length=1, max_length=160)
    new_version: str = Field(min_length=1, max_length=160)


class DriveHandoff(DriveTarget):
    file_id: str = Field(min_length=1, max_length=128)


def coordinator(request: Request, db: Db, principal: DevicePrincipal) -> DriveSync:
    if not request.app.state.settings.drive_sync_enabled:
        raise APIError(403, "feature_disabled", "Drive sync is disabled.")
    return DriveSync(db, principal.owner_id)


@router.post("/{session_id}/drive/reserve")
def reserve(session_id: UUID, payload: DriveReservation, request: Request, db: Db, principal: DevicePrincipal):
    return asdict(coordinator(request, db, principal).reserve(
        payload.key(session_id), "desktop", revision_id=str(payload.revision_id), preset_version=payload.preset_version,
        observed_version=payload.observed_version, allocated_file_id=payload.allocated_file_id,
    ))


@router.post("/{session_id}/drive/confirm")
def confirm(session_id: UUID, payload: DriveConfirmation, request: Request, db: Db, principal: DevicePrincipal):
    binding = coordinator(request, db, principal).confirm(
        payload.key(session_id), "desktop", file_id=payload.file_id, revision_id=str(payload.revision_id),
        preset_version=payload.preset_version, previous_version=payload.previous_version, new_version=payload.new_version,
    )
    return {"file_id": binding.file_id, "external_version": binding.external_version}


@router.post("/{session_id}/drive/handoff")
def handoff(session_id: UUID, payload: DriveHandoff, request: Request, db: Db, principal: DevicePrincipal):
    binding = coordinator(request, db, principal).handoff(
        payload.key(session_id), "desktop", "server", file_id=payload.file_id,
    )
    return {"file_id": binding.file_id, "sync_owner": binding.sync_owner}
