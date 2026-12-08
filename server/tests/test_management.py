from fastapi.testclient import TestClient

from lectra_server import admin as admin_cli
from lectra_server.auth import BOOTSTRAP_OWNER_ID
from lectra_server.db import session_scope
from lectra_server.main import create_app
from lectra_server.models import AccessToken, AuditLog, Device, WorkerState

from conftest import BOOTSTRAP_SECRET, audio_payload, bearer, credential, pair, upload_session, upload_transcript
from test_mcp import tool


def test_management_bearers_keep_other_audiences_and_owners_separate(host, alice, outsider):
    client = host.client
    bootstrap = bearer(BOOTSTRAP_SECRET)
    issued = client.post("/v1/admin/tokens", headers=bootstrap, json={"audience": "admin"})
    assert issued.status_code == 201, issued.text
    assert issued.headers["Cache-Control"] == "no-store"
    token = issued.json()["token"]
    admin = bearer(token)
    paired = pair(host, token)
    other, other_path, _ = upload_session(host, outsider, title="Another owner", mcp_allowed=True)
    upload_transcript(host, outsider, other, texts=("private transcript",))
    with TestClient(host.app, client=("192.0.2.1", 30000)) as remote:
        assert remote.get("/v1/capabilities", headers=bootstrap).status_code == 401
        assert remote.get("/v1/capabilities", headers=admin).status_code == 200

    for headers in (bootstrap, admin, alice.headers):
        for path in ("capabilities", "devices", "sessions", "jobs", "audit-logs", "admin/stats"):
            assert client.get(f"/v1/{path}", headers=headers).status_code == 200
        devices = client.get("/v1/devices", headers=headers).json()["items"]
        assert {device["device_id"] for device in devices} == {alice.id, paired.id}
        assert all(device["last_seen_at"] is None for device in devices)
        assert client.get("/v1/sessions", headers=headers).json()["items"] == []
        assert client.post("/v1/search", headers=headers, json={"query": "private transcript"}).json() == {"results": []}
        assert client.delete(f"/v1/devices/{outsider.id}", headers=headers).status_code == 404
        assert client.patch(other_path + "/mcp", headers=headers, json={"mcp_allowed": False}).status_code == 404

    assert client.post("/v1/admin/tokens", headers=alice.headers).status_code == 401
    assert client.post("/v1/admin/tokens", headers=admin, json={"owner_id": outsider.id}).status_code == 422
    assert client.post("/mcp", headers=admin, json={"jsonrpc": "2.0", "id": 1, "method": "initialize"}).status_code == 401
    for audience in ("mcp", "worker"):
        _, restricted = credential(host, audience)
        assert client.get("/v1/admin/stats", headers=bearer(restricted)).status_code == 401
    assert client.delete(f"/v1/devices/{paired.id}", headers=admin).status_code == 204
    assert client.get("/v1/jobs", headers=paired.headers).status_code == 401
    with session_scope(host.app.state.sessions) as db:
        saved = db.get(AccessToken, issued.json()["token_id"])
        assert saved.owner_id == BOOTSTRAP_OWNER_ID and saved.token_hash != token


def test_management_job_filters_and_storage_and_worker_totals(host, alice, outsider):
    client = host.client
    own, path, _ = upload_session(host, alice, remote_audio_allowed=True)
    foreign, _, _ = upload_session(host, outsider, remote_audio_allowed=True)
    queued = []
    for owner, session, content in ((alice, own, b"own audio"), (outsider, foreign, b"foreign audio")):
        upload_transcript(host, owner, session)
        audio_path, audio_headers, _ = audio_payload(session, content=content)
        assert client.put(audio_path, headers={**owner.headers, **audio_headers}, content=content).status_code == 200
        payload = {"session_id": session["session_id"], "kind": "embed"}
        response = client.post("/v1/jobs", headers={**owner.headers, "Idempotency-Key": "embed"}, json=payload)
        assert response.status_code == 202, response.text
        queued.append(response.json()["job_id"])
    cancelled = client.post("/v1/jobs", headers={**alice.headers, "Idempotency-Key": "summary"},
                            json={"session_id": own["session_id"], "kind": "summarize"}).json()["job_id"]
    assert client.post(f"/v1/jobs/{cancelled}/cancel", headers=alice.headers).status_code == 200
    first = client.get("/v1/jobs?limit=1", headers=alice.headers).json()
    second = client.get("/v1/jobs", headers=alice.headers, params={"cursor": first["next_cursor"]}).json()
    assert {item["job_id"] for item in first["items"] + second["items"]} == {queued[0], cancelled}
    assert client.get("/v1/jobs", headers=alice.headers, params={"cursor": queued[1]}).status_code == 404
    filters = {"session_id": own["session_id"], "status": "queued"}
    jobs = client.get("/v1/jobs", headers=alice.headers, params=filters).json()["items"]
    assert [job["job_id"] for job in jobs] == [queued[0]] and "lease_token" not in jobs[0]
    assert client.get("/v1/jobs?status=invalid", headers=alice.headers).status_code == 422

    with session_scope(host.app.state.sessions) as db:
        other_owner = db.get(Device, outsider.id).owner_id
    own_worker, own_token = credential(host, "worker")
    offline, offline_token = credential(host, "worker")
    revoked, revoked_token = credential(host, "worker")
    _, foreign_token = credential(host, "worker", other_owner)
    for token in (own_token, offline_token, revoked_token, foreign_token):
        assert client.post("/v1/workers/claim", headers=bearer(token), json={"models": []}).status_code == 200
    with session_scope(host.app.state.sessions, write=True) as db:
        db.get(WorkerState, offline).last_seen = 0
        db.get(AccessToken, revoked).revoked_at = 1
    workers = client.get("/v1/capabilities", headers=alice.headers).json()["workers"]
    assert {worker["worker_id"]: worker["status"] for worker in workers} == {own_worker: "online", offline: "offline"}
    stats = client.get("/v1/admin/stats", headers=alice.headers).json()
    assert stats == {
        "device_count": 1, "session_count": 1, "total_audio_bytes": 9,
        "job_counts": {"queued": 1, "running": 0, "succeeded": 0, "failed": 0, "cancelled": 1},
        "workers": {"total": 2, "online": 1, "offline": 1},
    }
    assert client.delete(path, headers=alice.headers).status_code == 200
    assert client.get("/v1/admin/stats", headers=alice.headers).json() == {**stats, "session_count": 0}


def test_mcp_policy_patch_updates_visibility_sync_and_redacted_audit(host, alice, outsider):
    client = host.client
    bootstrap = bearer(BOOTSTRAP_SECRET)
    body, path, _ = upload_session(host, alice, mcp_allowed=True)
    transcript, _ = upload_transcript(host, alice, body, texts=("audited secret transcript",))
    token_id, token = credential(host, "mcp")
    reference = f"{body['session_id']}/{transcript['revision_id']}/{transcript['segments'][0]['segment_id']}"
    assert tool(host, token, "fetch", id=reference)[1] is False
    before = client.get(path, headers=alice.headers).json()
    before_cursor = client.get("/v1/sync/changes", headers=alice.headers).json()["next_cursor"]
    preflight = client.options(path + "/mcp", headers={
        "Origin": "https://archive.test", "Access-Control-Request-Method": "PATCH",
        "Access-Control-Request-Headers": "authorization, content-type, if-match",
    })
    assert preflight.status_code == 200
    changed = client.patch(path + "/mcp", headers=bootstrap, json={"mcp_allowed": False})
    assert changed.status_code == 200, changed.text
    after = changed.json()
    assert after["version"] == before["version"] + 1
    assert after["etag"] == changed.headers["ETag"] != before["etag"]
    assert after["policy"] == {**before["policy"], "mcp_allowed": False}
    assert tool(host, token, "fetch", id=reference)[1] is True
    assert tool(host, token, "search", query="audited secret")[0]["results"] == []
    assert client.patch(path + "/mcp", headers=bootstrap, json={"mcp_allowed": False}).json() == after
    assert client.patch(path + "/mcp", headers=bootstrap, json={"mcp_allowed": "true"}).status_code == 422
    assert client.patch(path + "/mcp", headers={**bootstrap, "If-Match": before["etag"]},
                        json={"mcp_allowed": True}).status_code == 412
    sync = client.get(f"/v1/sync/changes?cursor={before_cursor}", headers=alice.headers).json()["changes"]
    assert len(sync) == 1 and sync[0]["session"] == after
    assert client.patch(path + "/mcp", headers=alice.headers, json={"mcp_allowed": True}).status_code == 200
    assert tool(host, token, "fetch", id=reference)[1] is False

    with session_scope(host.app.state.sessions, write=True) as db:
        other_owner = db.get(Device, outsider.id).owner_id
        db.add(AuditLog(owner_id=other_owner, client_id=outsider.id, tool="fetch", result_count=1))
    logs = client.get("/v1/audit-logs", headers=bootstrap)
    entries = logs.json()["items"]
    assert {item["outcome"] for item in entries if item["client"] == token_id} == {"allowed", "denied"}
    assert any(item["tool_or_action"] == "search" and item["outcome"] == "allowed" and item["result_count"] == 0
               for item in entries)
    assert all(item["target_id"] is None for item in entries if item["outcome"] == "denied")
    assert all(value not in logs.text for value in (token, BOOTSTRAP_SECRET, "audited secret", outsider.id))
    assert client.get("/v1/audit-logs?limit=101", headers=bootstrap).status_code == 422
    assert sum(item["tool_or_action"] == "session.mcp.revoke" for item in entries) == 1


def test_audit_migration_keeps_legacy_rows_with_unknown_outcome(host):
    bootstrap = bearer(BOOTSTRAP_SECRET)
    assert host.client.post("/v1/devices/pairing-codes", headers=bootstrap).status_code == 201
    row = host.client.get("/v1/audit-logs", headers=bootstrap).json()["items"][0]
    with session_scope(host.app.state.sessions, write=True) as db:
        connection = db.connection()
        connection.exec_driver_sql("ALTER TABLE audit_logs DROP COLUMN outcome")
        connection.exec_driver_sql("DELETE FROM schema_migrations WHERE version = 2")

    with TestClient(create_app(host.settings), client=("127.0.0.1", 30001)) as upgraded:
        assert upgraded.get("/v1/audit-logs", headers=bootstrap).json()["items"] == [{**row, "outcome": None}]
        assert upgraded.post("/v1/devices/pairing-codes", headers=bootstrap).status_code == 201
        entries = upgraded.get("/v1/audit-logs", headers=bootstrap).json()["items"]
        assert len(entries) == 2
        assert next(item for item in entries if item["id"] != row["id"])["outcome"] == "allowed"


def test_host_cli_issues_and_revokes_admin_tokens(host, monkeypatch, capsys):
    monkeypatch.setattr(admin_cli, "Settings", lambda: host.settings)
    monkeypatch.setattr("sys.argv", ["lectra-admin", "issue-token", "admin"])
    admin_cli.main()
    token_id, token = capsys.readouterr().out.splitlines()
    headers = bearer(token)
    assert host.client.get("/v1/capabilities", headers=headers).status_code == 200
    monkeypatch.setattr("sys.argv", ["lectra-admin", "revoke-token", token_id])
    admin_cli.main()
    assert capsys.readouterr().out.strip() == token_id
    assert host.client.get("/v1/capabilities", headers=headers).status_code == 401
