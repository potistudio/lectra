from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from sqlalchemy import func, select

from lectra_server.db import session_scope
from lectra_server.models import ArchiveSession, DriveBinding
from lectra_server.services.drive_sync import BindingKey, DriveSync

from conftest import upload_session, upload_transcript


def test_drive_coordination_idempotency_handoff_and_external_conflict(host, alice, outsider):
    body, path, _ = upload_session(host, alice, cloud_storage_allowed=True)
    revision, _ = upload_transcript(host, alice, body)
    key = {"output_kind": "docs", "account_id": "account", "folder_id": "folder"}
    payload = {**key, "revision_id": revision["revision_id"], "preset_version": "1", "allocated_file_id": "drive-first"}
    drive_path = f"{path}/drive"
    assert host.client.post(f"{drive_path}/reserve", headers=outsider.headers, json=payload).status_code == 404
    first = host.client.post(f"{drive_path}/reserve", headers=alice.headers, json=payload)
    assert first.json() == {"file_id": "drive-first", "operation": "create", "if_match": None}
    repeated = host.client.post(f"{drive_path}/reserve", headers=alice.headers,
                                json={**payload, "allocated_file_id": "drive-second"})
    assert repeated.json() == first.json()
    handoff = {**key, "file_id": "drive-first"}
    assert host.client.post(f"{drive_path}/handoff", headers=alice.headers, json=handoff).status_code == 409
    confirm = {**handoff, "revision_id": revision["revision_id"], "preset_version": "1", "new_version": "r1"}
    for _ in range(2):
        assert host.client.post(f"{drive_path}/confirm", headers=alice.headers, json=confirm).status_code == 200
    unchanged = host.client.post(f"{drive_path}/reserve", headers=alice.headers, json={**payload, "observed_version": "r1"})
    assert unchanged.json()["operation"] == "unchanged"
    conflict = host.client.post(f"{drive_path}/reserve", headers=alice.headers, json={**payload, "observed_version": "r2"})
    assert conflict.json()["error"]["code"] == "external_conflict"

    assert host.client.post(f"{drive_path}/handoff", headers=alice.headers, json=handoff).json()["sync_owner"] == "server"
    assert host.client.post(f"{drive_path}/reserve", headers=alice.headers,
                            json={**payload, "observed_version": "r1"}).json()["error"]["code"] == "wrong_sync_owner"
    with session_scope(host.app.state.sessions, write=True) as db:
        session = db.get(ArchiveSession, body["session_id"])
        drive = DriveSync(db, session.owner_id)
        result = drive.reserve(BindingKey(body["session_id"], **key), "server", revision_id=revision["revision_id"],
                               preset_version="2", observed_version="r1", allocated_file_id="unneeded")
        assert (result.file_id, result.operation, result.if_match) == ("drive-first", "update", "r1")


def test_concurrent_drive_retries_reserve_one_external_id(host, alice):
    body, path, _ = upload_session(host, alice, cloud_storage_allowed=True)
    revision, _ = upload_transcript(host, alice, body)
    barrier = Barrier(2)

    def reserve(file_id):
        barrier.wait(timeout=5)
        response = host.client.post(f"{path}/drive/reserve", headers=alice.headers, json={
            "output_kind": "txt", "account_id": "account", "folder_id": "folder", "preset_version": "1",
            "allocated_file_id": file_id, "revision_id": revision["revision_id"],
        })
        assert response.status_code == 200, response.text
        return response.json()["file_id"]

    with ThreadPoolExecutor(max_workers=2) as executor:
        assert len(set(executor.map(reserve, ("first-id", "second-id")))) == 1
    with session_scope(host.app.state.sessions) as db:
        assert db.scalar(select(func.count()).select_from(DriveBinding)) == 1


def test_drive_transfer_requires_policy(host, alice):
    body, path, _ = upload_session(host, alice)
    revision, _ = upload_transcript(host, alice, body)
    assert host.client.post(f"{path}/drive/reserve", headers=alice.headers, json={
        "output_kind": "txt", "account_id": "account", "folder_id": "folder", "preset_version": "1",
        "allocated_file_id": "file", "revision_id": revision["revision_id"],
    }).json()["error"]["code"] == "policy_denied"
