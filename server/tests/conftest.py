import hashlib
import json
import os
from dataclasses import dataclass
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url

from lectra_server.api.devices import mint_code
from lectra_server.auth import BOOTSTRAP_OWNER_ID, issue_token
from lectra_server.config import Settings
from lectra_server.db import session_scope
from lectra_server.main import create_app
from lectra_server.models import User

DATE = "2026-12-08T00:00:00Z"
BOOTSTRAP_SECRET = "test-admin-long-random-bootstrap-secret"


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


@dataclass(repr=False)
class PairedDevice:
    id: str
    token: str

    @property
    def headers(self) -> dict:
        return bearer(self.token)


@pytest.fixture
def database_url(tmp_path):
    postgres = os.environ.get("LECTRA_TEST_POSTGRES_URL")
    if not postgres:
        yield f"sqlite:///{tmp_path / 'archive.sqlite3'}"
        return
    url = make_url(postgres).set(drivername="postgresql+psycopg")
    schema = "test_" + uuid4().hex
    engine = create_engine(url)
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
        yield url.update_query_dict({"options": f"-csearch_path={schema},public"}).render_as_string(hide_password=False)
    finally:
        with engine.begin() as connection:
            connection.exec_driver_sql(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        engine.dispose()


@pytest.fixture
def settings(tmp_path, database_url):
    return Settings(
        database_url=database_url, audio_storage_dir=tmp_path / "audio",
        max_chunk_size=128, admin_bootstrap_token=BOOTSTRAP_SECRET,
        remote_asr_enabled=True, remote_summarize_enabled=True, mcp_enabled=True, drive_sync_enabled=True,
        cors_origins=["https://archive.test"],
    )


@pytest.fixture
def host(settings):
    app = create_app(settings)
    with TestClient(app, client=("127.0.0.1", 30000)) as client:
        yield SimpleNamespace(app=app, client=client, settings=settings)


def exchange(host, code, *, name="Test device", **fields):
    return host.client.post("/v1/devices/pair", json={"code": code, "name": name, **fields})


def pair(host, authenticator=BOOTSTRAP_SECRET, *, name="Test device"):
    response = host.client.post("/v1/devices/pairing-codes", headers=bearer(authenticator))
    assert response.status_code == 201, response.text
    return read_device(exchange(host, response.json()["code"], name=name, platform="macos"))


def read_device(response):
    assert response.status_code == 200, response.text
    data = response.json()
    return PairedDevice(data["device_id"], data["token"])


@pytest.fixture
def alice(host):
    return pair(host)


@pytest.fixture
def outsider(host):
    with session_scope(host.app.state.sessions, write=True) as db:
        owner = User(name="Outsider")
        db.add(owner)
        db.flush()
        code = mint_code(db, owner.id, host.settings)["code"]
    return read_device(exchange(host, code))


def credential(host, audience, owner_id=BOOTSTRAP_OWNER_ID):
    with session_scope(host.app.state.sessions, write=True) as db:
        row, token = issue_token(db, owner_id, audience)
        return row.id, token


def session_body(device, *, course_id=None, title="講義", **policy):
    return {
        "schema_version": "1.0", "session_id": str(uuid4()), "device_id": device.id,
        "course_id": course_id, "source": "manual", "title": title,
        "started_at": DATE, "duration_ms": 6000, "recording_state": "finalized",
        "policy": {"server_sync_allowed": True, "remote_transcript_allowed": True,
                   "remote_summary_allowed": True, **policy},
    }


def upload_session(host, device, **fields):
    body = session_body(device, **fields)
    path = f"/v1/sessions/{body['session_id']}"
    response = host.client.put(path, headers=device.headers, json=body)
    assert response.status_code == 200, response.text
    return body, path, response


def transcript_body(sid, *, texts=("科学技術社会論を学びます。",), parent=None, origin="manual", **fields):
    return {
        "revision_id": str(uuid4()), "session_id": sid, "parent_revision_id": parent,
        "created_at": DATE, "origin": origin,
        "segments": [
            {"segment_id": str(uuid4()), "start_ms": i * 1000, "end_ms": (i + 1) * 1000,
             "verbatim": text, "speaker_id": "teacher"} for i, text in enumerate(texts)
        ],
        **fields,
    }


def upload_transcript(host, device, body, **fields):
    payload = transcript_body(body["session_id"], **fields)
    path = f"/v1/sessions/{payload['session_id']}/transcripts/{payload['revision_id']}"
    response = host.client.put(path, headers=device.headers, json=payload)
    assert response.status_code == 200, response.text
    return payload, path


def upload_summary(host, device, transcript, *, markdown="要約"):
    segment = transcript["segments"][0]
    summary = {
        "summary_id": str(uuid4()), "session_id": transcript["session_id"], "created_at": DATE,
        "revision_id": transcript["revision_id"], "provider": "local", "model_id": "local-extractive",
        "template_id": "lecture_summary", "markdown": markdown,
        "citations": [{"revision_id": transcript["revision_id"], "segment_id": segment["segment_id"],
                       "start_ms": segment["start_ms"], "end_ms": segment["end_ms"]}],
        "assignments": [{"text": "レポートを提出する", "segment_id": segment["segment_id"]}],
    }
    path = f"/v1/sessions/{summary['session_id']}/summaries/{summary['summary_id']}"
    response = host.client.put(path, headers=device.headers, json=summary)
    assert response.status_code == 200, response.text
    return summary, path


def audio_payload(body, content=b"1234567890", **fields):
    audio = {
        "chunk_id": str(uuid4()), "session_id": body["session_id"], "track_id": "system",
        "start_ms": 0, "end_ms": 1000, "sha256": hashlib.sha256(content).hexdigest(),
        "bytes": len(content), "mime_type": "audio/wav", "sample_rate": 16000, "channels": 1,
        **fields,
    }
    path = f"/v1/sessions/{audio['session_id']}/audio/{audio['chunk_id']}"
    headers = {"Content-Type": "audio/wav", "X-Lectra-Audio-Metadata": json.dumps(audio)}
    return path, headers, audio
