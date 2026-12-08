"""Coordinate Drive writers around one binding and one preallocated Drive file ID."""

from dataclasses import dataclass
from typing import Literal

from lectra_core import PolicyAction
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..auth import lock_owner
from ..errors import APIError
from ..models import DriveBinding, Revision
from .archive import allowed, owned_session

SyncOwner = Literal["desktop", "server"]


@dataclass(frozen=True)
class BindingKey:
    session_id: str
    output_kind: str
    account_id: str
    folder_id: str


@dataclass(frozen=True)
class UploadReservation:
    file_id: str
    operation: Literal["create", "update", "unchanged"]
    if_match: str | None


class DriveSync:
    """Use in a write session_scope. Google operations stay outside the transaction."""

    def __init__(self, db: Session, owner_id: str):
        self.db = db
        self.owner_id = owner_id
        lock_owner(db, owner_id)

    def binding(self, key: BindingKey, actor: SyncOwner) -> DriveBinding | None:
        row = owned_session(self.db, self.owner_id, key.session_id)
        allowed(row.policy_json, PolicyAction.SERVER_SYNC)
        allowed(row.policy_json, PolicyAction.CLOUD_STORAGE)
        binding = self.db.scalar(select(DriveBinding).where(
            DriveBinding.session_id == key.session_id, DriveBinding.output_kind == key.output_kind,
            DriveBinding.account_id == key.account_id, DriveBinding.folder_id == key.folder_id,
        ))
        if binding and binding.sync_owner != actor:
            raise APIError(409, "wrong_sync_owner", "Another writer owns this Drive binding.")
        return binding

    def reserve(self, key: BindingKey, actor: SyncOwner, *, revision_id: str, preset_version: str,
                observed_version: str | None, allocated_file_id: str | None = None) -> UploadReservation:
        binding = self.binding(key, actor)
        if not self.db.get(Revision, (key.session_id, revision_id)):
            raise APIError(422, "missing_revision", "The source revision does not exist.")
        if binding is None:
            if not allocated_file_id or observed_version is not None:
                raise APIError(422, "missing_drive_id", "Reserve a new Drive file ID before creating the file.")
            binding = DriveBinding(session_id=key.session_id, output_kind=key.output_kind,
                                   account_id=key.account_id, folder_id=key.folder_id,
                                   sync_owner=actor, file_id=allocated_file_id)
            self.db.add(binding)
        if observed_version != binding.external_version:
            raise APIError(409, "external_conflict", "The Drive file has changed since the last sync.")
        if binding.pending_revision_id and (binding.pending_revision_id, binding.pending_preset_version) != (
            revision_id, preset_version,
        ):
            raise APIError(409, "upload_in_progress", "Finish or reconcile the reserved upload first.")
        if not binding.pending_revision_id and (binding.revision_id, binding.preset_version) == (
            revision_id, preset_version,
        ):
            return UploadReservation(binding.file_id, "unchanged", binding.external_version)
        binding.pending_revision_id = revision_id
        binding.pending_preset_version = preset_version
        self.db.flush()
        operation = "update" if binding.external_version is not None else "create"
        return UploadReservation(binding.file_id, operation, binding.external_version)

    def confirm(self, key: BindingKey, actor: SyncOwner, *, file_id: str, revision_id: str, preset_version: str,
                previous_version: str | None, new_version: str) -> DriveBinding:
        binding = self.binding(key, actor)
        if not binding or binding.file_id != file_id:
            raise APIError(409, "drive_id_mismatch", "The Drive file ID does not match the reservation.")
        if not new_version:
            raise APIError(422, "missing_external_version", "A Drive version is required.")
        if (binding.external_version, binding.revision_id, binding.preset_version) == (
            new_version, revision_id, preset_version,
        ):
            return binding
        if (binding.external_version, binding.pending_revision_id, binding.pending_preset_version) != (
            previous_version, revision_id, preset_version,
        ):
            raise APIError(409, "external_conflict", "The confirmed upload does not match the reservation.")
        binding.external_version = new_version
        binding.revision_id = revision_id
        binding.preset_version = preset_version
        binding.pending_revision_id = None
        binding.pending_preset_version = None
        return binding

    def handoff(self, key: BindingKey, actor: SyncOwner, new_owner: SyncOwner, *, file_id: str) -> DriveBinding:
        binding = self.binding(key, actor)
        if binding is None or binding.file_id != file_id or binding.external_version is None:
            raise APIError(409, "drive_id_mismatch", "Handoff requires the confirmed Drive file ID.")
        if binding.pending_revision_id:
            raise APIError(409, "upload_in_progress", "Finish or reconcile the reserved upload before handoff.")
        binding.sync_owner = new_owner
        return binding
