from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

from fastapi.testclient import TestClient

from lectra_server.main import create_app

from conftest import audio_payload, pair, session_body, upload_session, upload_summary, upload_transcript


def test_two_devices_update_with_etag_and_retry_idempotently(host, alice):
    other = pair(host, alice.token)
    course = str(uuid4())
    body, path, created = upload_session(host, alice, course_id=course)
    assert host.client.get(path, headers=other.headers).headers["etag"] == created.headers["etag"]

    edited = {**body, "title": "更新"}
    missing_precondition = host.client.put(path, headers=other.headers, json=edited)
    assert missing_precondition.status_code == 409
    assert missing_precondition.json()["current"]["title"] == body["title"]
    headers = {**other.headers, "If-Match": created.headers["etag"]}
    updated = host.client.put(path, headers=headers, json=edited)
    assert updated.status_code == 200
    assert updated.json()["version"] == 2
    repeated = host.client.put(path, headers=headers, json=edited)
    assert repeated.headers["etag"] == updated.headers["etag"]
    stale = host.client.put(path, headers=headers, json={**body, "title": "古い編集"})
    assert stale.status_code == 412
    assert stale.json()["current"]["title"] == "更新"
    assert stale.headers["etag"] == updated.headers["etag"]
    listing = host.client.get("/v1/sessions", headers=other.headers, params={
        "course_id": course, "from": "2026-12-01T00:00:00Z", "limit": 1,
    }).json()
    assert [row["session_id"] for row in listing["items"]] == [body["session_id"]]
    assert host.client.get("/v1/sessions?limit=101", headers=other.headers).status_code == 422

    endpoint = "/v1/sync/changes"
    first = host.client.get(endpoint, headers=alice.headers, params={"limit": 1}).json()
    assert first["has_more"] is True
    second = host.client.get(endpoint, headers=other.headers, params={"cursor": first["next_cursor"]}).json()
    assert [row["version"] for row in first["changes"] + second["changes"]] == [1, 2]
    assert second["next_cursor"] > first["next_cursor"]
    assert host.client.get(endpoint, headers=alice.headers, params={"cursor": second["next_cursor"]}).json() == {
        "changes": [], "next_cursor": second["next_cursor"], "has_more": False,
    }


def test_transcript_branches_ranges_and_summaries(host, alice):
    other = pair(host, alice.token)
    body, path, _ = upload_session(host, alice)
    base, _ = upload_transcript(host, alice, body)
    manual, manual_path = upload_transcript(host, other, body, texts=("編集1", "編集2"), parent=base["revision_id"])
    current = host.client.get(path, headers=alice.headers)
    selected = host.client.put(path, headers={**alice.headers, "If-Match": current.headers["etag"]},
                               json={**body, "current_revision_id": manual["revision_id"]})
    assert selected.status_code == 200
    branch, _ = upload_transcript(host, alice, body, parent=base["revision_id"], origin="asr")
    final = host.client.get(path, headers=other.headers).json()
    assert final["current_revision_id"] == manual["revision_id"]
    assert {rev["revision_id"] for rev in final["transcript_revisions"]} == {
        base["revision_id"], manual["revision_id"], branch["revision_id"],
    }
    assert host.client.put(manual_path, headers=alice.headers, json=manual).status_code == 200
    mutated = {**manual, "segments": [{**manual["segments"][0], "verbatim": "変更"}]}
    assert host.client.put(manual_path, headers=alice.headers, json=mutated).status_code == 409
    sliced = host.client.get(manual_path, headers=alice.headers, params={"start_ms": 1000, "end_ms": 2000})
    assert [seg["verbatim"] for seg in sliced.json()["segments"]] == ["編集2"]

    summary, summary_path = upload_summary(host, alice, manual)
    assert host.client.get(f"{path}/summaries", headers=other.headers).json()["items"][0]["markdown"] == "要約"
    rejected = host.client.put(summary_path, headers=alice.headers, json={
        **summary, "citations": [{**summary["citations"][0], "start_ms": 2}],
    })
    assert rejected.status_code == 422
    assert host.client.put(summary_path, headers=other.headers, json=summary).status_code == 200


def test_tombstone_and_cursor_survive_restart_and_block_stale_device(host, alice, settings):
    other = pair(host, alice.token)
    body, path, created = upload_session(host, alice)
    initial = host.client.get("/v1/sync/changes", headers=other.headers).json()
    assert host.client.delete(path, headers=alice.headers).status_code == 200
    with TestClient(create_app(settings)) as restarted:
        old = restarted.put(path, headers={**other.headers, "If-Match": created.headers["etag"]}, json=body)
        assert old.status_code == 409
        assert old.json()["error"]["code"] == "session_deleted"
        assert old.json()["current"]["deleted_at"]
        changes = restarted.get("/v1/sync/changes", headers=other.headers,
                                params={"cursor": initial["next_cursor"]}).json()
        assert [row["kind"] for row in changes["changes"]] == ["tombstone"]
        assert restarted.get("/v1/sessions", headers=other.headers).json()["items"] == []


def test_concurrent_session_writes_have_one_winner(host, alice):
    body, path, created = upload_session(host, alice)
    barrier = Barrier(2)

    def update(title):
        barrier.wait(timeout=5)
        return host.client.put(path, headers={**alice.headers, "If-Match": created.headers["etag"]},
                               json={**body, "title": title}).status_code

    with ThreadPoolExecutor(max_workers=2) as executor:
        assert sorted(executor.map(update, ("first", "second"))) == [200, 412]


def test_audio_policy_stream_validation_retry_and_ranges(host, alice, outsider):
    body, _, _ = upload_session(host, alice, remote_audio_allowed=True)
    content = b"0123456789"
    path, headers, _ = audio_payload(body, content)
    def put(data, extra):
        return host.client.put(path, content=data, headers={**headers, **extra})
    assert put(content, outsider.headers).status_code == 404
    assert put(b"0000000000", alice.headers).json()["error"]["code"] == "checksum_mismatch"
    assert host.client.get(path, headers=alice.headers).status_code == 404
    assert put(iter((content[:4], content[4:])), alice.headers).status_code == 200
    assert put(content, alice.headers).status_code == 200
    assert host.client.get(path, headers=outsider.headers).status_code == 404
    part = host.client.get(path, headers={**alice.headers, "Range": "bytes=2-4"})
    assert (part.status_code, part.content, part.headers["content-range"]) == (206, b"234", "bytes 2-4/10")
    assert host.client.get(path, headers={**alice.headers, "Range": "bytes=-2"}).content == b"89"
    assert host.client.get(path, headers={**alice.headers, "Range": "bytes=11-"}).status_code == 416
    oversized, too_large, _ = audio_payload(body, b"x" * 129)
    assert host.client.put(oversized, content=b"x" * 129, headers={**alice.headers, **too_large}).status_code == 413
    disabled = session_body(alice)
    session_path = f"/v1/sessions/{disabled['session_id']}"
    assert host.client.put(session_path, headers=alice.headers, json=disabled).status_code == 200
    banned, transfer, _ = audio_payload(disabled, content)
    assert host.client.put(banned, content=content, headers={**alice.headers, **transfer}).status_code == 403
    invalid = path.rsplit("/", 1)[0] + "/..%5Csecret"
    assert host.client.put(invalid, content=content, headers={**alice.headers, **headers}).status_code == 422
    assert list((host.settings.audio_storage_dir / ".incoming").iterdir()) == []


def test_sync_cursor_is_private_to_each_owner(host, alice, outsider):
    upload_session(host, alice)
    upload_session(host, outsider)
    upload_session(host, alice)
    upload_session(host, outsider)
    for device in (alice, outsider):
        response = host.client.get("/v1/sync/changes", headers=device.headers)
        assert [change["cursor"] for change in response.json()["changes"]] == [1, 2]
