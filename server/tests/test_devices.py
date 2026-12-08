from datetime import datetime
from uuid import UUID

from fastapi.testclient import TestClient
from sqlalchemy import select

from lectra_server.api import devices
from lectra_server.db import session_scope
from lectra_server.models import Device, PairingCode

from conftest import BOOTSTRAP_SECRET, bearer, exchange, pair, upload_session


def test_pairing_code_is_single_use_and_credentials_are_hashed(host):
    response = host.client.post("/v1/devices/pairing-codes", headers=bearer(BOOTSTRAP_SECRET))
    assert response.status_code == 201
    assert response.headers["Cache-Control"] == "no-store"
    code = response.json()["code"]
    datetime.fromisoformat(response.json()["expires_at"])
    paired = exchange(host, code)
    assert paired.status_code == 200
    assert paired.json()["token"].startswith("lct_")
    UUID(paired.json()["device_id"])
    assert exchange(host, code).status_code == 401
    with session_scope(host.app.state.sessions) as db:
        assert db.scalar(select(PairingCode)).code_hash != code
        assert db.scalar(select(Device)).token_hash != paired.json()["token"]


def test_pairing_code_expires_and_bootstrap_requires_loopback(host, monkeypatch):
    monkeypatch.setattr(devices, "now_ms", lambda: 1000)
    code = host.client.post("/v1/devices/pairing-codes", headers=bearer(BOOTSTRAP_SECRET)).json()["code"]
    monkeypatch.setattr(devices, "now_ms", lambda: 1000 + host.settings.pairing_code_seconds * 1000)
    assert exchange(host, code).json()["error"]["code"] == "invalid_pairing_code"
    with TestClient(host.app, client=("192.0.2.1", 30000)) as remote:
        denied = remote.post("/v1/devices/pairing-codes", headers={
            **bearer(BOOTSTRAP_SECRET), "X-Forwarded-For": "127.0.0.1",
        })
        assert denied.status_code == 401


def test_device_revocation_applies_to_existing_bearer(host, alice, outsider):
    laptop = pair(host, alice.token, name="Laptop")
    devices_path = "/v1/devices"
    assert {row["device_id"] for row in host.client.get(devices_path, headers=alice.headers).json()["items"]} == {
        alice.id, laptop.id
    }
    assert host.client.delete(f"{devices_path}/{laptop.id}", headers=outsider.headers).status_code == 404
    assert host.client.delete(f"{devices_path}/{laptop.id}", headers=alice.headers).status_code == 204
    assert host.client.get(devices_path, headers=laptop.headers).status_code == 401
    assert host.client.post(f"{devices_path}/pairing-codes", headers=laptop.headers).status_code == 401


def test_owner_cannot_be_supplied_and_schema_errors_are_redacted(host, alice, outsider):
    body, path, _ = upload_session(host, alice)
    assert host.client.get(path).status_code == 401
    assert host.client.get(path, headers=outsider.headers).status_code == 404
    assert host.client.put(path, headers=outsider.headers, json=body).status_code == 404
    assert host.client.get("/v1/sessions", headers=outsider.headers).json()["items"] == []
    body["device_id"] = outsider.id
    invalid = host.client.put(path, headers=alice.headers, json={**body, "schema_version": "INVALID_VERSION"})
    assert invalid.status_code == 422
    assert "INVALID_VERSION" not in invalid.text
    assert invalid.json()["error"]["request_id"] == invalid.headers["X-Request-ID"]
    assert host.client.put(path, headers=alice.headers, json=body).json()["error"]["code"] == "invalid_device"
