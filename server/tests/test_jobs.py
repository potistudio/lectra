from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from lectra_server.api import jobs
from lectra_server.worker.runner import Worker

from conftest import audio_payload, bearer, credential, transcript_body, upload_session, upload_transcript


def new_job(host, device, key, **payload):
    return host.client.post("/v1/jobs", headers={**device.headers, "Idempotency-Key": key}, json=payload)


def claim(host, token, *models):
    response = host.client.post("/v1/workers/claim", headers=bearer(token), json={"models": list(models)})
    assert response.status_code == 200, response.text
    return response.json()["job"]


def worker_headers(token, job):
    return {**bearer(token), "X-Lectra-Lease": job["lease_token"]}


def test_job_idempotency_and_input_assets(host, alice, outsider):
    body, _, _ = upload_session(host, alice, remote_audio_allowed=True)
    sid = body["session_id"]
    missing = new_job(host, alice, "asr", session_id=sid, kind="asr")
    assert (missing.status_code, missing.json()["error"]["code"]) == (422, "missing_assets")
    assert host.client.post("/v1/jobs", headers=alice.headers, json={"session_id": sid, "kind": "asr"}).status_code == 422
    revision, _ = upload_transcript(host, alice, body)
    payload = {"session_id": sid, "kind": "summarize"}
    output = new_job(host, alice, "summary", **payload)
    assert output.status_code == 202
    assert output.json()["status"] == "queued"
    assert output.json()["input_revision_id"] == revision["revision_id"]
    assert new_job(host, alice, "summary", **payload).json()["job_id"] == output.json()["job_id"]
    assert new_job(host, alice, "summary", **payload, options={"template_id": "qa"}).status_code == 409
    assert new_job(host, alice, "cloud", **payload, options={"provider": "outside"}).status_code == 403
    assert new_job(host, outsider, "summary", **payload).status_code == 404
    path = f"/v1/jobs/{output.json()['job_id']}"
    assert host.client.get(path, headers=outsider.headers).status_code == 404


def test_exclusive_claim_heartbeat_expiry_and_stale_completion(host, alice, monkeypatch):
    start = jobs.now_ms() + 1000
    time = [start]
    monkeypatch.setattr(jobs, "now_ms", lambda: time[0])
    body, path, _ = upload_session(host, alice, remote_audio_allowed=True)
    source, _ = upload_transcript(host, alice, body)
    binary = b"prepared chunk audio"
    upload, headers, chunk = audio_payload(body, binary)
    assert host.client.put(upload, content=binary, headers={**alice.headers, **headers}).status_code == 200
    pending = new_job(host, alice, "asr", session_id=body["session_id"], kind="asr").json()
    _, one = credential(host, "worker")
    _, two = credential(host, "worker")
    assert host.client.post("/v1/workers/claim", headers=alice.headers, json={"models": []}).status_code == 401
    assert host.client.get("/v1/devices", headers=bearer(one)).status_code == 401
    assert claim(host, one, "incompatible") is None
    barrier = Barrier(2)

    def racing(token):
        barrier.wait(timeout=5)
        return token, claim(host, token, "faster-whisper:small")

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(racing, (one, two)))
    (winner, first), = [(token, job) for token, job in results if job]
    loser = two if winner == one else one
    assert first["job_id"] == pending["job_id"]
    worker_path = f"/v1/workers/jobs/{pending['job_id']}"
    asset = first["audio_chunks"][0]["url"]
    assert host.client.get(asset, headers=worker_headers(winner, first)).content == binary
    assert host.client.get(asset, headers=worker_headers(loser, first)).status_code == 409
    assert asset.endswith(chunk["chunk_id"])

    time[0] += 30_000
    heartbeat = host.client.post(worker_path + "/heartbeat", headers=worker_headers(winner, first),
                                 json={"progress": 0.4})
    assert heartbeat.status_code == 200
    assert heartbeat.json()["lease_expires_at"] > first["lease_expires_at"]
    time[0] += 31_000
    assert claim(host, loser, "faster-whisper:small") is None
    time[0] += 30_000
    second = claim(host, loser, "faster-whisper:small")
    assert second["job_id"] == first["job_id"]
    assert second["attempts"] == 2
    assert second["lease_token"] != first["lease_token"]

    manual, _ = upload_transcript(host, alice, body, parent=source["revision_id"])
    detail = host.client.get(path, headers=alice.headers)
    assert host.client.put(path, headers={**alice.headers, "If-Match": detail.headers["ETag"]},
                           json={**body, "current_revision_id": manual["revision_id"]}).status_code == 200
    result = {"result": transcript_body(body["session_id"], parent=source["revision_id"], origin="asr",
                                        model_id="faster-whisper:small")}
    assert host.client.post(worker_path + "/complete", headers=worker_headers(winner, first), json=result).status_code == 409
    completed = host.client.post(worker_path + "/complete", headers=worker_headers(loser, second), json=result)
    assert completed.status_code == 200, completed.text
    assert completed.json()["result_ref"] == result["result"]["revision_id"]
    assert host.client.post(worker_path + "/complete", headers=worker_headers(loser, second),
                            json=result).json() == completed.json()
    result["result"]["segments"][0]["verbatim"] = "changed"
    assert host.client.post(worker_path + "/complete", headers=worker_headers(loser, second), json=result).status_code == 409
    assert host.client.get(path, headers=alice.headers).json()["current_revision_id"] == manual["revision_id"]


def test_worker_rechecks_policy_on_asset_reads_and_respects_cancellation(host, alice):
    body, path, _ = upload_session(host, alice)
    upload_transcript(host, alice, body)
    queued = new_job(host, alice, "summary", session_id=body["session_id"], kind="summarize").json()
    _, token = credential(host, "worker")
    active = claim(host, token, "local-extractive")
    recent = host.client.get(path, headers=alice.headers)
    reduced = {**body, "policy": {**body["policy"], "remote_summary_allowed": False}}
    assert host.client.put(path, headers={**alice.headers, "If-Match": recent.headers["ETag"]},
                           json=reduced).status_code == 200
    assert host.client.get(active["revision_url"], headers=worker_headers(token, active)).status_code == 403
    cancelled = host.client.post(f"/v1/jobs/{queued['job_id']}/cancel", headers=alice.headers)
    assert cancelled.json()["status"] == "cancelled"
    assert host.client.post(f"/v1/workers/jobs/{queued['job_id']}/heartbeat",
                            headers=worker_headers(token, active), json={}).status_code == 409


def test_outbound_worker_processes_summary_and_embedding(host, alice):
    body, path, _ = upload_session(host, alice)
    revision, _ = upload_transcript(host, alice, body, texts=("日本語の埋め込みと要約",))
    _, token = credential(host, "worker")
    host.client.headers.update(bearer(token))
    worker = Worker(host.client, asr_models=[], device="cpu")
    with ThreadPoolExecutor(max_workers=1) as executor:
        for kind in ("summarize", "embed"):
            pending = new_job(host, alice, kind, session_id=body["session_id"], kind=kind).json()
            active = worker.claim()
            assert active["job_id"] == pending["job_id"]
            worker.run_job(active, executor)
            result = host.client.get(f"/v1/jobs/{pending['job_id']}", headers=alice.headers).json()
            assert result["status"] == "succeeded"
    summary = host.client.get(f"{path}/summaries", headers=alice.headers).json()["items"][0]
    assert summary["revision_id"] == revision["revision_id"]
    assert "埋め込み" in summary["markdown"]
    hits = host.client.post("/v1/search", headers=alice.headers, json={"query": "日本語の埋め込み", "mode": "semantic"})
    assert hits.json()["results"][0]["revision_id"] == revision["revision_id"]


def test_worker_temporary_failures_back_off_and_exhaust_attempts(host, alice, monkeypatch):
    time = [jobs.now_ms() + 1000]
    monkeypatch.setattr(jobs, "now_ms", lambda: time[0])
    body, _, _ = upload_session(host, alice)
    upload_transcript(host, alice, body)
    pending = new_job(host, alice, "attempts", session_id=body["session_id"],
                      kind="summarize", max_attempts=2).json()
    _, token = credential(host, "worker")
    first = claim(host, token, "local-extractive")
    path = f"/v1/workers/jobs/{pending['job_id']}/fail"
    failure = {"code": "temporary_failure", "retryable": True}
    assert host.client.post(path, headers=worker_headers(token, first), json=failure).json()["status"] == "queued"
    time[0] += 29_999
    assert claim(host, token, "local-extractive") is None
    time[0] += 1
    second = claim(host, token, "local-extractive")
    assert second["attempts"] == 2
    assert host.client.post(path, headers=worker_headers(token, first), json=failure).status_code == 409
    assert host.client.post(path, headers=worker_headers(token, second), json=failure).json()["status"] == "failed"
    assert claim(host, token, "local-extractive") is None
